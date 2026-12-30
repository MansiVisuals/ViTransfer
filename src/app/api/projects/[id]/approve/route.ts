import { NextRequest, NextResponse } from 'next/server'
import { safeParseBody } from '@/lib/validation'
import { prisma } from '@/lib/db'
import { handleApprovalNotification } from '@/lib/notifications'
import { getAutoApproveProject, isSmtpConfigured } from '@/lib/settings'
import { verifyProjectAccess } from '@/lib/project-access'
import { getVerifiedRecipient } from '@/lib/recipients'
import { rateLimit } from '@/lib/rate-limit'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { z } from 'zod'
import { logError, logMessage } from '@/lib/logging'
import { queueCleanPreview } from '@/lib/queue'
import { everyVideoGroupApproved } from '@/lib/video-groups'

export const runtime = 'nodejs'




const approveSchema = z.object({
  authorName: z.string().trim().max(100, 'Name too long').optional().nullable(),
  authorEmail: z.string().email().max(255, 'Email too long').optional().nullable(),
  selectedVideoId: z.string().min(1, 'Selected video is required'),
})

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const projectMessages = messages?.projects || {}

  // Rate limiting: 20 approval actions per minute
  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 20,
    message: projectMessages.tooManyApprovalRequests || 'Too many approval requests. Please slow down.'
  }, 'project-approve')

  if (rateLimitResult) {
    return rateLimitResult
  }

  try {
    const { id: projectId } = await params
    const parsedBody = await safeParseBody(request)
    if (!parsedBody.success) return parsedBody.response
    const body = parsedBody.data ?? {}
    const parsed = approveSchema.safeParse(body)

    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 })
    }

    const { authorName, authorEmail, selectedVideoId } = parsed.data

    logMessage(`[APPROVAL] Starting approval process for project: ${projectId}`)
    logMessage(`[APPROVAL] Selected video: ${selectedVideoId}`)

    // SECURITY: Validate share password if project is password-protected
    // This allows clients to approve their own projects via the share link
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      include: {
        videos: {
          where: { id: selectedVideoId },
          select: { id: true, name: true, originalStoragePath: true },
        },
      },
    })

    if (!project) {
      return NextResponse.json({ error: projectMessages.projectNotFoundApi || 'Project not found' }, { status: 404 })
    }

    // Verify project access using dual auth pattern (clients can approve via share link)
    const accessCheck = await verifyProjectAccess(request, project.id, project.authMode, {
        requireVideoAccess: true,
      allowGuest: false,
      requiredAnyPermission: ['approve', 'comment'],
    })

    if (!accessCheck.authorized) {
      return NextResponse.json({
        error: projectMessages.passwordRequiredToApproveProject || 'Password required to approve this project'
      }, { status: 401 })
    }

    // SECURITY: Check if client is allowed to approve videos
    // If clientCanApprove is false, only admins can approve
    if (!accessCheck.isAdmin && project.clientCanApprove === false) {
      return NextResponse.json({
        error: projectMessages.onlyAdminsCanApproveProject || 'Only administrators can approve videos for this project'
      }, { status: 403 })
    }


    if (project.status === 'APPROVED') {
      return NextResponse.json({ error: projectMessages.projectAlreadyApproved || 'Project already approved' }, { status: 400 })
    }

    const selectedVideo = project.videos[0]

    if (!selectedVideo) {
      return NextResponse.json({ error: projectMessages.selectedVideoNotFound || 'Selected video not found' }, { status: 404 })
    }

    // Atomic swap: unapprove other versions of the same video, approve the selected one.
    // Without a transaction, two concurrent approvals of different versions could both win.
    await prisma.$transaction([
      prisma.video.updateMany({
        where: {
          projectId,
          name: selectedVideo.name,
          id: { not: selectedVideoId },
        },
        data: {
          approved: false,
          approvedAt: null,
        },
      }),
      prisma.video.update({
        where: { id: selectedVideoId },
        data: {
          approved: true,
          approvedAt: new Date(),
        },
      }),
    ])

    try {
      if (await queueCleanPreview(project, selectedVideo)) {
        logMessage(`[APPROVAL] Queued clean preview generation for video ${selectedVideoId}`)
      }
    } catch (queueError) {
      logError('[APPROVAL] Failed to queue clean preview job:', queueError)
    }

    // Check if all UNIQUE videos have at least one approved version
    const allVideos = await prisma.video.findMany({
      where: { projectId },
      select: { id: true, approved: true, name: true },
    })

    const allApproved = everyVideoGroupApproved(allVideos)

    const autoApprove = await getAutoApproveProject()

    if (allApproved && autoApprove) {
      await prisma.project.update({
        where: { id: projectId },
        data: {
          status: 'APPROVED',
          approvedAt: new Date(),
          approvedVideoId: selectedVideoId, // Keep for backward compatibility
        },
      })
    }

    logMessage('[APPROVAL] Video approval complete, preparing notifications')

    // Approval notifications are sent immediately; the project's notification schedule does not apply
    try {
      const smtpConfigured = await isSmtpConfigured()
      logMessage(`[APPROVAL] SMTP configured: ${smtpConfigured}`)

      if (!smtpConfigured) {
        logMessage('[APPROVAL] SMTP not configured, skipping notifications')
      } else {
        // Determine if this is a complete project approval or partial
        // Complete = ALL unique videos have at least one approved version
        const isCompleteProjectApproval = allApproved && autoApprove

        // For complete approval, send all approved videos
        // For partial approval (single video), send only the just-approved video
        let approvedVideosList: Array<{ name: string; id: string }>
        if (isCompleteProjectApproval) {
          const approvedVideos = allVideos.filter(v => v.approved)
          approvedVideosList = approvedVideos.map(v => ({
            name: v.name,
            id: v.id
          }))
        } else {
          approvedVideosList = [{
            name: selectedVideo.name,
            id: selectedVideo.id
          }]
        }

        // A client approval is attributed to the recipient its share token was
        // issued to; without one only the stated name is kept, never an email.
        const tokenRecipient = await getVerifiedRecipient(project.id, accessCheck.shareRecipientId)
        const safeAuthorName = tokenRecipient?.name || authorName || undefined
        const safeAuthorEmail = (accessCheck.isAdmin ? authorEmail : tokenRecipient?.email) || undefined

        await handleApprovalNotification({
          project: {
            id: project.id,
            title: project.title,
            slug: project.slug,
            watermarkEnabled: project.watermarkEnabled,
            photoOnlyShare: project.photoOnlyShare,
          },
          approvedVideos: approvedVideosList,
          approved: true,
          authorName: safeAuthorName,
          authorEmail: safeAuthorEmail,
          isComplete: isCompleteProjectApproval,
        })
      }
    } catch (error) {
      logError('[APPROVAL] Error handling approval notifications:', error)
    }

    logMessage('[APPROVAL] Approval process complete, returning success')
    return NextResponse.json({ success: true })
  } catch (error) {
    logError('[APPROVAL] ERROR in approval route:', error)
    return NextResponse.json({ error: projectMessages.failedToApproveProjectApi || 'Failed to approve project' }, { status: 500 })
  }
}
