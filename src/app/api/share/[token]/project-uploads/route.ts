import { NextRequest, NextResponse } from 'next/server'
import { safeParseBody } from '@/lib/validation'
import { prisma } from '@/lib/db'
import { rateLimitByIp } from '@/lib/rate-limit'
import { verifyProjectAccess } from '@/lib/project-access'
import { getVerifiedRecipient } from '@/lib/recipients'
import { validateAssetFile, sanitizeFilename, isSuspiciousFilename } from '@/lib/file-validation'
import { deleteFile } from '@/lib/storage'
import { maxUnfinishedClientUploads } from '@/lib/client-upload-limits'
import { getRateLimitSettings } from '@/lib/settings'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'

export const runtime = 'nodejs'

// POST /api/share/[token]/project-uploads — client creates a project upload record
// The actual file upload goes through TUS at /api/uploads with projectUploadId metadata
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const shareMessages = messages?.share || {}

  const { uploadRateLimit } = await getRateLimitSettings()
  const rateLimitResult = await rateLimitByIp(request, {
    windowMs: 60 * 1000,
    maxRequests: uploadRateLimit,
    message: shareMessages.tooManyRequestsGeneric || 'Too many requests. Please try again later.',
  }, 'project-upload-create')
  if (rateLimitResult) return rateLimitResult

  try {
    const { token: shareToken } = await params

    const project = await prisma.project.findUnique({
      where: { slug: shareToken },
      select: {
        id: true,
        authMode: true,
        allowReverseShare: true,
      },
    })

    if (!project) {
      return NextResponse.json({ error: shareMessages.projectNotFound || 'Project not found' }, { status: 404 })
    }

    if (!project.allowReverseShare) {
      return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 403 })
    }

    const accessCheck = await verifyProjectAccess(request, project.id, project.authMode, {
      requiredPermission: 'comment',
      allowGuest: false,
    })

    if (!accessCheck.authorized) {
      return accessCheck.errorResponse || NextResponse.json({ error: shareMessages.unauthorized || 'Unauthorized' }, { status: 403 })
    }

    const sessionId = accessCheck.shareTokenSessionId
    if (!sessionId) {
      return NextResponse.json({ error: shareMessages.unauthorized || 'Unauthorized' }, { status: 403 })
    }

    const parsedBody = await safeParseBody(request)
    if (!parsedBody.success) return parsedBody.response
    const body = parsedBody.data ?? {}
    const { fileName, fileSize, authorName } = body

    if (!fileName || typeof fileName !== 'string') {
      return NextResponse.json({ error: 'fileName is required' }, { status: 400 })
    }

    if (typeof fileSize !== 'number' || !Number.isSafeInteger(fileSize) || fileSize <= 0) {
      return NextResponse.json({ error: 'Valid fileSize is required' }, { status: 400 })
    }

    // Validate the optional submitter name at the system boundary
    if (authorName !== undefined && authorName !== null && (typeof authorName !== 'string' || authorName.length > 100)) {
      return NextResponse.json({ error: 'Invalid author name' }, { status: 400 })
    }

    const settings = await prisma.settings.findUnique({
      where: { id: 'default' },
      select: { maxUploadSizeGB: true, maxReverseShareFiles: true },
    })
    const maxBytes = (settings?.maxUploadSizeGB || 1) * 1024 * 1024 * 1024
    if (fileSize > maxBytes) {
      return NextResponse.json(
        { error: `File exceeds maximum upload size of ${settings?.maxUploadSizeGB || 1} GB` },
        { status: 400 }
      )
    }

    if (isSuspiciousFilename(fileName)) {
      return NextResponse.json({ error: 'File type not allowed' }, { status: 400 })
    }

    const sanitizedFileName = sanitizeFilename(fileName)
    const assetValidation = validateAssetFile(sanitizedFileName, 'application/octet-stream', undefined)

    if (!assetValidation.valid) {
      return NextResponse.json({ error: assetValidation.error || 'Invalid file type' }, { status: 400 })
    }

    // A session that keeps creating records without finishing the uploads stops here
    if (!accessCheck.isAdmin) {
      const unfinishedUploads = await prisma.projectUpload.count({
        where: { projectId: project.id, uploadedBySessionId: sessionId, uploadCompletedAt: null },
      })
      if (unfinishedUploads >= maxUnfinishedClientUploads(settings?.maxReverseShareFiles)) {
        return NextResponse.json(
          { error: shareMessages.tooManyUploadsInProgress || 'Too many uploads are still in progress. Wait for them to finish, or try again later.' },
          { status: 429 }
        )
      }
    }

    const finalFileName = assetValidation.sanitizedFilename || sanitizedFileName
    const storagePath = `projects/${project.id}/uploads/${Date.now()}-${finalFileName}`
    const category = assetValidation.detectedCategory || 'other'

    // The uploader is the recipient the share token was issued to. Without one,
    // only a self-declared name is kept; an email is never taken from the request.
    const tokenRecipient = await getVerifiedRecipient(project.id, accessCheck.shareRecipientId)
    const resolvedName: string | null = tokenRecipient?.name || authorName || null
    const resolvedEmail: string | null = tokenRecipient?.email || null

    const upload = await prisma.projectUpload.create({
      data: {
        projectId: project.id,
        fileName: finalFileName,
        fileSize: BigInt(fileSize),
        fileType: 'application/octet-stream',
        storagePath,
        category,
        uploadedBySessionId: sessionId,
        uploadedByName: resolvedName,
        uploadedByEmail: resolvedEmail,
      },
    })

    return NextResponse.json({
      uploadId: upload.id,
      fileName: finalFileName,
      category,
    })
  } catch (error) {
    logError('Error creating project upload record:', error)
    return NextResponse.json({ error: 'Failed to create upload record' }, { status: 500 })
  }
}

