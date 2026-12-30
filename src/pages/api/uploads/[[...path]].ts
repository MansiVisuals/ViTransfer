import { Server } from '@tus/server'
import { FileStore } from '@tus/file-store'
import { prisma } from '@/lib/db'
import { videoQueue, getAssetQueue, getProjectUploadQueue, getPhotoQueue } from '@/lib/queue'
import { ALL_ALLOWED_EXTENSIONS } from '@/lib/asset-validation'
import { ALLOWED_PHOTO_TYPES, FILE_LIMITS, isAllowedUploadExtension, sanitizeContentType } from '@/lib/file-validation'
import { initStorage, moveFile } from '@/lib/storage'
import path from 'path'
import fs from 'fs'
import { Readable } from 'stream'
import type { NextApiRequest, NextApiResponse } from 'next'
import { logError, logMessage } from '@/lib/logging'
import { parseBearerToken, verifyAdminAccessToken, verifyShareToken } from '@/lib/auth'
import { isS3Mode } from '@/lib/storage'
import { handleReverseShareUploadNotification } from '@/lib/upload-notifications'
import { TUS_UPLOAD_DIR, cleanupOrphanedUploads } from '@/lib/upload-cleanup'

const STALE_UPLOAD_SWEEP_INTERVAL_MS = 60 * 60 * 1000
let lastStaleUploadSweep = 0

const UPLOAD_HEARTBEAT_INTERVAL_MS = 60 * 60 * 1000
const UPLOAD_HEARTBEAT_MAX_AGE_MS = 24 * 60 * 60 * 1000
// TUS upload id -> when its database record was created or last refreshed
const uploadHeartbeats = new Map<string, number>()

// Partial uploads live on this process's disk, so they are swept from here.
function sweepStaleUploads() {
  const now = Date.now()
  if (now - lastStaleUploadSweep < STALE_UPLOAD_SWEEP_INTERVAL_MS) return
  lastStaleUploadSweep = now
  for (const [uploadId, refreshedAt] of uploadHeartbeats) {
    if (now - refreshedAt > UPLOAD_HEARTBEAT_MAX_AGE_MS) uploadHeartbeats.delete(uploadId)
  }
  void cleanupOrphanedUploads().catch((error) => {
    logError('[UPLOAD] Stale upload sweep failed:', error)
  })
}

// Cleanup removes a record whose updatedAt is a day old as abandoned, so a
// transfer that is still receiving data keeps refreshing it.
function refreshUploadRecord(uploadId: string) {
  const refreshedAt = uploadHeartbeats.get(uploadId)
  if (refreshedAt !== undefined && Date.now() - refreshedAt < UPLOAD_HEARTBEAT_INTERVAL_MS) return
  void touchUploadRecord(uploadId).catch(() => {
    // Unknown or already finished upload: the request itself reports that
  })
}

async function touchUploadRecord(uploadId: string) {
  const upload = await tusServer.datastore.getUpload(uploadId)
  uploadHeartbeats.set(uploadId, Date.now())

  const { videoId, assetId, projectUploadId, photoId } = upload.metadata ?? {}
  const data = { updatedAt: new Date() }

  if (videoId) {
    await prisma.video.updateMany({ where: { id: videoId, status: 'UPLOADING' }, data })
  } else if (assetId) {
    await prisma.videoAsset.updateMany({ where: { id: assetId, uploadCompletedAt: null }, data })
  } else if (projectUploadId) {
    await prisma.projectUpload.updateMany({ where: { id: projectUploadId, uploadCompletedAt: null }, data })
  } else if (photoId) {
    await prisma.photo.updateMany({ where: { id: photoId, uploadCompletedAt: null }, data })
  }
}

const ABSOLUTE_MAX_UPLOAD_SIZE_BYTES = 1000 * 1024 * 1024 * 1024 // 1000 GB hard safety cap

if (!fs.existsSync(TUS_UPLOAD_DIR)) {
  fs.mkdirSync(TUS_UPLOAD_DIR, { recursive: true })
}

