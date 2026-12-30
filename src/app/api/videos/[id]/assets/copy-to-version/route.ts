import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { z } from 'zod'
import { logError } from '@/lib/logging'
import { safeParseBody } from '@/lib/validation'

export const runtime = 'nodejs'




const copyAssetsSchema = z.object({
  assetIds: z.array(z.string().min(1)).min(1, 'No assets selected for copying').max(50, 'Too many assets selected'),
  targetVideoId: z.string().min(1, 'Target video version not specified'),
})

// POST /api/videos/[id]/assets/copy-to-version - Copy assets to another video version
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const videoMessages = messages?.videos || {}

  // 1. AUTHENTICATION
  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  // 3. RATE LIMITING
  const rateLimitResult = await rateLimit(
    request,
    {
      windowMs: 60 * 1000,
      maxRequests: 20,
      message: videoMessages.tooManyAssetCopyRequests || 'Too many asset copy requests. Please slow down.',
    },
    'copy-assets-to-version'
  )
  if (rateLimitResult) return rateLimitResult

  const { id: sourceVideoId } = await params

  try {
    const parsedBody = await safeParseBody(request)
    if (!parsedBody.success) return parsedBody.response
    const parsed = copyAssetsSchema.safeParse(parsedBody.data)
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0].message },
        { status: 400 }
      )
    }
    const { assetIds, targetVideoId } = parsed.data

    // Verify source video exists
    const sourceVideo = await prisma.video.findUnique({
      where: { id: sourceVideoId },
      select: { projectId: true },
    })

    if (!sourceVideo) {
      return NextResponse.json({ error: videoMessages.sourceVideoNotFound || 'Source video not found' }, { status: 404 })
    }

    // Verify target video exists and is in same project
    const targetVideo = await prisma.video.findUnique({
      where: { id: targetVideoId },
      select: { projectId: true },
    })

    if (!targetVideo) {
      return NextResponse.json({ error: videoMessages.targetVideoNotFound || 'Target video not found' }, { status: 404 })
    }

    if (sourceVideo.projectId !== targetVideo.projectId) {
      return NextResponse.json(
        { error: videoMessages.cannotCopyAssetsBetweenProjects || 'Cannot copy assets between different projects' },
        { status: 400 }
      )
    }

    // Get all requested assets
    const assets = await prisma.videoAsset.findMany({
      where: {
        id: { in: assetIds },
        videoId: sourceVideoId,
      },
    })

    if (assets.length === 0) {
      return NextResponse.json({ error: videoMessages.noValidAssetsFound || 'No valid assets found' }, { status: 404 })
    }

    // Copy assets to target video (create new asset records pointing to same storage)
    // This is a symlink-like approach - multiple asset records point to same file
    const uploadCompletedAt = new Date() // File already exists — mark complete immediately
    const { count: copiedCount } = await prisma.videoAsset.createMany({
      data: assets.map((asset) => ({
        videoId: targetVideoId,
        fileName: asset.fileName,
        fileSize: asset.fileSize,
        fileType: asset.fileType,
        storagePath: asset.storagePath, // Same storage path (symlink approach)
        category: asset.category,
        uploadedBy: asset.uploadedBy,
        uploadedByName: asset.uploadedByName,
        uploadCompletedAt,
      })),
    })

    return NextResponse.json({
      success: true,
      message: videoMessages.assetsCopiedSuccessfully || `Successfully copied ${copiedCount} asset(s) to target version`,
      copiedCount,
    })
  } catch (error) {
    logError('Error copying assets to version:', error)
    return NextResponse.json(
      { error: videoMessages.failedToCopyAssetsApi || 'Failed to copy assets' },
      { status: 500 }
    )
  }
}
