import { Job, UnrecoverableError } from 'bullmq'
import { prisma } from '../lib/db'
import { stageFileForRead } from '../lib/storage'
import { ALLOWED_ASSET_TYPES } from '../lib/file-validation'
import type { AssetProcessingJob } from '../lib/queue'
import fs from 'fs'
import path from 'path'
import { TEMP_DIR, trackJob, untrackJob } from './cleanup'
import { logError, logMessage } from '../lib/logging'

const DEBUG = process.env.DEBUG_WORKER === 'true'

/**
 * Process uploaded asset - validate magic bytes
 * Called after TUS upload completes.
 * Content that fails validation fails the job without retries.
 */
export async function processAsset(job: Job<AssetProcessingJob>) {
  const { assetId, storagePath, expectedCategory } = job.data

  logMessage(`[WORKER] Processing asset ${assetId}`)

  if (DEBUG) {
    logMessage(`[WORKER DEBUG] Asset job data: ${JSON.stringify(job.data, null, 2)}`)
  }

  let tempFilePath: string | undefined

  trackJob(assetId)
  try {
    if (DEBUG) {
      logMessage(`[WORKER DEBUG] Reading asset from: ${storagePath}`)
    }

    const input = await stageFileForRead(storagePath, path.join(TEMP_DIR, `${assetId}-asset`))
    // Local storage is read in place; only a staged copy may be deleted afterwards.
    if (input.temporary) tempFilePath = input.path
    const filePath = input.path

    // Verify file exists and has content
    const stats = fs.statSync(filePath)
    if (stats.size === 0) {
      throw new UnrecoverableError('Asset file is empty')
    }

    logMessage(`[WORKER] Asset ${assetId} size: ${(stats.size / 1024 / 1024).toFixed(2)} MB`)

    // Validate magic bytes
    if (DEBUG) {
      logMessage('[WORKER DEBUG] Validating asset magic bytes...')
    }

    const { fileTypeFromFile } = await import('file-type')
    const fileType = await fileTypeFromFile(filePath)

    if (!fileType) {
      // Some files (like .prproj, .txt) don't have magic bytes
      logMessage(`[ASSET VALIDATION] Could not detect magic bytes for: ${filePath}`)

      await prisma.videoAsset.update({
        where: { id: assetId },
        data: {
          fileType: 'unknown',
          category: expectedCategory || 'other'
        }
      })

      logMessage(`[WORKER] Asset ${assetId} processed (no magic bytes detected)`)
      return
    }

    // If expected category is provided, verify the MIME type is compatible with it
    let finalCategory: string

    // A category this server does not define is treated as none, and the content decides
    const expectedConfig =
      expectedCategory && expectedCategory !== 'other' &&
      Object.prototype.hasOwnProperty.call(ALLOWED_ASSET_TYPES, expectedCategory)
        ? ALLOWED_ASSET_TYPES[expectedCategory as keyof typeof ALLOWED_ASSET_TYPES]
        : undefined

    // Illustrator saves .ai as a PDF container
    const isIllustratorPdf =
      fileType.mime === 'application/pdf' && path.extname(storagePath).toLowerCase() === '.ai'

    if (expectedCategory && expectedConfig) {
      if (expectedConfig.mimeTypes.includes(fileType.mime) || (expectedCategory === 'image' && isIllustratorPdf)) {
        // Expected category is valid and compatible - use it (preserve manual selection)
        finalCategory = expectedCategory
        logMessage(`[WORKER] Asset MIME type ${fileType.mime} is compatible with expected category '${expectedCategory}'`)
      } else {
        // Expected category doesn't support this MIME type - validation failed
        logMessage(`[WORKER ERROR] File MIME type '${fileType.mime}' is not compatible with expected category '${expectedCategory}'`)

        await prisma.videoAsset.update({
          where: { id: assetId },
          data: {
            fileType: 'INVALID - ' + fileType.mime
          }
        })

        throw new UnrecoverableError(`File MIME type '${fileType.mime}' is not compatible with expected category '${expectedCategory}'`)
      }
    } else {
      // No expected category - auto-detect from MIME type
      let detectedCategory: string | undefined

      for (const [cat, config] of Object.entries(ALLOWED_ASSET_TYPES)) {
        if (config.mimeTypes.includes(fileType.mime)) {
          detectedCategory = cat
          break
        }
      }

      if (!detectedCategory) {
        logMessage(`[WORKER ERROR] File content does not match any allowed asset type. Detected: ${fileType.mime}`)

        await prisma.videoAsset.update({
          where: { id: assetId },
          data: {
            fileType: 'INVALID - ' + fileType.mime
          }
        })

        throw new UnrecoverableError(`File content does not match any allowed asset type. Detected: ${fileType.mime}`)
      }

      finalCategory = detectedCategory
    }

    logMessage(`[WORKER] Asset magic byte validation passed - type: ${fileType.mime}, category: ${finalCategory}`)

    // Update asset with detected file type and final category
    await prisma.videoAsset.update({
      where: { id: assetId },
      data: {
        fileType: fileType.mime,
        category: finalCategory
      }
    })

    logMessage(`[WORKER] Asset ${assetId} processed successfully`)

  } catch (error) {
    logError(`[WORKER ERROR] Asset processing failed for ${assetId}`, error)
    throw error
  } finally {
    untrackJob(assetId)
    // Cleanup temp file
    if (tempFilePath && fs.existsSync(tempFilePath)) {
      try {
        fs.unlinkSync(tempFilePath)
        if (DEBUG) {
          logMessage(`[WORKER DEBUG] Cleaned up temp file: ${tempFilePath}`)
        }
      } catch (cleanupError) {
        logError('[WORKER ERROR] Failed to cleanup temp file', cleanupError)
      }
    }
  }
}
