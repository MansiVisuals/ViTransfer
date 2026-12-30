import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { getVideoQueue } from '@/lib/queue'
import { deleteFile } from '@/lib/storage'
import { rateLimit } from '@/lib/rate-limit'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { z } from 'zod'
import { logError } from '@/lib/logging'
import { safeParseBodyTolerant } from '@/lib/validation'

export const runtime = 'nodejs'




const reprocessSchema = z.object({
  videoIds: z.array(z.string().min(1)).max(50).optional(),
})

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const projectMessages = messages?.projects || {}

  // Check authentication - only admins can reprocess
  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  // Rate limit to avoid enqueue abuse
  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 10,
    message: projectMessages.tooManyReprocessRequests || 'Too many reprocess requests. Please slow down.',
  }, 'project-reprocess')
  if (rateLimitResult) return rateLimitResult

  try {
    const { id: projectId } = await params
    const parsedBody = await safeParseBodyTolerant(request)
    if (!parsedBody.success) return parsedBody.response
    const body = parsedBody.data
    const parsed = reprocessSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 })
    }
    const { videoIds } = parsed.data

    // Only READY or ERROR videos, narrowed to videoIds when given
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: {
        id: true,
        videos: {
          where: {
            status: { in: ['READY', 'ERROR'] },
            ...(videoIds && videoIds.length > 0 ? { id: { in: videoIds } } : {}),
          },
          select: {
            id: true,
            name: true,
            versionLabel: true,
            originalStoragePath: true,
            thumbnailPath: true,
            preview2160Path: true,
            preview1080Path: true,
            preview720Path: true,
            cleanPreview2160Path: true,
            cleanPreview1080Path: true,
            cleanPreview720Path: true,
          },
        },
      },
    })

    if (!project) {
      return NextResponse.json({ error: projectMessages.projectNotFoundApi || 'Project not found' }, { status: 404 })
    }

    const videosToReprocess = project.videos

    if (videosToReprocess.length === 0) {
      return NextResponse.json({
        error: projectMessages.noVideosAvailableForReprocessing || 'No videos available for reprocessing',
      }, { status: 400 })
    }

    // Thumbnails that are one of the video's own assets
    const thumbnailPaths = videosToReprocess
      .map(video => video.thumbnailPath)
      .filter((thumbnailPath): thumbnailPath is string => Boolean(thumbnailPath))
    const thumbnailAssets = thumbnailPaths.length > 0
      ? await prisma.videoAsset.findMany({
          where: {
            videoId: { in: videosToReprocess.map(video => video.id) },
            storagePath: { in: thumbnailPaths },
          },
          select: { videoId: true, storagePath: true },
        })
      : []
    const assetThumbnails = new Set(thumbnailAssets.map(asset => `${asset.videoId}:${asset.storagePath}`))

    const videoQueue = getVideoQueue()
    const reprocessed = []

    for (const video of videosToReprocess) {
      // Preserve user-uploaded thumbnails (asset-based) so reprocessing doesn't delete them
      const hasCustomThumbnail = video.thumbnailPath
        ? assetThumbnails.has(`${video.id}:${video.thumbnailPath}`) || video.thumbnailPath.includes('/videos/assets/')
        : false

      // Delete old preview files (keep original safe)
      const filesToDelete = [
        video.preview2160Path,
        video.preview720Path,
        video.preview1080Path,
        video.cleanPreview2160Path,
        video.cleanPreview720Path,
        video.cleanPreview1080Path,
        // Only delete system-generated thumbnails; keep custom assets intact
        hasCustomThumbnail ? null : video.thumbnailPath,
      ].filter(Boolean) as string[]

      await Promise.allSettled(
        filesToDelete.map(filePath => deleteFile(filePath))
      )

      // Reset video status and clear preview paths
      await prisma.video.update({
        where: { id: video.id },
        data: {
          status: 'PROCESSING',
          preview2160Path: null,
          preview720Path: null,
          preview1080Path: null,
          cleanPreview2160Path: null,
          cleanPreview720Path: null,
          cleanPreview1080Path: null,
          // Keep custom thumbnails; regenerate only system thumbnails
          thumbnailPath: hasCustomThumbnail ? video.thumbnailPath : null,
        },
      })

      // Re-queue video for processing
      await videoQueue.add('process-video', {
        videoId: video.id,
        originalStoragePath: video.originalStoragePath,
        projectId: project.id,
      })

      reprocessed.push({
        id: video.id,
        name: video.name,
        versionLabel: video.versionLabel,
      })
    }

    return NextResponse.json({
      success: true,
      count: reprocessed.length,
      videos: reprocessed,
    })
  } catch (error) {
    logError('Error reprocessing videos:', error)
    return NextResponse.json(
      { error: projectMessages.failedToReprocessVideos || 'Failed to reprocess videos' },
      { status: 500 }
    )
  }
}
