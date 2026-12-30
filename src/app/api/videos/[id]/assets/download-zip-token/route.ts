import { NextRequest, NextResponse } from 'next/server'
import { safeParseBody } from '@/lib/validation'
import { prisma } from '@/lib/db'
import { verifyProjectAccess } from '@/lib/project-access'
import { rateLimit } from '@/lib/rate-limit'
import { getRedis } from '@/lib/redis'
import { getClientIpAddress } from '@/lib/utils'
import { getDownloadLinkSettings } from '@/lib/settings'
import crypto from 'crypto'
import { z } from 'zod'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'


export const runtime = 'nodejs'

const downloadZipTokenSchema = z.object({
  assetIds: z.array(z.string().min(1)).min(1, 'No assets selected').max(50, 'Too many assets requested'),
  includeVideo: z.boolean().optional(),
})

/**
 * Generate a temporary download token for ZIP downloads
 * This allows using window.open() for non-blocking downloads
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const videoMessages = messages?.videos || {}

  const { id: videoId } = await params

  // Rate limit ZIP token generation
  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 10,
  message: videoMessages.tooManyAssetZipTokenRequests || 'Too many asset download requests. Please slow down.',
  }, `asset-zip-token:${videoId}`)
  if (rateLimitResult) return rateLimitResult

  try {
    // Parse request body for selected asset IDs
    const parsedBody = await safeParseBody(request)
    if (!parsedBody.success) return parsedBody.response
    const body = parsedBody.data ?? {}
    const parsed = downloadZipTokenSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 })
    }
    const { assetIds, includeVideo } = parsed.data

    // Get video with project info
    const video = await prisma.video.findUnique({
      where: { id: videoId },
      include: { project: true },
    })

    if (!video) {
  return NextResponse.json({ error: videoMessages.videoNotFoundApi || 'Video not found' }, { status: 404 })
    }

    const project = video.project

    // SECURITY: Verify user has access to this project (admin OR valid share session)
    const accessCheck = await verifyProjectAccess(
      request,
      project.id,
      project.authMode,
      {
        requireVideoAccess: true,
        allowGuest: false,
        requiredPermission: 'download',
      }
    )

    const sessionId = accessCheck.shareTokenSessionId
    if (!accessCheck.authorized || !sessionId) {
  return NextResponse.json({ error: videoMessages.unauthorizedApi || 'Unauthorized' }, { status: 403 })
    }


    // For non-admins, verify asset download settings and video approval
    if (!accessCheck.isAdmin) {
      if (!project.allowAssetDownload) {
        return NextResponse.json(
          { error: videoMessages.assetDownloadsNotAllowedProject || 'Asset downloads are not allowed for this project' },
          { status: 403 }
        )
      }

      if (!video.approved) {
        return NextResponse.json(
          { error: videoMessages.assetsApprovedOnly || 'Assets are only available for approved videos' },
          { status: 403 }
        )
      }
    }

    // Verify all asset IDs belong to this video
    const assets = await prisma.videoAsset.findMany({
      where: {
        id: { in: assetIds },
        videoId,
        uploadCompletedAt: { not: null },
      },
    })

    if (assets.length === 0) {
  return NextResponse.json({ error: messages?.share?.noValidAssetsFound || 'No valid assets found' }, { status: 404 })
    }

    if (assets.length !== assetIds.length) {
  return NextResponse.json({ error: videoMessages.someAssetsInvalid || 'Some assets are invalid' }, { status: 400 })
    }

    // Generate secure token
    const token = crypto.randomBytes(32).toString('base64url')

    // Store token in Redis with asset IDs and metadata
    const redis = getRedis()
    const ipAddress = getClientIpAddress(request)
    const userAgentHash = crypto
      .createHash('sha256')
      .update(request.headers.get('user-agent') || 'unknown')
      .digest('hex')

    const tokenData = {
      videoId,
      projectId: project.id,
      assetIds,
      includeVideo: includeVideo || false,
      sessionId,
      ipAddress,
      userAgentHash,
      createdAt: Date.now(),
      isAdmin: accessCheck.isAdmin || false,
    }

    const { ttlSeconds } = await getDownloadLinkSettings()
    await redis.setex(`zip_download:${token}`, ttlSeconds, JSON.stringify(tokenData))

    // Return download URL
    return NextResponse.json({
      url: `/api/content/zip/${token}`,
    })
  } catch (error) {
    logError('ZIP download token generation error:', error)
    return NextResponse.json(
      { error: videoMessages.failedToGenerateDownloadLink || 'Failed to generate download link' },
      { status: 500 }
    )
  }
}
