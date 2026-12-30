import { NextRequest, NextResponse } from 'next/server'
import { verifyVideoAccessToken, detectHotlinking, trackVideoAccess, logSecurityEvent, getSecuritySettings } from '@/lib/video-access'
import { getRedis } from '@/lib/redis'
import { prisma } from '@/lib/db'
import { createReadStream } from 'fs'
import { stat as statFile } from 'fs/promises'
import { getFilePath, sanitizeFilenameForHeader, getVideoContentType, isS3Mode, createWebReadableStream } from '@/lib/storage'
import { s3GetPresignedDownloadUrl, s3GetPresignedStreamUrl, s3FileExists } from '@/lib/s3-storage'
import { sanitizeContentType } from '@/lib/file-validation'
import { rateLimitByIp } from '@/lib/rate-limit'
import { getClientIpAddress } from '@/lib/utils'
import { getAuthContext } from '@/lib/auth'
import { isShareSessionRevoked, isShareAccessRevokedSince } from '@/lib/session-invalidation'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
import {
  STREAM_CHUNK_SIZE_BYTES,
  STREAM_HIGH_WATER_MARK_BYTES,
  parseBoundedRangeHeader,
  parseDownloadRangeHeader,
} from '@/lib/transfer-tuning'


export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const CONTENT_SESSION_WINDOW_SECONDS = 60


