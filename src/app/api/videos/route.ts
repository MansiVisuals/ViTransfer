import { NextRequest, NextResponse } from 'next/server'
import { safeParseBody } from '@/lib/validation'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { sanitizeFilename, validateUploadedFile } from '@/lib/file-validation'
import { getRateLimitSettings } from '@/lib/settings'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'

export const runtime = 'nodejs'




// Prevent static generation for this route
export const dynamic = 'force-dynamic'

export async function POST(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const videoMessages = messages?.videos || {}

  // SECURITY: Require admin authentication
  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  // Rate limiting: configurable video uploads per hour
  const { videoUploadRateLimit } = await getRateLimitSettings()
  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 60 * 1000, // 1 hour
    maxRequests: videoUploadRateLimit,
    message: videoMessages.tooManyVideoUploads || 'Too many video uploads. Please try again later.'
  }, 'upload-video')
  if (rateLimitResult) return rateLimitResult

  try {
    const parsedBody = await safeParseBody(request)
    if (!parsedBody.success) return parsedBody.response
    const body = parsedBody.data ?? {}
    const { projectId, versionLabel, originalFileName, originalFileSize, name, mimeType } = body

    // Validate required fields
    if (typeof name !== 'string' || !name.trim()) {
  return NextResponse.json({ error: videoMessages.videoNameRequired || 'Video name is required' }, { status: 400 })
    }

    const videoName = name.trim()

    if (typeof projectId !== 'string' || !projectId) {
      return NextResponse.json({ error: videoMessages.projectNotFoundApi || 'Project not found' }, { status: 404 })
    }

    if (versionLabel !== undefined && versionLabel !== null && typeof versionLabel !== 'string') {
      return NextResponse.json(
        { error: videoMessages.invalidVersionLabel || 'Invalid request: versionLabel must be a non-empty string' },
        { status: 400 }
      )
    }

    const fileSizeBytes = typeof originalFileSize === 'number' || typeof originalFileSize === 'string'
      ? Number(originalFileSize)
      : NaN
    if (!Number.isSafeInteger(fileSizeBytes) || fileSizeBytes <= 0) {
      return NextResponse.json({ error: 'Invalid file size' }, { status: 400 })
    }

    if (typeof originalFileName !== 'string' || !originalFileName) {
      return NextResponse.json({ error: 'Invalid file' }, { status: 400 })
    }

    // Validate uploaded file
    const fileValidation = validateUploadedFile(originalFileName, mimeType || 'video/mp4')

    if (!fileValidation.valid) {
      return NextResponse.json(
        { error: fileValidation.error || 'Invalid file' },
        { status: 400 }
      )
    }

    const sanitizedOriginalFileName = fileValidation.sanitizedFilename || sanitizeFilename(originalFileName)

    // Get the project and existing videos with the same name
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      include: {
        videos: {
          where: { name: videoName },
          orderBy: { version: 'desc' },
          take: 1,
        },
        _count: { select: { videos: { where: { name: videoName } } } },
      },
    })

    if (!project) {
  return NextResponse.json({ error: videoMessages.projectNotFoundApi || 'Project not found' }, { status: 404 })
    }

    // Calculate next version number for this specific video name
    const nextVersion = project.videos.length > 0 ? project.videos[0].version + 1 : 1

    // Check if revisions are enabled and validate (per-video tracking)
    if (project.enableRevisions && project.maxRevisions > 0) {
      // Count existing versions for this specific video name
      const existingVersionCount = project._count.videos

      if (existingVersionCount >= project.maxRevisions) {
        return NextResponse.json(
          { error: (videoMessages.maxRevisionsExceeded || 'Maximum revisions ({maxRevisions}) exceeded for this video').replace('{maxRevisions}', String(project.maxRevisions)) },
          { status: 400 }
        )
      }
    }

    // Create video record
    const video = await prisma.video.create({
      data: {
        projectId,
        name: videoName,
        version: nextVersion,
        versionLabel: versionLabel || `v${nextVersion}`,
        originalFileName,
        originalFileSize: BigInt(fileSizeBytes),
        originalStoragePath: `projects/${projectId}/videos/original-${Date.now()}-${sanitizedOriginalFileName}`,
        status: 'UPLOADING',
        duration: 0,
        width: 0,
        height: 0,
      },
    })

    // Return videoId - TUS will handle upload directly
    return NextResponse.json({
      videoId: video.id,
    })
  } catch (error) {
    logError('Error creating video:', error)
    return NextResponse.json({ error: videoMessages.failedToCreateVideo || 'Failed to create video' }, { status: 500 })
  }
}