const tusServer: Server = new Server({
  path: '/api/uploads',
  datastore: new FileStore({
    directory: TUS_UPLOAD_DIR,
  }),

  maxSize: ABSOLUTE_MAX_UPLOAD_SIZE_BYTES,
  respectForwardedHeaders: true,
  relativeLocation: true,

  async onIncomingRequest(req, uploadId) {
    if (req.method === 'PATCH') refreshUploadRecord(uploadId)
  },

  async onUploadCreate(req, upload) {
    sweepStaleUploads()

    try {
      const bearer = parseBearerToken(req as any)

      if (!bearer) {
        throw {
          status_code: 401,
          body: 'Authentication required'
        }
      }

      const videoId = upload.metadata?.videoId as string
      const assetId = upload.metadata?.assetId as string
      const projectUploadId = upload.metadata?.projectUploadId as string
      const photoId = upload.metadata?.photoId as string

      // Exactly one target: ownership is verified for a single record, so a second id would be written unchecked.
      if ([videoId, assetId, projectUploadId, photoId].filter(Boolean).length !== 1) {
        throw {
          status_code: 400,
          body: 'Exactly one of videoId, assetId, projectUploadId, or photoId is required'
        }
      }

      // Try admin auth first, then fall back to share token auth
      let isAdmin = false
      const adminPayload = await verifyAdminAccessToken(bearer)
      if (adminPayload && adminPayload.role === 'ADMIN') {
        isAdmin = true
      } else {
        // Try share token auth for client uploads
        const sharePayload = await verifyShareToken(bearer)
        if (!sharePayload) {
          throw {
            status_code: 403,
            body: 'Access denied'
          }
        }

        // Share tokens can only upload assets or project uploads (not videos)
        if (!assetId && !projectUploadId) {
          throw {
            status_code: 403,
            body: 'Share tokens can only upload assets'
          }
        }

        if (!sharePayload.permissions?.includes('comment')) {
          throw {
            status_code: 403,
            body: 'Comment permission required'
          }
        }

        // Guests cannot upload
        if (sharePayload.guest) {
          throw {
            status_code: 403,
            body: 'Guest access cannot upload files'
          }
        }

        if (projectUploadId) {
          // Reverse share upload — verify the ProjectUpload record
          const projectUpload = await prisma.projectUpload.findUnique({
            where: { id: projectUploadId },
            select: { projectId: true, uploadedBySessionId: true, uploadCompletedAt: true },
          })

          if (!projectUpload) {
            throw { status_code: 404, body: 'Upload record not found' }
          }

          if (projectUpload.uploadCompletedAt) {
            throw { status_code: 409, body: 'Upload already completed' }
          }

          if (projectUpload.projectId !== sharePayload.projectId) {
            throw { status_code: 403, body: 'Upload does not belong to your project' }
          }

          if (projectUpload.uploadedBySessionId !== sharePayload.sessionId) {
            throw { status_code: 403, body: 'Upload does not belong to your session' }
          }

          const project = await prisma.project.findUnique({
            where: { id: sharePayload.projectId },
            select: { allowReverseShare: true },
          })

          if (!project?.allowReverseShare) {
            throw { status_code: 403, body: 'File submissions are not enabled for this project' }
          }
        } else {
          // Comment attachment upload — verify VideoAsset record
          const asset = await prisma.videoAsset.findUnique({
            where: { id: assetId },
            select: {
              uploadedBy: true,
              uploadedBySessionId: true,
              uploadCompletedAt: true,
              video: { select: { projectId: true } },
            },
          })

          if (!asset) {
            throw { status_code: 404, body: 'Asset record not found' }
          }

          if (asset.uploadCompletedAt) {
            throw { status_code: 409, body: 'Upload already completed' }
          }

          if (asset.uploadedBy !== 'client') {
            throw { status_code: 403, body: 'Access denied' }
          }

          if (asset.video.projectId !== sharePayload.projectId) {
            throw { status_code: 403, body: 'Asset does not belong to your project' }
          }

          if (asset.uploadedBySessionId !== sharePayload.sessionId) {
            throw { status_code: 403, body: 'Asset does not belong to your session' }
          }

          const project = await prisma.project.findUnique({
            where: { id: sharePayload.projectId },
            select: { allowClientAssetUpload: true, photoOnlyShare: true },
          })

          if (!project?.allowClientAssetUpload || project.photoOnlyShare) {
            throw { status_code: 403, body: 'File attachments are not enabled for this project' }
          }
        }
      }

      const appSettings = await prisma.settings.findUnique({
        where: { id: 'default' },
        select: { maxUploadSizeGB: true },
      })
      const maxUploadSizeGB = appSettings?.maxUploadSizeGB ?? 1
      const maxUploadSizeBytes = maxUploadSizeGB * 1024 * 1024 * 1024
      const requestedSize = Number(upload.size || 0)

      if (!Number.isFinite(requestedSize) || requestedSize <= 0) {
        throw {
          status_code: 400,
          body: 'Invalid upload size metadata'
        }
      }

      if (requestedSize > maxUploadSizeBytes) {
        throw {
          status_code: 413,
          body: `Upload exceeds maximum allowed size of ${maxUploadSizeGB} GB`
        }
      }

      if (requestedSize > ABSOLUTE_MAX_UPLOAD_SIZE_BYTES) {
        throw {
          status_code: 413,
          body: 'Upload exceeds maximum allowed size'
        }
      }

      if (videoId) {
        // In S3 mode, video uploads must go through /api/uploads/s3/presign — not TUS.
        // TUS is only used for local filesystem storage.
        if (isS3Mode()) {
          throw { status_code: 400, body: 'Video uploads must use the S3 multipart upload path in S3 mode' }
        }

        // Only admins can upload videos
        if (!isAdmin) {
          throw {
            status_code: 403,
            body: 'Admin access required for video uploads'
          }
        }

        const video = await prisma.video.findUnique({
          where: { id: videoId }
        })

        if (!video) {
          throw {
            status_code: 404,
            body: 'Video record not found'
          }
        }

        if (video.status !== 'UPLOADING') {
          throw {
            status_code: 400,
            body: 'Video is not in UPLOADING state'
          }
        }
      }

      if (assetId && isAdmin) {
        // Admin asset upload — just verify asset exists (share token path already verified above)
        const asset = await prisma.videoAsset.findUnique({
          where: { id: assetId }
        })

        if (!asset) {
          throw {
            status_code: 404,
            body: 'Asset record not found'
          }
        }
      }

      if (projectUploadId && isAdmin) {
        const projectUpload = await prisma.projectUpload.findUnique({
          where: { id: projectUploadId },
          select: { id: true },
        })

        if (!projectUpload) {
          throw {
            status_code: 404,
            body: 'Upload record not found'
          }
        }
      }

      if (photoId) {
        // Photo uploads are admin-only
        if (!isAdmin) {
          throw {
            status_code: 403,
            body: 'Admin access required for photo uploads'
          }
        }

        const photo = await prisma.photo.findUnique({
          where: { id: photoId },
          select: { id: true },
        })

        if (!photo) {
          throw {
            status_code: 404,
            body: 'Photo record not found'
          }
        }
      }

      uploadHeartbeats.set(upload.id, Date.now())

      return { metadata: upload.metadata }
    } catch (error) {
      logError('[UPLOAD] Error in onUploadCreate:', error)
      throw error
    }
  },

  async onUploadFinish(_req, upload) {
    const tusFilePath = path.join(TUS_UPLOAD_DIR, upload.id)
    const videoId = upload.metadata?.videoId as string
    const assetId = upload.metadata?.assetId as string
    const projectUploadId = upload.metadata?.projectUploadId as string
    const photoId = upload.metadata?.photoId as string

    uploadHeartbeats.delete(upload.id)

    try {
      if (videoId) {
        return await handleVideoUploadFinish(tusFilePath, upload, videoId)
      } else if (assetId) {
        return await handleAssetUploadFinish(tusFilePath, upload, assetId)
      } else if (projectUploadId) {
        return await handleProjectUploadFinish(tusFilePath, upload, projectUploadId)
      } else if (photoId) {
        return await handlePhotoUploadFinish(tusFilePath, upload, photoId)
      } else {
        logMessage('[UPLOAD] No videoId, assetId, projectUploadId, or photoId in upload metadata')
        return {}
      }
    } catch (error) {
      logError('[UPLOAD] Error in onUploadFinish:', error)
      await cleanupTUSFile(tusFilePath)

      if (videoId) {
        await markVideoAsError(videoId, error)
      }

      throw error
    }
  }
})