/**
 * Content delivery endpoint - streams video/thumbnail content with security checks
 * The access token in the path is the credential; adds rate limiting and hotlink protection
 * Supports range requests for video streaming and direct downloads
 *
 * @param request - NextRequest with authorization header and optional range header
 * @param params - Route params containing the video access token
 * @returns Video/thumbnail stream with appropriate headers, or error response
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
    const { searchParams } = new URL(request.url)
    const isDownload = searchParams.get('download') === 'true'
    const assetId = searchParams.get('assetId')

    const securitySettings = await getSecuritySettings()

    const ipRateLimitResult = await rateLimitByIp(request, {
      windowMs: 60 * 1000,
      maxRequests: securitySettings.ipRateLimit,
      message: shareMessages.tooManyNetworkRequests || 'Too many requests from your network. Please slow down and try again later.'
    }, 'content-stream-ip')

    if (ipRateLimitResult) {
      await logSecurityEvent({
        type: 'RATE_LIMIT_HIT',
        severity: 'WARNING',
        ipAddress: getClientIpAddress(request),
        details: { limit: 'IP-based', window: '1 minute' },
        wasBlocked: true
      })

      return ipRateLimitResult
    }

    const authContext = await getAuthContext(request)

    const redis = getRedis()
    const verifiedToken = await verifyVideoAccessToken(token)

    if (!verifiedToken) {
      return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 403 })
    }

    const sessionId = verifiedToken.sessionId

    // Determine if this is an admin request (JWT token OR explicit isAdmin flag in token data)
    const isAdminRequest = authContext.isAdmin || verifiedToken.isAdmin === true

    // A token outlives its share session unless revocation is checked here.
    if (
      !isAdminRequest &&
      (await isShareSessionRevoked(sessionId) ||
        await isShareAccessRevokedSince(verifiedToken.projectId, verifiedToken.createdAt))
    ) {
      return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 403 })
    }

    // Stream tokens are handed to every viewer; only download-capable ones may fetch files.
    if (isDownload && !isAdminRequest && verifiedToken.canDownload === false) {
      return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 403 })
    }

    // Session-based content rate limiting.
    // Range requests (video scrubbing/seeking) are normal browser behaviour and are
    // already guarded by the IP rate limit, hotlink detection, and the per-video
    // frequency counter in detectHotlinking (>3000 req / 5 min). Only count
    // non-range requests (initial video loads, downloads, thumbnails) against the
    // session budget so that scrubbing never triggers a 429.
    const rangeHeader = request.headers.get('range')
    const isRangeRequest = !!rangeHeader

    if (!isRangeRequest) {
      const sessionCounterKey = `content-session-count:${sessionId}`
      const sessionCount = await redis.incr(sessionCounterKey)
      if (sessionCount === 1) {
        await redis.expire(sessionCounterKey, CONTENT_SESSION_WINDOW_SECONDS)
      }

      const sessionRateLimit = isAdminRequest
        ? securitySettings.sessionRateLimit
        : securitySettings.shareSessionRateLimit

      if (sessionCount > sessionRateLimit) {
        await logSecurityEvent({
          type: 'RATE_LIMIT_HIT',
          severity: 'INFO',
          projectId: verifiedToken.projectId,
          sessionId,
          ipAddress: getClientIpAddress(request),
          details: {
            limit: isAdminRequest ? 'Admin session-based' : 'Share session-based',
            window: '1 minute'
          },
          wasBlocked: true
        })

        return NextResponse.json({
          error: shareMessages.videoStreamingRateLimitExceeded || 'Video streaming rate limit exceeded. Please wait a moment.'
        }, { status: 429, headers: { 'Retry-After': String(CONTENT_SESSION_WINDOW_SECONDS) } })
      }
    }

    const hotlinkCheck = securitySettings.hotlinkProtection === 'DISABLED'
      ? { isHotlinking: false as const }
      : await detectHotlinking(
          request,
          sessionId,
          verifiedToken.videoId,
          verifiedToken.projectId
        )

    if (hotlinkCheck.isHotlinking) {
      if (securitySettings.hotlinkProtection === 'BLOCK_STRICT') {
        await logSecurityEvent({
          type: 'HOTLINK_BLOCKED',
          severity: hotlinkCheck.severity || 'WARNING',
          projectId: verifiedToken.projectId,
          videoId: verifiedToken.videoId,
          sessionId,
          ipAddress: getClientIpAddress(request),
          referer: request.headers.get('referer') || undefined,
          details: { reason: hotlinkCheck.reason },
          wasBlocked: true
        })
        
        return NextResponse.json({
          error: shareMessages.accessDenied || 'Access denied'
        }, { status: 403 })
      }
    }

    const video = await prisma.video.findUnique({
      where: { id: verifiedToken.videoId },
      include: {
        project: {
          select: {
            title: true,
            status: true,
            photoOnlyShare: true,
            allowAssetDownload: true,
            usePreviewForApprovedPlayback: true,
          },
        },
      },
    })

    if (!video || video.projectId !== verifiedToken.projectId) {
      return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 404 })
    }

    // Photo-only delivery and archiving: tokens minted before the change stop working too
    if (!isAdminRequest && (video.project.photoOnlyShare || video.project.status === 'ARCHIVED')) {
      return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 404 })
    }

    const originalPath = video.originalStoragePath
    const requestedQuality = verifiedToken.quality

    const getPreferredPreviewPath = (preferClean: boolean): string | null => {
      const clean2160 = video.cleanPreview2160Path
      const clean1080 = video.cleanPreview1080Path
      const clean720 = video.cleanPreview720Path
      const wm2160 = video.preview2160Path
      const wm1080 = video.preview1080Path
      const wm720 = video.preview720Path

      const pick = (...paths: Array<string | null | undefined>): string | null => {
        return paths.find((p): p is string => Boolean(p)) || null
      }

      if (requestedQuality === '2160p') {
        return preferClean
          ? pick(clean2160, wm2160, clean1080, wm1080, clean720, wm720)
          : pick(wm2160, wm1080, wm720)
      }

      if (requestedQuality === '1080p') {
        return preferClean
          ? pick(clean1080, wm1080, clean720, wm720, clean2160, wm2160)
          : pick(wm1080, wm720, wm2160)
      }

      return preferClean
        ? pick(clean720, wm720, clean1080, wm1080, clean2160, wm2160)
        : pick(wm720, wm1080, wm2160)
    }

    let filePath: string | null = null
    let filename: string | null = null
    let contentType = getVideoContentType(video.originalFileName || '')

    if (assetId && isDownload) {
      const asset = await prisma.videoAsset.findUnique({
        where: { id: assetId }
      })

      if (!asset || asset.videoId !== video.id) {
      return NextResponse.json({ error: shareMessages.assetNotFound || 'Asset not found' }, { status: 404 })
      }

      // Check permissions (skip for admins and client-uploaded comment attachments)
      if (!isAdminRequest && asset.uploadedBy !== 'client') {
        if (!video.project.allowAssetDownload) {
          return NextResponse.json({ error: shareMessages.assetDownloadsNotAllowed || 'Asset downloads not allowed' }, { status: 403 })
        }

        if (!video.approved) {
          return NextResponse.json({ error: shareMessages.assetsOnlyAvailableForApprovedVideos || 'Assets only available for approved videos' }, { status: 403 })
        }
      }

      filePath = asset.storagePath
      filename = asset.fileName
      contentType = sanitizeContentType(asset.fileType)
    } else {
      if (verifiedToken.quality === 'thumbnail') {
        filePath = video.thumbnailPath
      } else if (isDownload && isAdminRequest && originalPath) {
        // Admin downloads should always use the original file, even before approval
        filePath = originalPath
      } else if (video.approved && originalPath) {
        // Check if project prefers preview playback after approval (for streaming, not downloads)
        if (!isDownload && video.project.usePreviewForApprovedPlayback) {
          // Prefer requested clean preview quality, then requested watermarked preview quality, then original
          filePath = getPreferredPreviewPath(true) || originalPath
        } else {
          filePath = originalPath
        }
      } else {
        // A finished video without previews had transcoding skipped, so the original is its
        // stream. While previews are still being made, viewers do not get the original instead.
        const originalFallback = isAdminRequest || video.status === 'READY' ? originalPath : null
        filePath = getPreferredPreviewPath(false) || originalFallback
      }
    }

    if (!filePath) {
      return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 404 })
    }

    // ── S3 mode: redirect browser directly to MinIO ───────────────────────────
    if (isS3Mode()) {
      const fileExistsOnS3 = await s3FileExists(filePath)
      if (!fileExistsOnS3) {
        return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 404 })
      }

      // Fire-and-forget — must not delay the 302 redirect back to the browser,
      // otherwise the native download dialog stalls.
      if (isDownload && !isRangeRequest && !isAdminRequest) {
        void trackVideoAccess({
          videoId: verifiedToken.videoId,
          projectId: verifiedToken.projectId,
          eventType: 'DOWNLOAD_COMPLETE',
          assetId: assetId || undefined,
        }).catch(() => {})
      }

      if (isDownload) {
        const rawFilename = filename || (video.approved
          ? video.originalFileName
          : `${video.project.title.replace(/[^a-z0-9]/gi, '_')}_${verifiedToken.quality}${(video.originalFileName || '.mp4').slice((video.originalFileName || '.mp4').lastIndexOf('.'))}`)
        const sanitizedFilename = sanitizeFilenameForHeader(rawFilename)
        const ct = assetId ? contentType : getVideoContentType(video.originalFileName || '')
        const presignedUrl = await s3GetPresignedDownloadUrl(filePath, 3600, sanitizedFilename, ct)
        return NextResponse.redirect(presignedUrl, {
          status: 302,
          headers: { 'Cache-Control': 'no-store' },
        })
      } else if (verifiedToken.quality === 'thumbnail') {
        // Thumbnails are static images that load in under a second — short-lived URL
        // minimizes the window if the presigned URL leaks.
        const presignedUrl = await s3GetPresignedStreamUrl(filePath, 300, 'image/jpeg')
        return NextResponse.redirect(presignedUrl, {
          status: 302,
          headers: { 'Cache-Control': 'no-store' },
        })
      } else {
        // Streaming (video player): long-lived presigned URL so range requests hit S3 directly
        const ct = getVideoContentType(video.originalFileName || '')
        const presignedUrl = await s3GetPresignedStreamUrl(filePath, 14400, ct)
        return NextResponse.redirect(presignedUrl, {
          status: 302,
          headers: { 'Cache-Control': 'no-store' },
        })
      }
    }
    // ── End S3 mode ───────────────────────────────────────────────────────────

    const fullPath = getFilePath(filePath)
    
    const stat = await statFile(fullPath).catch(() => null)

    if (!stat) {
      return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 404 })
    }

    if (isDownload && verifiedToken.quality === 'thumbnail') {
      return NextResponse.json({ error: shareMessages.thumbnailsCannotBeDownloaded || 'Thumbnails cannot be downloaded directly' }, { status: 403 })
    }

    const range = request.headers.get('range')

    const isThumbnail = verifiedToken.quality === 'thumbnail'
    // private: the URL is a credential, so shared caches must not keep the response
    const cacheControl = isThumbnail
      ? 'private, no-store, must-revalidate'
      : 'private, max-age=3600'

    if (isDownload) {
      // Use asset filename if available, otherwise generate from video info
      const rawFilename = filename || (video.approved
        ? video.originalFileName
        : `${video.project.title.replace(/[^a-z0-9]/gi, '_')}_${verifiedToken.quality}${(video.originalFileName || '.mp4').slice((video.originalFileName || '.mp4').lastIndexOf('.'))}`)
      const sanitizedFilename = sanitizeFilenameForHeader(rawFilename)

      if (!assetId) {
        contentType = isThumbnail ? 'image/jpeg' : getVideoContentType(video.originalFileName || '')
      }

      // Fire-and-forget — must NOT block the first response byte. The browser's
      // download dialog only appears after Content-Disposition headers are sent,
      // so any await here would visibly delay the "save as" prompt.
      const trackDownloadOnce = () => {
        if (!isAdminRequest) {
          void trackVideoAccess({
            videoId: verifiedToken.videoId,
            projectId: verifiedToken.projectId,
            eventType: 'DOWNLOAD_COMPLETE',
            assetId: assetId || undefined,
          }).catch(() => {})
        }
      }

      // If no Range header, stream entire file with 200 so downloads aren't truncated
      if (!range) {
        trackDownloadOnce()

        const fileStream = createReadStream(fullPath, { highWaterMark: STREAM_HIGH_WATER_MARK_BYTES })
        const readableStream = createWebReadableStream(fileStream)

        return new NextResponse(readableStream, {
          headers: {
            'Content-Type': contentType,
            'Content-Length': stat.size.toString(),
            'Accept-Ranges': 'bytes',
            'Content-Disposition': `attachment; filename="${sanitizedFilename}"`,
            'Cache-Control': 'private, no-cache',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'SAMEORIGIN',
            'Referrer-Policy': 'strict-origin-when-cross-origin',
          },
        })
      }

      // For downloads, honor the client's range as given. Open-ended
      // (bytes=0-) means "stream the rest" — capping it forced download
      // managers into many sequential round-trips through Prisma and
      // crippled throughput.
      const parsedRange = parseDownloadRangeHeader(range || 'bytes=0-', stat.size)
      if (!parsedRange) {
        return new NextResponse(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${stat.size}` },
        })
      }
      const { start, end } = parsedRange
      const chunksize = (end - start) + 1

      if (start === 0) {
        trackDownloadOnce()
      }

      const fileStream = createReadStream(fullPath, { start, end, highWaterMark: STREAM_HIGH_WATER_MARK_BYTES })
      const readableStream = createWebReadableStream(fileStream)

      return new NextResponse(readableStream, {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunksize.toString(),
          'Content-Type': contentType,
          'Content-Disposition': `attachment; filename="${sanitizedFilename}"`,
          'Cache-Control': 'private, no-cache',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'SAMEORIGIN',
          'Referrer-Policy': 'strict-origin-when-cross-origin',
        },
      })
    }

    if (range) {
      const parsedRange = parseBoundedRangeHeader(range, stat.size, STREAM_CHUNK_SIZE_BYTES)
      if (!parsedRange) {
        return new NextResponse(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${stat.size}` },
        })
      }
      const { start, end } = parsedRange
      const chunksize = (end - start) + 1

      const fileStream = createReadStream(fullPath, { start, end, highWaterMark: STREAM_HIGH_WATER_MARK_BYTES })
      const readableStream = createWebReadableStream(fileStream)

      if (!assetId) {
        if (isThumbnail) {
          contentType = 'image/jpeg'
        } else if (filePath === originalPath) {
          contentType = getVideoContentType(video.originalFileName || '')
        } else {
          contentType = 'video/mp4' // transcoded previews are always mp4
        }
      }

      return new NextResponse(readableStream, {
        status: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunksize.toString(),
          'Content-Type': contentType,
          'Cache-Control': cacheControl,
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'SAMEORIGIN',
          'Referrer-Policy': 'strict-origin-when-cross-origin',
        },
      })
    }

    const fileStream = createReadStream(fullPath, { highWaterMark: STREAM_HIGH_WATER_MARK_BYTES })
    const readableStream = createWebReadableStream(fileStream)

    if (!assetId) {
      if (isThumbnail) {
        contentType = 'image/jpeg'
      } else if (filePath === originalPath) {
        contentType = getVideoContentType(video.originalFileName || '')
      } else {
        contentType = 'video/mp4' // transcoded previews are always mp4
      }
    }

    return new NextResponse(readableStream, {
      headers: {
        'Content-Type': contentType,
        'Content-Length': stat.size.toString(),
        'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'SAMEORIGIN',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
      },
    })
  } catch (error) {
    // Stream errors are technical issues, not security events
    logError('[STREAM] Video streaming error:', error)

    const locale = await getConfiguredLocale().catch(() => 'en')
    const messages = await loadLocaleMessages(locale).catch(() => null)
    const shareMessages = messages?.share || {}
    return NextResponse.json({ error: shareMessages.failedToStreamVideo || 'Failed to stream video' }, { status: 500 })
  }
}
