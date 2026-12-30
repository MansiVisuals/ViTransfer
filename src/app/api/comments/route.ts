import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { getAuthContext, getCurrentUserFromRequest } from '@/lib/auth'
import { rateLimit, rateLimitByIp } from '@/lib/rate-limit'
import { validateRequest, createCommentSchema, safeParseBody } from '@/lib/validation'
import { getPrimaryRecipient } from '@/lib/recipients'
import { verifyProjectAccess } from '@/lib/project-access'
import { sanitizeComment } from '@/lib/comment-sanitization'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
import {

  validateCommentPermissions,
  resolveCommentAuthor,
  sanitizeAndValidateContent,
  handleCommentNotifications,
  fetchProjectComments

} from '@/lib/comment-helpers'
export const runtime = 'nodejs'


export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const commentsMessages = messages?.comments || {}
  const shareMessages = messages?.share || {}

  try {
    // An admin session keeps its own bucket; every other caller shares one per address.
    const isAdminCaller = (await getCurrentUserFromRequest(request))?.role === 'ADMIN'
    const rateLimitResult = await (isAdminCaller ? rateLimit : rateLimitByIp)(request, {
      windowMs: 60 * 1000,
      maxRequests: 60,
      message: shareMessages.tooManyRequestsGeneric || 'Too many requests. Please slow down.'
    }, 'comments-read')

    if (rateLimitResult) {
      return rateLimitResult
    }

    const { searchParams } = new URL(request.url)
    const projectId = searchParams.get('projectId') ?? ''

    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        authMode: true,
        companyName: true,
        hideFeedback: true,
        photoOnlyShare: true,
        guestMode: true,
      }
    })

    if (!project) {
      return NextResponse.json(
        { error: shareMessages.accessDenied || 'Access denied' },
        { status: 403 }
      )
    }

    // SECURITY: If feedback is hidden, don't expose comments
    if (project.hideFeedback) {
      return NextResponse.json([])
    }

    // Verify project access using dual auth pattern
    const accessCheck = await verifyProjectAccess(request, project.id, project.authMode)

    if (!accessCheck.authorized) {
      return accessCheck.errorResponse!
    }

    const { isAdmin, isAuthenticated, isGuest } = accessCheck

    // Guests and photo-only share links never see video feedback
    if (isGuest || (!isAdmin && project.photoOnlyShare)) {
      return NextResponse.json([])
    }

    const primaryRecipient = await getPrimaryRecipient(projectId)
    // Priority: companyName → primary recipient → 'Client'
    const fallbackName = project.companyName || primaryRecipient?.name || 'Client'

    const allComments = await fetchProjectComments(projectId)

    // Sanitize the response data
    const sanitizedComments = allComments.map((comment: any) =>
      sanitizeComment(
        comment,
        isAdmin,
        isAuthenticated,
        fallbackName,
      )
    )

    return NextResponse.json(sanitizedComments)
  } catch (error) {
    logError('Error fetching comments:', error)
    return NextResponse.json({ error: commentsMessages.operationFailed || 'Operation failed' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const commentsMessages = messages?.comments || {}
  const shareMessages = messages?.share || {}

  try {
    const authContext = await getAuthContext(request)

    // An admin session keeps its own bucket; every other caller shares one per address,
    // which several reviewers behind one office address draw on together.
    const rateLimitResult = await (authContext.isAdmin ? rateLimit : rateLimitByIp)(request, {
      windowMs: 60 * 1000,
      maxRequests: authContext.isAdmin ? 10 : 30,
      message: commentsMessages.tooManyComments || 'Too many comments. Please slow down.'
    }, 'comments-create')

    if (rateLimitResult) {
      return rateLimitResult
    }

    const parsed = await safeParseBody(request, { maxBytes: 5_000_000 })
    if (!parsed.success) return parsed.response
    const body = parsed.data

    const validation = validateRequest(createCommentSchema, body)
    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error, details: validation.details },
        { status: 400 }
      )
    }

    const {
      projectId,
      videoId,
      videoVersion,
      timecode,
      timecodeEnd,
      content,
      authorName,
      authorEmail,
      recipientId,
      parentId,
      isInternal,
      assetIds,
      annotations,
    } = validation.data

    // Enforce configurable max comment attachments
    if (assetIds && assetIds.length > 0) {
      const globalSettings = await prisma.settings.findUnique({
        where: { id: 'default' },
        select: { maxCommentAttachments: true },
      })
      const maxAttachments = globalSettings?.maxCommentAttachments ?? 10
      if (assetIds.length > maxAttachments) {
        return NextResponse.json(
          { error: (commentsMessages.tooManyAttachments || 'Too many attachments. Maximum allowed: {maxAttachments}').replace('{maxAttachments}', String(maxAttachments)) },
          { status: 400 }
        )
      }
    }

    const permissionCheck = await validateCommentPermissions({
      projectId,
      isInternal: isInternal || false,
      currentUser: authContext.user
    })

    if (!permissionCheck.valid) {
      return NextResponse.json(
        { error: permissionCheck.error },
        { status: permissionCheck.errorStatus || 403 }
      )
    }

    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        authMode: true,
        status: true,
        restrictCommentsToLatestVersion: true,
      }
    })

    if (!project) {
      return NextResponse.json(
        { error: shareMessages.accessDenied || 'Access denied' },
        { status: 403 }
      )
    }

    // Verify project access
    const accessCheck = await verifyProjectAccess(request, project.id, project.authMode, {
      allowGuest: false,
      requiredPermission: 'comment',
      requireVideoAccess: true,
      shareContext: authContext.shareContext,
    })

    if (!accessCheck.authorized) {
      return accessCheck.errorResponse || NextResponse.json(
        { error: shareMessages.unableToProcessRequest || 'Unable to process request' },
        { status: 400 }
      )
    }

    const uploaderSessionId = accessCheck.shareTokenSessionId
    if (!uploaderSessionId) {
      return NextResponse.json(
        { error: shareMessages.unableToProcessRequest || 'Unable to process request' },
        { status: 400 }
      )
    }

    const { isAdmin, isAuthenticated } = accessCheck

    const { authorEmail: finalAuthorEmail, verifiedName, fallbackName } = await resolveCommentAuthor({
      projectId,
      isAdmin,
      authorEmail,
      tokenRecipientId: accessCheck.shareRecipientId,
      recipientId
    })

    const contentValidation = await sanitizeAndValidateContent({
      content,
      authorName: verifiedName || authorName
    })

    if (!contentValidation.valid) {
      return NextResponse.json(
        { error: contentValidation.error },
        { status: contentValidation.errorStatus || 400 }
      )
    }

    const video = await prisma.video.findUnique({
      where: { id: videoId },
      select: { id: true, projectId: true, name: true, version: true, approved: true }
    })

    if (!video || video.projectId !== projectId) {
      return NextResponse.json(
        { error: commentsMessages.videoDoesNotBelongToProject || 'Video does not belong to this project' },
        { status: 400 }
      )
    }

    // The share page closes its comment box under these rules; a client request
    // that skips the page gets the same answer.
    if (!isAdmin) {
      const sharedVersions = await prisma.video.findMany({
        where: { projectId, name: video.name, status: 'READY' },
        select: { version: true, approved: true },
      })

      const closedByApproval =
        project.status === 'APPROVED' ||
        project.status === 'SHARE_ONLY' ||
        video.approved ||
        sharedVersions.some(v => v.approved)

      if (closedByApproval) {
        return NextResponse.json(
          { error: commentsMessages.commentsClosedAfterApproval || 'Comments are closed after approval.' },
          { status: 403 }
        )
      }

      const latestVersion = Math.max(video.version, ...sharedVersions.map(v => v.version))
      if (project.restrictCommentsToLatestVersion && video.version !== latestVersion) {
        return NextResponse.json(
          { error: commentsMessages.latestVersionOnly || 'Comments are only possible on the latest version.' },
          { status: 403 }
        )
      }
    }

    // A client comment is always filed under the version of its video
    const finalVideoVersion = isAdmin ? videoVersion || video.version : video.version

    // A reply must belong to this project; replies are one level deep, so a reply
    // to a reply is attached to the same thread.
    let finalParentId: string | null = null
    if (parentId) {
      const parent = await prisma.comment.findUnique({
        where: { id: parentId },
        select: { id: true, projectId: true, parentId: true },
      })

      if (!parent || parent.projectId !== projectId) {
        return NextResponse.json(
          { error: commentsMessages.operationFailed || 'Operation failed' },
          { status: 400 }
        )
      }

      finalParentId = parent.parentId ?? parent.id
    }

    // Attachments are checked before the comment exists, so a rejected request leaves nothing behind
    let attachmentIds: string[] = []
    let attachmentNames: string[] | undefined
    if (assetIds && assetIds.length > 0) {
      const assets = await prisma.videoAsset.findMany({
        where: {
          id: { in: assetIds },
          videoId,
          uploadedBy: 'client',
          uploadedBySessionId: uploaderSessionId,
          commentId: null,
        },
        select: { id: true, fileName: true },
      })

      if (assets.length !== new Set(assetIds).size) {
        return NextResponse.json(
          { error: commentsMessages.invalidAttachments || 'One or more attachments are invalid or no longer available. Please attach the file again.' },
          { status: 400 }
        )
      }

      attachmentIds = assets.map(a => a.id)
      attachmentNames = assets.map(a => a.fileName)
    }

    // Create comment
    const comment = await prisma.comment.create({
      data: {
        projectId,
        videoId,
        videoVersion: finalVideoVersion || null,
        timecode,
        timecodeEnd: timecodeEnd || null,
        content: contentValidation.sanitizedContent!,
        authorName: contentValidation.sanitizedAuthorName,
        authorEmail: finalAuthorEmail,
        isInternal: isInternal || false,
        parentId: finalParentId,
        userId: authContext.user?.id || null,
        annotations: annotations || undefined,
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            username: true,
            email: true,
          }
        },
        replies: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                username: true,
                email: true,
              }
            }
          },
          orderBy: { createdAt: 'asc' }
        }
      }
    })

    if (attachmentIds.length > 0) {
      await prisma.videoAsset.updateMany({
        where: { id: { in: attachmentIds }, commentId: null },
        data: { commentId: comment.id },
      })
    }

    await handleCommentNotifications({
      comment,
      projectId,
      videoId,
      parentId: finalParentId ?? undefined,
      attachmentNames,
    })

    const allComments = await fetchProjectComments(projectId)

    const sanitizedComments = allComments.map((comment: any) =>
      sanitizeComment(comment, isAdmin, isAuthenticated, fallbackName)
    )

    return NextResponse.json(sanitizedComments)
  } catch (error) {
    logError('Error creating comment:', error)
    return NextResponse.json({ error: commentsMessages.operationFailed || 'Operation failed' }, { status: 500 })
  }
}