// DELETE /api/share/[token]/project-uploads?uploadId=xxx — client deletes a pending upload
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const shareMessages = messages?.share || {}

  const rateLimitResult = await rateLimitByIp(request, {
    windowMs: 60 * 1000,
    maxRequests: 30,
    message: shareMessages.tooManyRequestsGeneric || 'Too many requests. Please try again later.',
  }, 'project-upload-delete-client')
  if (rateLimitResult) return rateLimitResult

  try {
    const { token: shareToken } = await params
    const { searchParams } = new URL(request.url)
    const uploadId = searchParams.get('uploadId') ?? ''

    const project = await prisma.project.findUnique({
      where: { slug: shareToken },
      select: { id: true, authMode: true, allowReverseShare: true },
    })

    if (!project || !project.allowReverseShare) {
      return NextResponse.json({ error: shareMessages.accessDenied || 'Access denied' }, { status: 403 })
    }

    const accessCheck = await verifyProjectAccess(request, project.id, project.authMode, {
      requiredPermission: 'comment',
      allowGuest: false,
    })

    if (!accessCheck.authorized) {
      return NextResponse.json({ error: shareMessages.unauthorized || 'Unauthorized' }, { status: 403 })
    }

    const sessionId = accessCheck.shareTokenSessionId
    if (!sessionId) {
      return NextResponse.json({ error: shareMessages.unauthorized || 'Unauthorized' }, { status: 403 })
    }

    const upload = await prisma.projectUpload.findFirst({
      where: { id: uploadId, projectId: project.id, uploadedBySessionId: sessionId, uploadCompletedAt: null },
      select: { id: true, storagePath: true },
    })

    if (!upload) {
      return NextResponse.json({ error: 'Upload not found' }, { status: 404 })
    }

    await deleteFile(upload.storagePath)
    await prisma.projectUpload.delete({ where: { id: upload.id } })

    return NextResponse.json({ success: true })
  } catch (error) {
    logError('Error deleting project upload:', error)
    return NextResponse.json({ error: 'Failed to delete upload' }, { status: 500 })
  }
}
