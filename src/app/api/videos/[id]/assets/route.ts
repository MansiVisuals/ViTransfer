import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { verifyProjectAccess } from '@/lib/project-access'
import { ALLOWED_ASSET_TYPES, sanitizeContentType, validateAssetFile } from '@/lib/file-validation'
import { getRateLimitSettings } from '@/lib/settings'
import { z } from 'zod'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
import { safeParseBody } from '@/lib/validation'

export const runtime = 'nodejs'




const createAssetSchema = (videoMessages: Record<string, string>) => z.object({
  fileName: z.string().min(1).max(255),
  fileSize: z.union([z.number(), z.string()])
    .transform(val => Number(val))
    .refine(val => Number.isFinite(val) && Number.isInteger(val) && val > 0 && val <= Number.MAX_SAFE_INTEGER, {
      message: videoMessages.fileSizeMustBePositiveInteger || 'fileSize must be a positive integer',
    }),
  category: z.string().max(100).nullable().optional(),
  mimeType: z.string().max(255).optional(),
})

// GET /api/videos/[id]/assets - List all assets for a video
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const videoMessages = messages?.videos || {}

  const { id: videoId } = await params

  // Rate limiting
  const rateLimitResult = await rateLimit(
    request,
    {
      windowMs: 60 * 1000,
      maxRequests: 60,
  message: videoMessages.tooManyAssetListRequests || 'Too many requests. Please slow down.',
    },
    'video-assets-list'
  )
  if (rateLimitResult) return rateLimitResult

  try {
    // Verify video exists
    const video = await prisma.video.findUnique({
      where: { id: videoId },
      include: {
        project: true,
      },
    })

    if (!video) {
  return NextResponse.json({ error: videoMessages.videoNotFoundApi || 'Video not found' }, { status: 404 })
    }

    const project = video.project

    // SECURITY: Verify user has access to this project (admin OR valid share session)
    const accessCheck = await verifyProjectAccess(request, project.id, project.authMode, {
        requireVideoAccess: true,
      allowGuest: false,
      requiredPermission: 'download',
    })
    if (!accessCheck.authorized) {
  return NextResponse.json({ error: videoMessages.unauthorizedApi || 'Unauthorized' }, { status: 403 })
    }


    // For non-admins, check if asset downloads are allowed
    if (!accessCheck.isAdmin && !project.allowAssetDownload) {
      return NextResponse.json(
        { error: videoMessages.assetDownloadsNotAllowedProject || 'Asset downloads are not allowed for this project' },
        { status: 403 }
      )
    }

    if (!accessCheck.isAdmin && !video.approved) {
      return NextResponse.json(
        { error: videoMessages.assetsApprovedOnly || 'Assets are only available for approved videos' },
        { status: 403 }
      )
    }

    // Get all assets for this video
    const assets = await prisma.videoAsset.findMany({
      where: { videoId, uploadCompletedAt: { not: null } },
      orderBy: { createdAt: 'desc' },
    })

    // Convert BigInt to string and sanitize for non-admin users
    const serializedAssets = assets.map(asset => {
      const base = {
        id: asset.id,
        videoId: asset.videoId,
        fileName: asset.fileName,
        fileSize: asset.fileSize.toString(),
        fileType: asset.fileType,
        category: asset.category,
        commentId: asset.commentId,
        createdAt: asset.createdAt,
      }

      if (accessCheck.isAdmin) {
        return {
          ...base,
          storagePath: asset.storagePath,
          uploadedBy: asset.uploadedBy,
          uploadedByName: asset.uploadedByName,
          updatedAt: asset.updatedAt,
        }
      }

      return base
    })

    return NextResponse.json({
      assets: serializedAssets,
      currentThumbnailPath: accessCheck.isAdmin ? video.thumbnailPath : undefined,
    })
  } catch (error) {
    logError('Error fetching video assets:', error)
    return NextResponse.json(
      { error: videoMessages.failedToFetchVideoAssets || 'Failed to fetch video assets' },
      { status: 500 }
    )
  }
}

// POST /api/videos/[id]/assets - Create asset record for TUS upload
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const videoMessages = messages?.videos || {}
  const assetSchema = createAssetSchema(videoMessages)

  const { id: videoId } = await params

  // Authentication
  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  // Rate limiting
  const { uploadRateLimit } = await getRateLimitSettings()
  const rateLimitResult = await rateLimit(
    request,
    {
      windowMs: 60 * 1000,
      maxRequests: uploadRateLimit,
  message: videoMessages.tooManyAssetUploadRequests || 'Too many upload requests. Please slow down.',
    },
    'video-assets-create'
  )
  if (rateLimitResult) return rateLimitResult

  try {
    // Verify video exists
    const video = await prisma.video.findUnique({
      where: { id: videoId },
      select: { projectId: true },
    })

    if (!video) {
  return NextResponse.json({ error: videoMessages.videoNotFoundApi || 'Video not found' }, { status: 404 })
    }

    // Parse request body
    const parsedBody = await safeParseBody(request)
    if (!parsedBody.success) return parsedBody.response
    const parsed = assetSchema.safeParse(parsedBody.data)
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 })
    }
    const { fileName, fileSize, category, mimeType } = parsed.data
    const normalizedCategory = category ?? undefined

    // Validate asset file
    const assetValidation = validateAssetFile(
      fileName,
      mimeType || 'application/octet-stream',
      normalizedCategory,
      { acceptListedMimeType: true }
    )

    const sanitizedFileName = assetValidation.sanitizedFilename
    if (!assetValidation.valid || !sanitizedFileName) {
      return NextResponse.json(
        { error: assetValidation.error || 'Invalid asset file' },
        { status: 400 }
      )
    }

    // Create storage path (use sanitized filename from validation)
    const timestamp = Date.now()
    const storagePath = `projects/${video.projectId}/videos/assets/${videoId}/asset-${timestamp}-${sanitizedFileName}`

    // A supplied category is kept only if it is one this server defines
    const suppliedCategory =
      normalizedCategory && Object.prototype.hasOwnProperty.call(ALLOWED_ASSET_TYPES, normalizedCategory)
        ? normalizedCategory
        : undefined
    const finalCategory = suppliedCategory || assetValidation.detectedCategory || 'other'

    // Create database record (TUS will upload the file later)
    const asset = await prisma.videoAsset.create({
      data: {
        videoId,
        fileName: sanitizedFileName,
        fileSize: BigInt(fileSize),
        fileType: sanitizeContentType(mimeType),
        storagePath,
        category: finalCategory,
        uploadedBy: authResult.id,
        uploadedByName: authResult.name || authResult.email,
      },
    })

    // Return assetId for TUS upload
    return NextResponse.json({
      assetId: asset.id,
    })
  } catch (error) {
    logError('Error creating video asset:', error)
    return NextResponse.json(
      { error: videoMessages.failedToCreateVideoAsset || 'Failed to create video asset' },
      { status: 500 }
    )
  }
}
