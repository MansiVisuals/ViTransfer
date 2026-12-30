import fs from 'fs'
import path from 'path'
import { prisma } from './db'
import { logError, logMessage } from './logging'
import { isS3Mode } from './storage'
import { s3AbortIncompleteMultipartUploadsOlderThan } from './s3-storage'

export const TUS_UPLOAD_DIR = '/tmp/vitransfer-tus-uploads'
const MAX_AGE_MS = 24 * 60 * 60 * 1000
const INCOMPLETE_S3_MULTIPART_MAX_AGE_HOURS = 24

async function mtimeMs(filePath: string): Promise<number | null> {
  try {
    const stats = await fs.promises.stat(filePath)
    return stats.isFile() ? stats.mtimeMs : null
  } catch {
    return null
  }
}

/**
 * Remove partial TUS uploads that have not been written to for 24 hours.
 * The directory is local to the process that receives uploads, so this only
 * finds files when it runs there.
 */
export async function cleanupOrphanedUploads() {
  let files: string[]
  try {
    files = await fs.promises.readdir(TUS_UPLOAD_DIR)
  } catch {
    return
  }

  const cutoff = Date.now() - MAX_AGE_MS
  let cleanedCount = 0

  for (const file of files) {
    try {
      const filePath = path.join(TUS_UPLOAD_DIR, file)

      if (file.endsWith('.json')) {
        // Metadata follows its data file; on its own it is removed once stale
        const dataMtime = await mtimeMs(filePath.slice(0, -'.json'.length))
        const ownMtime = await mtimeMs(filePath)
        if (dataMtime === null && ownMtime !== null && ownMtime < cutoff) {
          await fs.promises.unlink(filePath)
        }
        continue
      }

      const dataMtime = await mtimeMs(filePath)
      if (dataMtime !== null && dataMtime < cutoff) {
        await fs.promises.unlink(filePath)
        await fs.promises.rm(`${filePath}.json`, { force: true })
        cleanedCount++
      }
    } catch (error) {
      logError(`[Upload Cleanup] Error processing file ${file}:`, error)
    }
  }

  if (cleanedCount > 0) {
    logMessage(`[Upload Cleanup] Removed ${cleanedCount} stale partial upload(s)`)
  }
}

/**
 * Mark videos as ERROR when their upload has been idle for 24 hours.
 * updatedAt is the idle clock: the upload handler refreshes it while a transfer is running.
 */
async function cleanupStuckUploads() {
  try {
    const cutoffDate = new Date(Date.now() - MAX_AGE_MS)

    await prisma.video.updateMany({
      where: {
        status: 'UPLOADING',
        updatedAt: { lt: cutoffDate },
      },
      data: { status: 'ERROR' },
    })
  } catch (error) {
    logError('[Upload Cleanup] Error during stuck upload cleanup:', error)
  }
}

/**
 * Run all cleanup tasks
 */
export async function runCleanup() {
  await cleanupOrphanedUploads()
  await cleanupStuckUploads()
  await cleanupIncompleteUploadRecords()
  await cleanupIncompleteS3MultipartUploads()
}

/**
 * Delete ProjectUpload, VideoAsset and Photo records that were never completed.
 * These are created when an upload is initiated but the transfer never finished
 * (e.g. client disconnect, session error). Records idle for 24 hours are removed;
 * updatedAt is the idle clock, refreshed by the upload handler while a transfer is running.
 */
async function cleanupIncompleteUploadRecords() {
  const cutoffDate = new Date(Date.now() - MAX_AGE_MS)

  try {
    const deletedUploads = await prisma.projectUpload.deleteMany({
      where: {
        uploadCompletedAt: null,
        updatedAt: { lt: cutoffDate },
      },
    })
    if (deletedUploads.count > 0) {
      logMessage(`[Upload Cleanup] Deleted ${deletedUploads.count} incomplete ProjectUpload record(s)`)
    }
  } catch (error) {
    logError('[Upload Cleanup] Error cleaning up incomplete ProjectUpload records:', error)
  }

  try {
    const deletedAssets = await prisma.videoAsset.deleteMany({
      where: {
        uploadCompletedAt: null,
        updatedAt: { lt: cutoffDate },
      },
    })
    if (deletedAssets.count > 0) {
      logMessage(`[Upload Cleanup] Deleted ${deletedAssets.count} incomplete VideoAsset record(s)`)
    }
  } catch (error) {
    logError('[Upload Cleanup] Error cleaning up incomplete VideoAsset records:', error)
  }

  try {
    const deletedPhotos = await prisma.photo.deleteMany({
      where: {
        uploadCompletedAt: null,
        updatedAt: { lt: cutoffDate },
      },
    })
    if (deletedPhotos.count > 0) {
      logMessage(`[Upload Cleanup] Deleted ${deletedPhotos.count} incomplete Photo record(s)`)
    }
  } catch (error) {
    logError('[Upload Cleanup] Error cleaning up incomplete Photo records:', error)
  }
}

/**
 * In S3 mode, abort stale multipart uploads so orphaned parts do not accumulate.
 * This complements explicit abort calls and bucket lifecycle rules.
 */
async function cleanupIncompleteS3MultipartUploads() {
  if (!isS3Mode()) {
    return
  }

  const cutoffDate = new Date(Date.now() - INCOMPLETE_S3_MULTIPART_MAX_AGE_HOURS * 60 * 60 * 1000)

  try {
    const abortedCount = await s3AbortIncompleteMultipartUploadsOlderThan(cutoffDate)
    if (abortedCount > 0) {
      logMessage(`[Upload Cleanup] Aborted ${abortedCount} stale S3 multipart upload(s)`)
    }
  } catch (error) {
    logError('[Upload Cleanup] Error cleaning up stale S3 multipart uploads:', error)
  }
}
