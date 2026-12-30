import { Job, UnrecoverableError } from 'bullmq'
import sharp from 'sharp'
import { prisma } from '../lib/db'
import { stageFileForRead, uploadFile } from '../lib/storage'
import { generateThumbnail, generateWaveformImage } from '../lib/ffmpeg'
import { ProcessTimeoutError } from '../lib/process-watchdog'
import fs from 'fs'
import path from 'path'
import { TEMP_DIR, trackJob, untrackJob } from './cleanup'
import { logError, logMessage } from '../lib/logging'
import type { ProjectUploadProcessingJob } from '../lib/queue'

const DEBUG = process.env.DEBUG_WORKER === 'true'

const THUMBNAIL_SIZE = 512
const THUMBNAIL_QUALITY = 75

/**
 * Generate a webp preview thumbnail for image/video uploads.
 * Best-effort: failures leave thumbnailPath null (UI falls back to a type icon).
 */
async function generateUploadThumbnail(
  uploadId: string,
  projectId: string,
  filePath: string,
  mimeType: string
): Promise<string | null> {
  let frameFilePath: string | undefined

  try {
    let thumbnailBuffer: Buffer

    if (mimeType.startsWith('image/')) {
      thumbnailBuffer = await sharp(filePath)
        .rotate()
        .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: THUMBNAIL_QUALITY })
        .toBuffer()
    } else if (mimeType.startsWith('video/')) {
      frameFilePath = path.join(TEMP_DIR, `${uploadId}-frame.jpg`)
      // Clips under a second have no frame at 1s. A file FFmpeg hung on is not tried again.
      await generateThumbnail(filePath, frameFilePath, 1)
        .catch((error) => {
          if (error instanceof ProcessTimeoutError) throw error
          return generateThumbnail(filePath, frameFilePath!, 0)
        })
      thumbnailBuffer = await sharp(frameFilePath)
        .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: THUMBNAIL_QUALITY })
        .toBuffer()
    } else if (mimeType.startsWith('audio/')) {
      frameFilePath = path.join(TEMP_DIR, `${uploadId}-wave.png`)
      await generateWaveformImage(filePath, frameFilePath)
      thumbnailBuffer = await sharp(frameFilePath)
        .flatten({ background: '#18181b' })
        .webp({ quality: THUMBNAIL_QUALITY })
        .toBuffer()
    } else {
      // Documents, subtitles, archives, project files have no visual content
      // to render — the UI shows a file-type icon instead
      return null
    }

    const thumbnailPath = `projects/${projectId}/uploads/thumbs/${uploadId}.webp`
    await uploadFile(thumbnailPath, thumbnailBuffer, thumbnailBuffer.length, 'image/webp')
    return thumbnailPath
  } catch (error) {
    logError(`[WORKER] Thumbnail generation failed for project upload ${uploadId} (non-fatal)`, error)
    return null
  } finally {
    if (frameFilePath && fs.existsSync(frameFilePath)) {
      try { fs.unlinkSync(frameFilePath) } catch {}
    }
  }
}

/**
 * Process uploaded project file - detect MIME type from file bytes
 * Called after project upload is created
 */
export async function processProjectUpload(job: Job<ProjectUploadProcessingJob>) {
  const { uploadId, storagePath, projectId } = job.data

  logMessage(`[WORKER] Processing project upload ${uploadId}`)

  if (DEBUG) {
    logMessage(`[WORKER DEBUG] Project upload job data: ${JSON.stringify(job.data, null, 2)}`)
  }

  let tempFilePath: string | undefined

  trackJob(uploadId)
  try {
    if (DEBUG) {
      logMessage(`[WORKER DEBUG] Reading project upload from: ${storagePath}`)
    }

    const input = await stageFileForRead(storagePath, path.join(TEMP_DIR, `${uploadId}-upload`))
    // Local storage is read in place; only a staged copy may be deleted afterwards.
    if (input.temporary) tempFilePath = input.path
    const filePath = input.path

    // Verify file exists and has content
    const stats = fs.statSync(filePath)
    if (stats.size === 0) {
      throw new UnrecoverableError('Uploaded file is empty')
    }

    logMessage(`[WORKER] Project upload ${uploadId} size: ${(stats.size / 1024 / 1024).toFixed(2)} MB`)

    // Detect MIME type from file bytes
    if (DEBUG) {
      logMessage('[WORKER DEBUG] Detecting MIME type from file bytes...')
    }

    const { fileTypeFromFile } = await import('file-type')
    const fileType = await fileTypeFromFile(filePath)

    let detectedMimeType = 'application/octet-stream'

    if (fileType) {
      detectedMimeType = fileType.mime
      logMessage(`[WORKER] Project upload ${uploadId} MIME type detected: ${detectedMimeType}`)
    } else {
      // Some files (like .txt, .prproj) don't have detectable magic bytes
      logMessage(`[WORKER] Project upload ${uploadId}: Could not detect MIME type from magic bytes, using fallback`)
    }

    // Generate preview thumbnail for image/video uploads (best-effort)
    const thumbnailPath = await generateUploadThumbnail(uploadId, projectId, filePath, detectedMimeType)

    // Update project upload with detected MIME type + thumbnail
    await prisma.projectUpload.update({
      where: { id: uploadId },
      data: {
        fileType: detectedMimeType,
        ...(thumbnailPath ? { thumbnailPath } : {}),
      }
    })

    logMessage(`[WORKER] Project upload ${uploadId} processed successfully (fileType: ${detectedMimeType}${thumbnailPath ? ', thumbnail generated' : ''})`)

  } catch (error) {
    logError(`[WORKER ERROR] Project upload processing failed for ${uploadId}`, error)
    
    // Update upload record to mark error
    try {
      await prisma.projectUpload.update({
        where: { id: uploadId },
        data: {
          fileType: 'ERROR'
        }
      })
    } catch (updateError) {
      logError(`[WORKER ERROR] Failed to update project upload error status`, updateError)
    }

    throw error
  } finally {
    untrackJob(uploadId)
    // Cleanup temp file
    if (tempFilePath && fs.existsSync(tempFilePath)) {
      try {
        fs.unlinkSync(tempFilePath)
        if (DEBUG) {
          logMessage(`[WORKER DEBUG] Cleaned up temp file: ${tempFilePath}`)
        }
      } catch (cleanupErr) {
        logError('[WORKER ERROR] Failed to cleanup temp file:', cleanupErr)
      }
    }
  }
}