async function handleVideoUploadFinish(tusFilePath: string, upload: any, videoId: string) {
  const video = await prisma.video.findUnique({
    where: { id: videoId }
  })

  if (!video) {
    logMessage(`[UPLOAD] Video not found: ${videoId}`)
    await cleanupTUSFile(tusFilePath)
    return {}
  }

  const fileSize = await verifyUploadedFile(tusFilePath, upload.size)

  await assertAllowedExtension(tusFilePath, video.originalStoragePath, FILE_LIMITS.ALLOWED_EXTENSIONS)

  await initStorage()

  await moveFile(
    tusFilePath,
    video.originalStoragePath,
    fileSize,
    upload.metadata?.filetype as string || 'video/mp4'
  )

  await prisma.video.update({
    where: { id: videoId },
    data: {
      status: 'PROCESSING',
      processingProgress: 0,
    },
  })

  logMessage(`[UPLOAD] Video ${videoId} upload complete, status updated to PROCESSING`)

  await videoQueue.add('process-video', {
    videoId: video.id,
    originalStoragePath: video.originalStoragePath,
    projectId: video.projectId,
  })

  logMessage(`[UPLOAD] Video ${videoId} queued for worker processing`)

  // moveFile already removed the temp data file; clean the .json sidecar
  await cleanupTUSMetadata(tusFilePath)

  return {}
}

