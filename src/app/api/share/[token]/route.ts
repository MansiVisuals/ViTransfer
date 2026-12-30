import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { isSmtpConfigured, getRateLimitSettings, getShareTokenTtlSeconds } from '@/lib/settings'
import { getCurrentUserFromRequest, getShareContext, signShareToken, parseBearerToken } from '@/lib/auth'
import { getPrimaryRecipient, getProjectRecipients } from '@/lib/recipients'
import { verifyProjectAccess, fetchProjectWithVideos, getShareContents } from '@/lib/project-access'
import { rateLimitByIp } from '@/lib/rate-limit'
import { trackSharePageAccess, readAnalyticsConsent } from '@/lib/share-access-tracking'
import { getRedis } from '@/lib/redis'
import { getClientIpAddress } from '@/lib/utils'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
export const runtime = 'nodejs'




export const dynamic = 'force-dynamic'

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  try {
    const { token } = await params
    const locale = await getConfiguredLocale().catch(() => 'en')
    const messages = await loadLocaleMessages(locale).catch(() => null)
    const shareMessages = messages?.share
    const { shareSessionRateLimit } = await getRateLimitSettings()
    const shareTtlSeconds = await getShareTokenTtlSeconds()

    const rateLimitResult = await rateLimitByIp(request, {
      windowMs: 15 * 60 * 1000,
      maxRequests: shareSessionRateLimit || 300,
      message: shareMessages?.tooManyRequestsGeneric || 'Too many requests. Please try again later.'
    }, `share-access:${token}`)
    if (rateLimitResult) return rateLimitResult

    // Not keyed on the slug, so trying many slugs draws on one budget.
    const anySlugRateLimitResult = await rateLimitByIp(request, {
      windowMs: 15 * 60 * 1000,
      maxRequests: (shareSessionRateLimit || 300) * 5,
      message: shareMessages?.tooManyRequestsGeneric || 'Too many requests. Please try again later.'
    }, 'share-access-ip')
    if (anySlugRateLimitResult) return anySlugRateLimitResult

    const projectMeta = await prisma.project.findUnique({
      where: { slug: token },
      select: {
        id: true,
        status: true,
        guestMode: true,
        guestLatestOnly: true,
        guestShowPhotos: true,
        photoOnlyShare: true,
        authMode: true,
      },
    })

    // SECURITY: A slug that does not exist, or whose project is archived, gets the
    // same response as a password-protected project.
    if (
      !projectMeta ||
      (projectMeta.status === 'ARCHIVED' && (await getCurrentUserFromRequest(request))?.role !== 'ADMIN')
    ) {
      return NextResponse.json({
        error: shareMessages?.authenticationRequired || 'Authentication required',
        requiresPassword: true,
        authMode: 'PASSWORD',
        guestMode: false,
      }, { status: 401 })
    }

    const shareContext = await getShareContext(request)
    const isGuest = !!shareContext?.guest

    // SECURITY: If user sent a bearer token but it failed verification (revoked, expired, invalid),
    // handle based on current authMode:
    // - NONE auth: Ignore invalid token, proceed as if no token sent
    // - PASSWORD/OTP/BOTH: Return 401 to force re-authentication
    const bearerToken = parseBearerToken(request)
    if (bearerToken && !shareContext && projectMeta.authMode !== 'NONE') {
      const currentUser = await getCurrentUserFromRequest(request)
      const isAdmin = currentUser?.role === 'ADMIN'

      if (!isAdmin) {
        // Token was sent but invalid/revoked - force re-authentication
        return NextResponse.json({
          error: shareMessages?.sessionExpiredOrInvalid || 'Session expired or invalid. Please authenticate again.',
          requiresPassword: true,
          authMode: projectMeta.authMode || 'PASSWORD',
          guestMode: projectMeta.guestMode || false
        }, { status: 401 })
      }
    }

    const accessCheck = await verifyProjectAccess(request, projectMeta.id, projectMeta.authMode, { shareContext })

    if (!accessCheck.authorized) {
      return NextResponse.json({
        error: shareMessages?.authenticationRequired || 'Authentication required',
        requiresPassword: true,
        authMode: projectMeta.authMode || 'PASSWORD',
        guestMode: projectMeta.guestMode || false
      }, { status: 401 })
    }

    const { isAdmin } = accessCheck

    // Track share page access for projects with no authentication (authMode = NONE)
    // Only track as NONE if guest mode is disabled; otherwise let guest endpoint track as GUEST
    if (projectMeta.authMode === 'NONE' && !projectMeta.guestMode && !isAdmin) {
      // Use Redis for 30-minute deduplication
      const redis = getRedis()
      const ipAddress = getClientIpAddress(request)
      const dedupeKey = `share_access:${projectMeta.id}:${ipAddress}`
      const alreadyTracked = await redis.get(dedupeKey)

      if (!alreadyTracked) {
        // CRITICAL: Use deterministic sessionId for NONE authMode
        // This must match the sessionId used in JWT token for session invalidation to work
        const sessionId = `none:${projectMeta.id}:${ipAddress}`

        await trackSharePageAccess({
          projectId: projectMeta.id,
          accessMethod: 'NONE',
          sessionId,
          request,
          analyticsConsent: readAnalyticsConsent(request),
        })

        await redis.set(dedupeKey, '1', 'EX', 30 * 60)
      }
    }

    const hasShareSession = !!shareContext
    // If guestMode is enabled, require guest token (restricted access)
    // This applies to ALL authModes - guest restrictions are independent of auth requirements
    if (projectMeta.guestMode && !isAdmin && !hasShareSession && !isGuest) {
      return NextResponse.json({
        error: shareMessages?.guestEntryRequired || 'Guest entry required',
        requiresPassword: false,
        authMode: projectMeta.authMode,
        guestMode: true
      }, { status: 401 })
    }

    const project = await fetchProjectWithVideos(
      token,
      isGuest,
      projectMeta.guestLatestOnly || false,
      projectMeta.id
    )

    if (!project) {
      return NextResponse.json({ error: shareMessages?.accessDenied || 'Access denied' }, { status: 403 })
    }

    // Photo-only delivery: the share link never carries videos, whoever opens it
    const sharedVideos = projectMeta.photoOnlyShare ? [] : project.videos

    const videosSanitizedBase = sharedVideos.map((video: any) => ({
      id: video.id,
      name: video.name,
      version: video.version,
      versionLabel: video.versionLabel,
      originalFileName: video.originalFileName,
      originalFileSize: video.originalFileSize.toString(),
      duration: video.duration,
      width: video.width,
      height: video.height,
      fps: video.fps,
      codec: video.codec,
      status: video.status,
      approved: video.approved,
      approvedAt: video.approvedAt,
      hasThumbnail: !!video.thumbnailPath,
      createdAt: video.createdAt,
      hasAssets: (video._count?.assets ?? 0) > 0,
      // Explicitly omit: projectId, originalStoragePath, thumbnailPath, preview720Path,
      // preview1080Path, cleanPreview720Path, cleanPreview1080Path, processingError,
      // processingProgress, uploadProgress
      streamUrl720p: '',
      streamUrl1080p: '',
      downloadUrl: null,
      thumbnailUrl: null,
    }))

    const videosByName = videosSanitizedBase.reduce((acc: any, video: any) => {
      const name = video.name
      if (!acc[name]) {
        acc[name] = []
      }
      acc[name].push(video)
      return acc
    }, {})

    Object.keys(videosByName).forEach(name => {
      videosByName[name].sort((a: any, b: any) => b.version - a.version)
    })

    const sortedVideosByName: Record<string, any[]> = {}
    const sortedKeys = Object.keys(videosByName).sort((nameA, nameB) => {
      const hasApprovedA = videosByName[nameA].some((v: any) => v.approved)
      const hasApprovedB = videosByName[nameB].some((v: any) => v.approved)

      if (hasApprovedA !== hasApprovedB) {
        return hasApprovedA ? 1 : -1
      }
      return 0
    })

    sortedKeys.forEach(key => {
      sortedVideosByName[key] = videosByName[key]
    })

    const [smtpConfigured, globalSettings, primaryRecipient, shareContents] = await Promise.all([
      isSmtpConfigured(),
      prisma.settings.findUnique({
        where: { id: 'default' },
        select: {
          companyName: true,
          defaultPreviewResolution: true,
          maxCommentAttachments: true,
          maxReverseShareFiles: true,
          privacyDisclosureEnabled: true,
          privacyDisclosureText: true,
        },
      }),
      getPrimaryRecipient(project.id),
      getShareContents(project.id, projectMeta.photoOnlyShare, !isGuest || project.guestShowPhotos),
    ])

    // Recipient the share token was issued to (OTP or portal login)
    const authenticatedRecipientId = shareContext?.recipientId || null

    let allRecipients: Array<{id: string, name: string | null, email: string | null}> = []
    // Names for the comment author list. A viewer gets no email but their own.
    if (!isGuest) {
      const recipients = await getProjectRecipients(project.id)
      allRecipients = recipients
        .filter(r => r.id)
        .map(r => ({
          id: r.id!,
          name: r.name,
          email: isAdmin || r.id === authenticatedRecipientId ? r.email : null
        }))
    }

    const sanitizedVideos = isGuest ? videosSanitizedBase.map(video => ({
      id: video.id,
      name: video.name,
      version: video.version,
      versionLabel: video.versionLabel,
      duration: video.duration,
      width: video.width,
      height: video.height,
      fps: video.fps,
      status: video.status,
      streamUrl720p: video.streamUrl720p,
      streamUrl1080p: video.streamUrl1080p,
      downloadUrl: video.downloadUrl,
      thumbnailUrl: video.thumbnailUrl,
      hasThumbnail: video.hasThumbnail,
    })) : videosSanitizedBase

    const sanitizedVideosByName = isGuest ? Object.keys(sortedVideosByName).reduce((acc: any, name: string) => {
      acc[name] = sortedVideosByName[name].map(video => ({
        id: video.id,
        name: video.name,
        version: video.version,
        versionLabel: video.versionLabel,
        duration: video.duration,
        width: video.width,
        height: video.height,
        fps: video.fps,
        status: video.status,
        streamUrl720p: video.streamUrl720p,
        streamUrl1080p: video.streamUrl1080p,
        downloadUrl: video.downloadUrl,
        thumbnailUrl: video.thumbnailUrl,
        hasThumbnail: video.hasThumbnail,
      }))
      return acc
    }, {}) : sortedVideosByName

    const projectData = {
      // Guests need the project id only when photo albums are visible to them
      // (the albums API is keyed by project id); otherwise keep it omitted.
      ...(isGuest && !shareContents.hasPhotos ? {} : { id: project.id }),

      title: project.title,
      description: project.description,

      ...(isGuest ? {} : { status: project.status }),

      guestMode: project.guestMode || false,
      isGuest: isGuest,

      ...(isGuest ? {} : {
        clientName: project.companyName || primaryRecipient?.name || 'Client',
        companyName: project.companyName || null,
        recipients: allRecipients,
        authenticatedRecipientId,
      }),

      // Not sensitive; used by share UI to format comment timestamp badges
      timestampDisplay: project.timestampDisplay,

      ...(isGuest ? {} : {
        enableRevisions: project.enableRevisions,
        maxRevisions: project.maxRevisions,
        restrictCommentsToLatestVersion: project.restrictCommentsToLatestVersion,
        hideFeedback: project.hideFeedback,
        previewResolution: project.previewResolution,
        watermarkEnabled: project.watermarkEnabled,
        usePreviewForApprovedPlayback: project.usePreviewForApprovedPlayback,
      }),

      allowAssetDownload: project.allowAssetDownload,
      allowPhotoDownload: project.allowPhotoDownload,
      hasPhotos: shareContents.hasPhotos,
      hasVideos: shareContents.hasVideos,
      // Video feedback has nothing to attach to on a photo-only link
      feedbackEnabled: !project.hideFeedback && !projectMeta.photoOnlyShare,
      allowClientAssetUpload: project.allowClientAssetUpload,
      allowReverseShare: project.allowReverseShare,
      clientCanApprove: project.clientCanApprove,
      showClientTutorial: project.showClientTutorial ?? true,

      videos: sanitizedVideos,
      videosByName: sanitizedVideosByName,

      ...(isGuest ? {} : { smtpConfigured }),

      settings: {
        companyName: globalSettings?.companyName || 'Studio',
        defaultPreviewResolution: globalSettings?.defaultPreviewResolution || '720p',
        maxCommentAttachments: globalSettings?.maxCommentAttachments ?? 10,
        maxReverseShareFiles: globalSettings?.maxReverseShareFiles ?? 10,
        privacyDisclosureEnabled: globalSettings?.privacyDisclosureEnabled ?? false,
        privacyDisclosureText: globalSettings?.privacyDisclosureText || null,
      },
    }

    const responseBody: any = projectData

    // If no share token present, issue a short-lived token for this project
    if (!shareContext && !isAdmin) {
      // CRITICAL: For NONE authMode, use deterministic sessionId based on IP
      // This must match the sessionId used in SharePageAccess tracking
      let sessionId = accessCheck.shareTokenSessionId || `share:${project.id}:${token}`

      if (projectMeta.authMode === 'NONE') {
        sessionId = `none:${projectMeta.id}:${getClientIpAddress(request)}`
      }

      const shareToken = signShareToken({
        shareId: token,
        projectId: project.id,
        permissions: ['view', 'comment', 'download'],
        guest: false,
        sessionId,
        authMode: projectMeta.authMode,
        ttlSeconds: shareTtlSeconds,
      })
      responseBody.shareToken = shareToken
    }

    return NextResponse.json(responseBody)
  } catch (error) {
    logError('Error loading share project:', error)
    return NextResponse.json({
      error: (await loadLocaleMessages(await getConfiguredLocale().catch(() => 'en')).catch(() => null))?.share?.unableToProcessRequest || 'Unable to process request'
    }, { status: 500 })
  }
}
