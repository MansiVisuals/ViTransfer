import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { deleteFile } from '@/lib/storage'
import { requireApiAdmin } from '@/lib/auth'
import { getAutoApproveProject } from '@/lib/settings'
import { rateLimit } from '@/lib/rate-limit'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError, logMessage } from '@/lib/logging'
import { safeParseBody } from '@/lib/validation'
import { everyVideoGroupApproved } from '@/lib/video-groups'
import { queueCleanPreview } from '@/lib/queue'

export const runtime = 'nodejs'




// GET /api/videos/[id] - Get video status (for polling during processing)
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const videoMessages = messages?.videos || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 120, // Allow 2 requests per second for polling
    message: videoMessages.tooManyVideoStatusRequests || 'Too many video status requests. Please slow down.',
  }, 'video-status')
  if (rateLimitResult) return rateLimitResult

  try {
    const { id } = await params
    
    const video = await prisma.video.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        status: true,
        processingProgress: true,
        processingError: true,
        duration: true,
        width: true,
        height: true,
      }
    })

    if (!video) {
  return NextResponse.json({ error: videoMessages.videoNotFoundApi || 'Video not found' }, { status: 404 })
    }

    return NextResponse.json(video)
  } catch (error) {
    logError('Error fetching video status:', error)
    return NextResponse.json(
      { error: videoMessages.failedToFetchVideoStatus || 'Failed to fetch video status' },
      { status: 500 }
    )
  }
}

