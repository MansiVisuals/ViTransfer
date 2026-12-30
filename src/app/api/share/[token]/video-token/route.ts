import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { getShareContext } from '@/lib/auth'
import { logError } from '@/lib/logging'
import { rateLimitByIp } from '@/lib/rate-limit'
import { generateVideoAccessToken, getSecuritySettings } from '@/lib/video-access'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const TOKEN_QUALITIES = ['720p', '1080p', '2160p', 'original', 'thumbnail']

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token } = await params
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const shareMessages = messages?.share

  // A share page asks for several tokens per video, so the ceiling is the content limit, not a tight one.
  const securitySettings = await getSecuritySettings().catch(() => null)
  const rateLimitResult = await rateLimitByIp(request, {
    windowMs: 60 * 1000,
    maxRequests: Math.max(securitySettings?.ipRateLimit ?? 0, 1200),
    message: shareMessages?.tooManyRequestsGeneric || 'Too many requests. Please try again later.',
  }, 'share-video-token')
  if (rateLimitResult) return rateLimitResult

  const url = new URL(request.url)
  const videoId = url.searchParams.get('videoId')
  const quality = url.searchParams.get('quality') || '720p'

  if (!videoId) {
    return NextResponse.json({ error: shareMessages?.videoIdRequired || 'videoId is required' }, { status: 400 })
  }

  // The quality becomes part of a Redis key and of the stored token.
  if (!TOKEN_QUALITIES.includes(quality)) {
    return NextResponse.json({ error: shareMessages?.accessDenied || 'Access denied' }, { status: 400 })
  }

  const shareContext = await getShareContext(request)
  if (!shareContext) {
    return NextResponse.json({ error: shareMessages?.unauthorized || 'Unauthorized' }, { status: 401 })
  }

  const project = await prisma.project.findUnique({
    where: { id: shareContext.projectId },
    select: { id: true, slug: true, photoOnlyShare: true, status: true, guestLatestOnly: true },
  })

  if (!project || project.slug !== token || project.status === 'ARCHIVED') {
    return NextResponse.json({ error: shareMessages?.accessDenied || 'Access denied' }, { status: 403 })
  }

  // Photo-only delivery: no stream, thumbnail or download tokens for videos
  if (project.photoOnlyShare) {
    return NextResponse.json({ error: shareMessages?.videoNotFound || 'Video not found' }, { status: 404 })
  }

  const video = await prisma.video.findUnique({
    where: { id: videoId },
    select: {
      id: true,
      projectId: true,
      approved: true,
      status: true,
      name: true,
      version: true,
    },
  })

  // The share page lists finished videos only; an approved one stays reachable while it is reprocessed.
  const isShared = video?.status === 'READY' || (video?.status === 'PROCESSING' && video.approved)
  if (!video || video.projectId !== project.id || !isShared) {
    return NextResponse.json({ error: shareMessages?.videoNotFound || 'Video not found' }, { status: 404 })
  }

  // Same rule as the share listing: a guest limited to the latest version gets no older one.
  if (shareContext.guest && project.guestLatestOnly) {
    const newerVersion = await prisma.video.findFirst({
      where: { projectId: project.id, name: video.name, status: 'READY', version: { gt: video.version } },
      select: { id: true },
    })
    if (video.status !== 'READY' || newerVersion) {
      return NextResponse.json({ error: shareMessages?.videoNotFound || 'Video not found' }, { status: 404 })
    }
  }

  if (quality === 'original' && !video.approved) {
    return NextResponse.json({ error: shareMessages?.originalQualityUnavailable || 'Original quality unavailable' }, { status: 403 })
  }

  const sessionId = shareContext.sessionId || `share:${project.id}:${token}`

  try {
    const tokenValue = await generateVideoAccessToken(
      video.id,
      project.id,
      quality,
      request,
      sessionId,
      'stream',
      !shareContext.guest && shareContext.permissions?.includes('download') === true
    )

    return NextResponse.json({ token: tokenValue })
  } catch (error) {
    logError(`[SHARE] Failed to generate video token (videoId=${videoId}, quality=${quality})`, error)
    return NextResponse.json({ error: shareMessages?.failedToGenerateToken || 'Failed to generate token' }, { status: 500 })
  }
}
