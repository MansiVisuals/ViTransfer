import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { lazyDownloadFile, sanitizeFilenameForHeader } from '@/lib/storage'
import { createZipEntryNamer, sanitizeZipEntrySegment } from '@/lib/zip-entries'
import { rateLimitByIp } from '@/lib/rate-limit'
import { getRedis, consumeTokenAtomically } from '@/lib/redis'
import { getClientIpAddress } from '@/lib/utils'
import { isShareSessionRevoked, isShareAccessRevokedSince } from '@/lib/session-invalidation'
import { logSecurityEvent } from '@/lib/video-access'
import { trackPhotoDownload } from '@/lib/photo-access'
import { getDownloadLinkSettings } from '@/lib/settings'
import { ZipArchive } from 'archiver'
import { Readable } from 'stream'
import crypto from 'crypto'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError, logMessage } from '@/lib/logging'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * Stream photo ZIP directly to browser (selection / album / whole project).
 * Single-use fingerprint-bound token, mirrors /api/content/zip/[token].
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  try {
    const locale = await getConfiguredLocale().catch(() => 'en')
    const messages = await loadLocaleMessages(locale).catch(() => null)
    const photoMessages = messages?.photos || {}

    const { token } = await params

    const rateLimitResult = await rateLimitByIp(request, {
      windowMs: 60 * 1000,
      maxRequests: 30,
      message: photoMessages.tooManyDownloadRequests || 'Too many download requests. Please slow down.',
    }, 'photo-zip-download-ip')

    if (rateLimitResult) {
      await logSecurityEvent({
        type: 'RATE_LIMIT_HIT',
        severity: 'WARNING',
        ipAddress: getClientIpAddress(request),
        details: { limit: 'Photo ZIP download', window: '1 minute' },
        wasBlocked: true,
      })
      return rateLimitResult
    }

    const redis = getRedis()
    const tokenKey = `photo_zip:${token}`
    const rawTokenData = await redis.get(tokenKey)

    if (!rawTokenData) {
      logMessage('[DOWNLOAD] Invalid or expired photo zip download token')
      return NextResponse.json({ error: photoMessages.invalidOrExpiredDownloadLink || 'Invalid or expired download link' }, { status: 403 })
    }

    const tokenData = JSON.parse(rawTokenData)
    const { projectId, scope, albumId, photoIds, sessionId, ipAddress, userAgentHash } = tokenData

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
        sessionId,
        ipAddress: requestIp,
        details: { reason: 'photo-zip-token-fingerprint-mismatch' },
        wasBlocked: true,
      })
      return NextResponse.json({ error: photoMessages.accessDenied || 'Access denied' }, { status: 403 })
    }

    // A link outlives its share session unless revocation is checked here.
    if (
      tokenData.isAdmin !== true &&
      (await isShareSessionRevoked(sessionId) ||
        await isShareAccessRevokedSince(projectId, tokenData.createdAt))
    ) {
      return NextResponse.json({ error: photoMessages.accessDenied || 'Access denied' }, { status: 403 })
    }

    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true, title: true, status: true, allowPhotoDownload: true },
    })

    if (!project) {
      return NextResponse.json({ error: photoMessages.accessDenied || 'Access denied' }, { status: 403 })
    }

    // A link outlives the request that minted it, so what allowed it is checked again.
    if (tokenData.isAdmin !== true && (project.status === 'ARCHIVED' || !project.allowPhotoDownload)) {
      return NextResponse.json({ error: photoMessages.accessDenied || 'Access denied' }, { status: 403 })
    }

    // Resolve photos per scope
    const photos = await prisma.photo.findMany({
      where: {
        ...(scope === 'selection' ? { id: { in: photoIds }, albumId } : {}),
        ...(scope === 'album' ? { albumId } : {}),
        album: { projectId },
        uploadCompletedAt: { not: null },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        fileName: true,
        storagePath: true,
        album: { select: { id: true, name: true } },
      },
    })

    if (photos.length === 0) {
      return NextResponse.json({ error: photoMessages.noPhotosFound || 'No photos found' }, { status: 404 })
    }

    // Atomically consume token after all authorization checks pass
    const { maxUses } = await getDownloadLinkSettings()
    const consumed = await consumeTokenAtomically(redis, tokenKey, rawTokenData, maxUses)
    if (!consumed) {
      return NextResponse.json({ error: photoMessages.invalidOrExpiredDownloadLink || 'Invalid or expired download link' }, { status: 403 })
    }

    // Track download fire-and-forget — must not delay the zip stream
    void trackPhotoDownload({
      projectId,
      albumId: scope === 'project' ? undefined : albumId,
      photoIds: photos.map(p => p.id),
      isAdmin: tokenData.isAdmin === true,
    }).catch(() => {})

    // Photos (JPEG/PNG/WebP) are already compressed — store mode streams faster
    const archive = new ZipArchive({
      store: true,
    })

    archive.on('error', (err) => {
      logError('Photo ZIP archive error:', err)
    })

    // Project scope nests entries per album folder; dedupe duplicate names
    const uniqueEntryName = createZipEntryNamer()

    for (const photo of photos) {
      const folder = scope === 'project'
        ? `${sanitizeZipEntrySegment(photo.album.name)}/`
        : ''
      const entryName = uniqueEntryName(`${folder}${sanitizeZipEntrySegment(photo.fileName)}`)
      archive.append(lazyDownloadFile(photo.storagePath), { name: entryName })
    }

    void archive.finalize()

    const readableStream = Readable.toWeb(archive as any) as ReadableStream

    const sanitizedProjectTitle = project.title.replace(/[^a-zA-Z0-9._-]/g, '_')
    const albumName = scope !== 'project' && photos[0]?.album?.name
      ? `_${photos[0].album.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`
      : ''
    const zipFilename = sanitizeFilenameForHeader(
      `${sanitizedProjectTitle}${albumName}_photos.zip`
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
    logError('[DOWNLOAD] Photo ZIP download error:', error)
    return NextResponse.json({ error: 'Download failed' }, { status: 500 })
  }
}