async function handleAssetUploadFinish(tusFilePath: string, upload: any, assetId: string) {
  const asset = await prisma.videoAsset.findUnique({
    where: { id: assetId }
  })

  if (!asset) {
    logMessage(`[UPLOAD] Asset not found: ${assetId}`)
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Asset record not found for upload completion: ${assetId}`)
  }

  const fileSize = await verifyUploadedFile(tusFilePath, upload.size)

  await assertAllowedExtension(tusFilePath, asset.storagePath, ALL_ALLOWED_EXTENSIONS, upload.metadata?.filename)

  await initStorage()

  const actualFileType = sanitizeContentType(upload.metadata?.filetype)
  await moveFile(tusFilePath, asset.storagePath, fileSize, actualFileType)

  await prisma.videoAsset.update({
    where: { id: assetId },
    data: {
      fileType: actualFileType,
      fileSize: BigInt(fileSize),
      uploadCompletedAt: new Date(),
    },
  })

  const assetQueue = getAssetQueue()

  await assetQueue.add('process-asset', {
    assetId: asset.id,
    storagePath: asset.storagePath,
    expectedCategory: asset.category ?? undefined,
  })

  logMessage(`[UPLOAD] Asset uploaded and queued for processing: ${assetId}`)

  await cleanupTUSMetadata(tusFilePath)

  return {}
}

async function handleProjectUploadFinish(tusFilePath: string, upload: any, projectUploadId: string) {
  const projectUpload = await prisma.projectUpload.findUnique({
    where: { id: projectUploadId }
  })

  if (!projectUpload) {
    logMessage(`[UPLOAD] ProjectUpload not found: ${projectUploadId}`)
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Upload record not found: ${projectUploadId}`)
  }

  const fileSize = await verifyUploadedFile(tusFilePath, upload.size)

  await assertAllowedExtension(tusFilePath, projectUpload.storagePath, ALL_ALLOWED_EXTENSIONS)

  await initStorage()

  const actualFileType = sanitizeContentType(upload.metadata?.filetype)
  await moveFile(tusFilePath, projectUpload.storagePath, fileSize, actualFileType)

  await prisma.projectUpload.update({
    where: { id: projectUploadId },
    data: {
      fileType: actualFileType,
      fileSize: BigInt(fileSize),
      uploadCompletedAt: new Date(),
    },
  })

  // Queue project upload for magic byte MIME detection in worker
  const projectUploadQueue = getProjectUploadQueue()
  await projectUploadQueue.add('process-upload', {
    uploadId: projectUpload.id,
    storagePath: projectUpload.storagePath,
    projectId: projectUpload.projectId,
  })

  logMessage(`[UPLOAD] ProjectUpload complete: ${projectUploadId}`)

  // Fire-and-forget notification to admins
  void handleReverseShareUploadNotification({
    projectId: projectUpload.projectId,
    fileName: projectUpload.fileName,
    uploaderName: projectUpload.uploadedByName,
    uploaderEmail: projectUpload.uploadedByEmail,
  })

  await cleanupTUSMetadata(tusFilePath)

  return {}
}

async function handlePhotoUploadFinish(tusFilePath: string, upload: any, photoId: string) {
  const photo = await prisma.photo.findUnique({
    where: { id: photoId }
  })

  if (!photo) {
    logMessage(`[UPLOAD] Photo not found: ${photoId}`)
    await cleanupTUSFile(tusFilePath)
    throw new Error(`Photo record not found for upload completion: ${photoId}`)
  }

  const fileSize = await verifyUploadedFile(tusFilePath, upload.size)

  await assertAllowedExtension(tusFilePath, photo.storagePath, ALLOWED_PHOTO_TYPES.extensions)

  await initStorage()

  const actualFileType = sanitizeContentType(upload.metadata?.filetype)
  await moveFile(tusFilePath, photo.storagePath, fileSize, actualFileType)

  await prisma.photo.update({
    where: { id: photoId },
    data: {
      fileType: actualFileType,
      fileSize: BigInt(fileSize),
      uploadCompletedAt: new Date(),
    },
  })

  const photoQueue = getPhotoQueue()
  await photoQueue.add('process-photo', {
    photoId: photo.id,
    storagePath: photo.storagePath,
  })

  logMessage(`[UPLOAD] Photo uploaded and queued for processing: ${photoId}`)

  await cleanupTUSMetadata(tusFilePath)

  return {}
}