async function updateProjectStatus(
  projectId: string,
  videoId: string,
  approved: boolean,
  currentStatus: string
): Promise<void> {
  const allVideos = await prisma.video.findMany({
    where: { projectId },
    select: { approved: true, name: true }
  })
  const allApproved = everyVideoGroupApproved(allVideos)

  const autoApprove = await getAutoApproveProject()

  if (allApproved && approved && autoApprove) {
    await prisma.project.update({
      where: { id: projectId },
      data: {
        status: 'APPROVED',
        approvedAt: new Date(),
        approvedVideoId: videoId
      }
    })
  } else if (!approved && currentStatus === 'APPROVED') {
    await prisma.project.update({
      where: { id: projectId },
      data: {
        status: 'IN_REVIEW',
        approvedAt: null,
        approvedVideoId: null
      }
    })
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const videoMessages = messages?.videos || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 60,
    message: videoMessages.tooManyVideoUpdateRequests || 'Too many video update requests. Please slow down.',
  }, 'video-update')
  if (rateLimitResult) return rateLimitResult

  let isApprovalUpdate = false

  try {
    const { id } = await params
    const parsedBody = await safeParseBody(request)
    if (!parsedBody.success) return parsedBody.response
    const { approved, name, versionLabel } = parsedBody.data ?? {}
    isApprovalUpdate = approved !== undefined

    if (approved !== undefined && typeof approved !== 'boolean') {
      return NextResponse.json(
        { error: videoMessages.invalidApprovedBoolean || 'Invalid request: approved must be a boolean' },
        { status: 400 }
      )
    }

    if (name !== undefined && (!name || typeof name !== 'string' || name.trim().length === 0)) {
      return NextResponse.json(
        { error: videoMessages.invalidName || 'Invalid request: name must be a non-empty string' },
        { status: 400 }
      )
    }

    if (versionLabel !== undefined && (!versionLabel || typeof versionLabel !== 'string' || versionLabel.trim().length === 0)) {
      return NextResponse.json(
        { error: videoMessages.invalidVersionLabel || 'Invalid request: versionLabel must be a non-empty string' },
        { status: 400 }
      )
    }

    if (approved === undefined && name === undefined && versionLabel === undefined) {
      return NextResponse.json(
        { error: videoMessages.invalidUpdateRequest || 'Invalid request: at least one field must be provided' },
        { status: 400 }
      )
    }

    const video = await prisma.video.findUnique({
      where: { id },
      include: { project: true }
    })

    if (!video) {
  return NextResponse.json({ error: videoMessages.videoNotFoundApi || 'Video not found' }, { status: 404 })
    }

    const updateData: any = {}

    if (approved !== undefined) {
      updateData.approved = approved
      updateData.approvedAt = approved ? new Date() : null
    }

    if (name !== undefined) {
      updateData.name = name.trim()
    }

    if (versionLabel !== undefined) {
      updateData.versionLabel = versionLabel.trim()
    }

    if (approved) {
      // One transaction, so two concurrent approvals of different versions cannot both win
      await prisma.$transaction([
        prisma.video.updateMany({
          where: {
            projectId: video.projectId,
            name: video.name,
            id: { not: id },
          },
          data: {
            approved: false,
            approvedAt: null,
          },
        }),
        prisma.video.update({
          where: { id },
          data: updateData
        }),
      ])
    } else {
      await prisma.video.update({
        where: { id },
        data: updateData
      })
    }

    if (approved !== undefined) {
      logMessage(`[VIDEO-APPROVAL] Admin toggled approval for video ${id} to ${approved}`)
      await updateProjectStatus(video.projectId, id, approved, video.project.status)

      if (approved && !video.approved) {
        try {
          if (await queueCleanPreview(video.project, video)) {
            logMessage(`[VIDEO-APPROVAL] Queued clean preview generation for video ${id}`)
          }
        } catch (queueError) {
          logError('[VIDEO-APPROVAL] Failed to queue clean preview job:', queueError)
        }
      }

      // Admin-toggled approvals don't send email notifications (only client-initiated ones do)
      logMessage('[VIDEO-APPROVAL] Admin approval - emails NOT sent (by design)')
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    logError('Error updating video:', error)
    return NextResponse.json(
      {
        error: isApprovalUpdate
          ? messages?.projects?.failedToUpdateVideoApproval || 'Failed to update video approval'
          : videoMessages.failedToUpdateName || 'Failed to update video name'
      },
      { status: 500 }
    )
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const videoMessages = messages?.videos || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 30,
    message: videoMessages.tooManyVideoDeleteRequests || 'Too many video delete requests. Please slow down.',
  }, 'video-delete')
  if (rateLimitResult) return rateLimitResult

  try {
    const { id } = await params
    const video = await prisma.video.findUnique({
      where: { id },
      include: {
        assets: true,
      }
    })

    if (!video) {
      return NextResponse.json({ error: videoMessages.videoNotFoundApi || 'Video not found' }, { status: 404 })
    }

    try {
      // An asset file copied to another video stays until its last record is gone
      const assetPaths = Array.from(new Set(video.assets.map((asset) => asset.storagePath)))
      const pathsUsedElsewhere = new Set<string>()
      if (assetPaths.length > 0) {
        const sharedAssets = await prisma.videoAsset.findMany({
          where: {
            storagePath: { in: assetPaths },
            videoId: { not: id },
          },
          select: { storagePath: true },
          distinct: ['storagePath'],
        })
        for (const sharedAsset of sharedAssets) pathsUsedElsewhere.add(sharedAsset.storagePath)
      }

      const filesToDelete = [
        ...assetPaths.filter((assetPath) => !pathsUsedElsewhere.has(assetPath)),
        video.originalStoragePath,
        video.preview2160Path,
        video.preview1080Path,
        video.preview720Path,
        video.cleanPreview2160Path,
        video.cleanPreview1080Path,
        video.cleanPreview720Path,
      ]
      for (const filePath of filesToDelete) {
        if (!filePath) continue
        try {
          await deleteFile(filePath)
        } catch (error) {
          logError(`Failed to delete ${filePath} for video ${video.id}:`, error)
        }
      }

      if (video.thumbnailPath) {
        const thumbnailSharedAssets = await prisma.videoAsset.count({
          where: {
            storagePath: video.thumbnailPath,
            videoId: { not: id },
          },
        })
        const thumbnailSharedVideos = await prisma.video.count({
          where: {
            thumbnailPath: video.thumbnailPath,
            id: { not: id },
          },
        })

        if (thumbnailSharedAssets === 0 && thumbnailSharedVideos === 0) {
          await deleteFile(video.thumbnailPath)
        }
      }
    } catch (error) {
      logError(`Failed to delete files for video ${video.id}:`, error)
    }

    await prisma.video.delete({
      where: { id: id },
    })

    return NextResponse.json({
      success: true,
      message: videoMessages.videoDeletedSuccessfully || 'Video and all related files deleted successfully',
    })
  } catch (error) {
    logError('Error deleting video:', error)
    return NextResponse.json(
      { error: videoMessages.failedToDeleteVideoApi || 'Failed to delete video' },
      { status: 500 }
    )
  }
}
