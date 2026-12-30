import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { lazyDownloadFile, sanitizeFilenameForHeader } from '@/lib/storage'
import { createZipEntryNamer, sanitizeZipEntrySegment } from '@/lib/zip-entries'
import { rateLimitByIp } from '@/lib/rate-limit'
import { getRedis, consumeTokenAtomically } from '@/lib/redis'
import { getClientIpAddress } from '@/lib/utils'
import { isShareSessionRevoked, isShareAccessRevokedSince } from '@/lib/session-invalidation'
import { getDownloadLinkSettings } from '@/lib/settings'
import { logSecurityEvent, trackVideoAccess } from '@/lib/video-access'
import { ZipArchive } from 'archiver'
import { Readable } from 'stream'
import crypto from 'crypto'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError, logMessage } from '@/lib/logging'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Stream ZIP file directly to browser - NO memory loading
 * Token-based authentication with automatic expiry
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  try {
    const locale = await getConfiguredLocale()
    const messages = await loadLocaleMessages(locale)
    const shareMessages = messages?.share || {}

    const { token } = await params

    const rateLimitResult = await rateLimitByIp(request, {
      windowMs: 60 * 1000,
      maxRequests: 30,
      message: shareMessages.tooManyRequestsGeneric || 'Too many download requests. Please slow down.',
    }, 'zip-download-ip')

    if (rateLimitResult) {
      await logSecurityEvent({
        type: 'RATE_LIMIT_HIT',
        severity: 'WARNING',
        ipAddress: getClientIpAddress(request),
        details: { limit: 'ZIP download', window: '1 minute' },
        wasBlocked: true,
      })
      return rateLimitResult
    }

    // Verify token (single-use token consumed atomically after validation)
    const redis = getRedis()
    const tokenKey = `zip_download:${token}`
    const rawTokenData = await redis.get(tokenKey)

    if (!rawTokenData) {
      logMessage('[DOWNLOAD] Invalid or expired zip download token')
      return NextResponse.json({ error: shareMessages.invalidOrExpiredDownloadLink || 'Invalid or expired download link' }, { status: 403 })
    }

    const tokenData = JSON.parse(rawTokenData)
    const { videoId, projectId, assetIds, includeVideo, sessionId, ipAddress, userAgentHash } = tokenData

    // Bind token usage to the requester fingerprint that generated it
    const requestIp = getClientIpAddress(request)
    const requestUaHash = crypto
      .createHash('sha256')
      .update(request.headers.get('user-agent') || 'unknown')
      .digest('hex')

    if (ipAddress !== requestIp || userAgentHash !== requestUaHash) {
      await logSecurityEvent({
        type: 'TOKEN_SESSION_MISMATCH',
        severity: 'WARNING',
        projectId,
        videoId,
        sessionId,
        ipAddress: requestIp,
        details: { reason: 'zip-token-fingerprint-mismatch' },
        wasBlocked: true,
      })
      return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 403 })
    }

    // A link outlives its share session unless revocation is checked here.
    if (
      tokenData.isAdmin !== true &&
      (await isShareSessionRevoked(sessionId) ||
        await isShareAccessRevokedSince(projectId, tokenData.createdAt))
    ) {
      return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 403 })
    }

    const video = await prisma.video.findUnique({
      where: { id: videoId },
      select: {
        projectId: true,
        name: true,
        versionLabel: true,
        approved: true,
        originalFileName: true,
        originalStoragePath: true,
        project: {
          select: { status: true, photoOnlyShare: true, allowAssetDownload: true },
        },
      },
    })

    if (!video || video.projectId !== projectId) {
      return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 403 })
    }

    // A link outlives the request that minted it, so what allowed it is checked again:
    // the project is still shared with videos, assets are downloadable and the video is approved.
    if (
      tokenData.isAdmin !== true &&
      (video.project.photoOnlyShare ||
        video.project.status === 'ARCHIVED' ||
        !video.project.allowAssetDownload ||
        !video.approved)
    ) {
      return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 403 })
    }

    const assets = await prisma.videoAsset.findMany({
      where: {
        id: { in: assetIds },
        videoId,
        uploadCompletedAt: { not: null },
      },
      select: { fileName: true, storagePath: true },
    })

    if (assets.length === 0) {
      return NextResponse.json({ error: shareMessages.noValidAssetsFound || 'No valid assets found' }, { status: 404 })
    }

    // Atomically consume token after all authorization checks pass.
    // This prevents invalid requesters from burning the token and avoids replay races.
    const { maxUses } = await getDownloadLinkSettings()
    const consumed = await consumeTokenAtomically(redis, tokenKey, rawTokenData, maxUses)
    if (!consumed) {
      return NextResponse.json({ error: shareMessages.invalidOrExpiredDownloadLink || 'Invalid or expired download link' }, { status: 403 })
    }

    // Track download analytics fire-and-forget — must not block the zip stream
    // from starting, otherwise the browser save dialog is delayed.
    if (sessionId) {
      void trackVideoAccess({
        videoId,
        projectId,
        eventType: 'DOWNLOAD_COMPLETE',
        assetIds: assetIds,
        isAdmin: tokenData.isAdmin === true,
      }).catch(() => {})
    }

    // Create ZIP archive with streaming (no memory buffer).
    // store: true (no compression) — videos and most asset files are already
    // compressed, so deflate would burn CPU for no size win and would actually
    // bottleneck the stream. Store mode is just header + raw bytes, much faster.
    const archive = new ZipArchive({
      store: true,
    })

    archive.on('error', (err) => {
      logError('ZIP archive error:', err)
    })

    const uniqueEntryName = createZipEntryNamer()

    if (includeVideo && video.originalStoragePath) {
      const ext = video.originalFileName?.match(/\.[^.]+$/)?.[0] || '.mp4'
      const videoFileName = sanitizeZipEntrySegment(`${video.name}_${video.versionLabel}${ext}`)
      archive.append(lazyDownloadFile(video.originalStoragePath), { name: uniqueEntryName(videoFileName) })
    }

    for (const asset of assets) {
      archive.append(lazyDownloadFile(asset.storagePath), { name: uniqueEntryName(sanitizeZipEntrySegment(asset.fileName)) })
    }

    // Finalize archive (must be called before streaming)
    void archive.finalize()

    const readableStream = Readable.toWeb(archive as any) as ReadableStream

    const sanitizedVideoName = video.name.replace(/[^a-zA-Z0-9._-]/g, '_')
    const suffix = includeVideo ? 'complete' : 'assets'
    const zipFilename = sanitizeFilenameForHeader(
      `${sanitizedVideoName}_${video.versionLabel}_${suffix}.zip`
    )

    return new NextResponse(readableStream, {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${zipFilename}"`,
        'Cache-Control': 'private, no-cache',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch (error) {
    // Download errors are technical issues, not security events
    logError('[DOWNLOAD] ZIP download error:', error)
    const locale = await getConfiguredLocale().catch(() => 'en')
    const messages = await loadLocaleMessages(locale).catch(() => null)
    const shareMessages = messages?.share || {}
    return NextResponse.json({ error: shareMessages.downloadFailed || 'Download failed' }, { status: 500 })
  }
}