async function verifyUploadedFile(tusFilePath: string, expectedSize?: number): Promise<number> {
  let fileSize: number
  try {
    fileSize = (await fs.promises.stat(tusFilePath)).size
  } catch {
    throw new Error('Uploaded file not found on disk')
  }

  if (expectedSize && fileSize !== expectedSize) {
    await cleanupTUSFile(tusFilePath)
    throw new Error(
      `File size mismatch: expected ${expectedSize} bytes, got ${fileSize} bytes. ` +
      `Upload may have been interrupted.`
    )
  }

  return fileSize
}

// The filename in the upload metadata is client input and names nothing on disk,
// so the check is on the stored name. Only assets pass `declaredName`.
async function assertAllowedExtension(
  tusFilePath: string,
  storagePath: string,
  allowedExtensions: string[],
  declaredName?: unknown
) {
  if (!isAllowedUploadExtension(storagePath, allowedExtensions, declaredName)) {
    await cleanupTUSFile(tusFilePath)
    throw new Error(
      `Invalid file extension: ${path.extname(storagePath).toLowerCase()}. Allowed: ${allowedExtensions.join(', ')}`
    )
  }
}

async function cleanupTUSFile(tusFilePath: string) {
  // Used on error paths where the temp file may still exist.
  try {
    await fs.promises.rm(tusFilePath, { force: true })
    await fs.promises.rm(`${tusFilePath}.json`, { force: true })
  } catch (cleanupErr) {
    logError('[UPLOAD] Failed to cleanup TUS files:', cleanupErr)
  }
}

async function cleanupTUSMetadata(tusFilePath: string) {
  // Used on success paths after moveFile() has already moved/uploaded the
  // data file. Only the .json sidecar (TUS bookkeeping) remains.
  try {
    await fs.promises.rm(`${tusFilePath}.json`, { force: true })
  } catch (cleanupErr) {
    logError('[UPLOAD] Failed to cleanup TUS metadata:', cleanupErr)
  }
}

async function markVideoAsError(videoId: string, error: any) {
  try {
    await prisma.video.update({
      where: { id: videoId },
      data: {
        status: 'ERROR',
        processingError: error instanceof Error ? error.message : 'Unknown upload error'
      }
    })
  } catch (dbError) {
    logError('[UPLOAD] Failed to mark video as ERROR:', dbError)
  }
}

export const config = {
  api: {
    bodyParser: false,
    responseLimit: false,
  },
  maxDuration: 3600,
}

function toWebRequest(req: NextApiRequest): Request {
  const protocol = req.headers['x-forwarded-proto'] || 'http'
  const host = req.headers['x-forwarded-host'] || req.headers.host
  const url = `${protocol}://${host}${req.url}`

  const headers = new Headers()
  Object.entries(req.headers).forEach(([key, value]) => {
    if (value) {
      headers.set(key, Array.isArray(value) ? value[0] : value)
    }
  })

  let body: ReadableStream | undefined
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // @ts-ignore
    body = Readable.toWeb(req)
  }

  return new Request(url, {
    method: req.method || 'GET',
    headers,
    body,
    // @ts-ignore
    duplex: 'half',
  })
}

async function fromWebResponse(webRes: Response, res: NextApiResponse): Promise<void> {
  res.status(webRes.status)

  webRes.headers.forEach((value, key) => {
    res.setHeader(key, value)
  })

  if (webRes.body) {
    const reader = webRes.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(value)
      }
    } finally {
      reader.releaseLock()
    }
  }

  res.end()
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  try {
    const webRequest = toWebRequest(req)
    const webResponse = await tusServer.handleWeb(webRequest)
    await fromWebResponse(webResponse, res)
  } catch (error) {
    logError('[UPLOAD] Pages Router Error:', error)
    res.status(500).json({
      error: 'Internal server error',
    })
  }
}
