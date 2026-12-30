import { NextRequest, NextResponse } from 'next/server'
import { safeParseBody } from '@/lib/validation'
import { isS3Mode } from '@/lib/storage'
import { s3AbortMultipartUpload } from '@/lib/s3-storage'
import { verifyS3UploadAccess } from '@/lib/s3-upload-auth'
import { logError, logMessage } from '@/lib/logging'
import { rateLimit } from '@/lib/rate-limit'
import { getRateLimitSettings } from '@/lib/settings'

export const runtime = 'nodejs'

export async function POST(request: NextRequest) {
  if (!isS3Mode()) {
    return NextResponse.json({ error: 'S3 storage is not enabled' }, { status: 400 })
  }

  try {
    const parsedBody = await safeParseBody(request)
    if (!parsedBody.success) return parsedBody.response
    const body = parsedBody.data ?? {}
    const { uploadId, videoId, assetId, projectUploadId, photoId } = body as {
      uploadId: string
      videoId?: string
      assetId?: string
      projectUploadId?: string
      photoId?: string
    }

    if (!videoId && !assetId && !projectUploadId && !photoId) {
      return NextResponse.json(
        { error: 'Missing required field: videoId, assetId, projectUploadId, or photoId' },
        { status: 400 }
      )
    }

    // Authenticate and verify ownership (no feature-flag checks for abort)
    const authResult = await verifyS3UploadAccess(request, { videoId, assetId, projectUploadId, photoId })
    if (authResult.errorResponse) return authResult.errorResponse

    // Rate limit: configurable abort requests per minute per client
    const { uploadRateLimit } = await getRateLimitSettings()
    const rateLimitResult = await rateLimit(request, {
      windowMs: 60 * 1000,
      maxRequests: uploadRateLimit,
      message: 'Too many requests. Please slow down.',
    }, 's3-abort')
    if (rateLimitResult) return rateLimitResult

    if (!uploadId || typeof uploadId !== 'string' || uploadId.length > 1024) {
      return NextResponse.json({ error: 'Missing or invalid field: uploadId' }, { status: 400 })
    }

    await s3AbortMultipartUpload(authResult.s3Key, uploadId)
    logMessage(`[S3 ABORT] Aborted multipart upload ${uploadId} for key: ${authResult.s3Key}`)

    return NextResponse.json({ ok: true })
  } catch (error) {
    logError('[S3 ABORT] Error:', error)
    return NextResponse.json({ error: 'Failed to abort upload' }, { status: 500 })
  }
}
