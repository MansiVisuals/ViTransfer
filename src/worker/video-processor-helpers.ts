import { UnrecoverableError } from 'bullmq'
import { prisma } from '../lib/db'
import { stageFileForRead, uploadFile } from '../lib/storage'
import { transcodeVideo, generateThumbnail, getVideoMetadata, VideoMetadata } from '../lib/ffmpeg'
import fs from 'fs'
import path from 'path'
import { TEMP_DIR } from './cleanup'
import { logError, logMessage } from '../lib/logging'

const DEBUG = process.env.DEBUG_WORKER === 'true'

export const RESOLUTION_PRESETS = {
  '720p': { horizontal: { width: 1280, height: 720 }, verticalWidth: 720 },
  '1080p': { horizontal: { width: 1920, height: 1080 }, verticalWidth: 1080 },
  '2160p': { horizontal: { width: 3840, height: 2160 }, verticalWidth: 2160 }
} as const

const THUMBNAIL_CONFIG = {
  percentage: 0.1,  // 10% into video
  min: 0.5,         // Minimum 0.5 seconds
  max: 10           // Maximum 10 seconds
} as const

// Transcoding accounts for 80% of reported progress; the thumbnail and upload take the rest
const TRANSCODE_PROGRESS_WEIGHT = 0.8

// MIME strings as file-type reports them (it uses video/matroska and video/vnd.avi).
const VALID_VIDEO_TYPES = [
  'video/mp4',
  'video/x-m4v',
  'video/quicktime',
  'video/vnd.avi',
  'video/x-msvideo',
  'video/avi',
  'video/webm',
  'video/matroska',
  'video/x-matroska',
  'video/x-ms-wmv',
  'video/mpeg'
] as const

// Types
export interface TempFiles {
  input?: string
  preview?: string
  thumbnail?: string
}

export interface ProcessingSettings {
  resolution: string
  skipTranscoding: boolean
  watermarkText?: string
  watermarkPositions?: string
  watermarkOpacity?: number
  watermarkFontSize?: string
  applyLut: boolean
}

export interface VideoInfo {
  path: string
  metadata: VideoMetadata
}

export interface OutputDimensions {
  width: number
  height: number
}

export function debugLog(message: string, data?: any) {
  if (!DEBUG) return

  if (data !== undefined) {
    logMessage(`[WORKER DEBUG] ${message}`, data)
  } else {
    logMessage(`[WORKER DEBUG] ${message}`)
  }
}

/**
 * Temp path for one run of a video job. The id stays in front so the temp
 * cleanup can tell which job owns the file.
 */
function tempPath(videoId: string, runId: string, name: string): string {
  return path.join(TEMP_DIR, `${videoId}-${runId}-${name}`)
}

/**
 * Locate the original (downloading it first in S3 mode) and validate its content.
 * Content that can never be processed fails the job without retries.
 */
export async function downloadAndValidateVideo(
  videoId: string,
  storagePath: string,
  tempFiles: TempFiles,
  runId: string
): Promise<VideoInfo> {
  debugLog('Starting download and validation...')

  debugLog('Reading from:', storagePath)

  const downloadStart = Date.now()
  const input = await stageFileForRead(storagePath, tempPath(videoId, runId, 'original'))
  // Local storage is read in place; only a staged copy may be registered for cleanup.
  if (input.temporary) tempFiles.input = input.path
  const inputPath = input.path

  if (input.temporary) {
    const downloadTime = Date.now() - downloadStart
    logMessage(`[WORKER] Downloaded original file for video ${videoId} in ${(downloadTime / 1000).toFixed(2)}s`)
  }

  const stats = fs.statSync(inputPath)
  if (stats.size === 0) {
    throw new UnrecoverableError('Original file is empty')
  }

  logMessage(`[WORKER] Original file size: ${(stats.size / 1024 / 1024).toFixed(2)} MB`)

  debugLog('File verification passed')

  // Validate file content (magic bytes)
  debugLog('Validating magic bytes...')

  const { fileTypeFromFile } = await import('file-type')
  const fileType = await fileTypeFromFile(inputPath)
  if (!fileType) {
    throw new UnrecoverableError('Could not determine file type from content')
  }

  if (!VALID_VIDEO_TYPES.includes(fileType.mime as any)) {
    throw new UnrecoverableError(`File content does not match a valid video format. Detected: ${fileType.mime}`)
  }

  logMessage(`[WORKER] Magic byte validation passed - detected type: ${fileType.mime}`)
  debugLog('File is a valid video format')

  debugLog('Extracting video metadata...')

  const metadataStart = Date.now()
  const metadata = await getVideoMetadata(inputPath)
  const metadataTime = Date.now() - metadataStart

  logMessage(`[WORKER] Video metadata:`, metadata)
  debugLog('Metadata extraction took:', (metadataTime / 1000).toFixed(2) + ' s')

  return {
    path: inputPath,
    metadata
  }
}

/**
 * Default watermark, reduced to the characters the drawtext validator accepts
 * so that any project title or version label yields a usable watermark.
 */
function defaultWatermarkText(title?: string | null, versionLabel?: string | null): string {
  const text = `PREVIEW-${title || 'PROJECT'}-${versionLabel || 'v1'}`
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9\s\-_.()]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
  return text || 'PREVIEW'
}

/**
 * Fetch project and video settings for processing
 */
export async function fetchProcessingSettings(
  projectId: string,
  videoId: string
): Promise<ProcessingSettings> {
  debugLog('Fetching processing settings...')

  const [project, video] = await Promise.all([
    prisma.project.findUnique({
      where: { id: projectId },
      select: {
        title: true,
        previewResolution: true,
        skipTranscoding: true,
        watermarkEnabled: true,
        watermarkText: true,
        watermarkPositions: true,
        watermarkOpacity: true,
        watermarkFontSize: true,
        applyPreviewLut: true,
      },
    }),
    prisma.video.findUnique({
      where: { id: videoId },
      select: { versionLabel: true },
    }),
  ])

  debugLog('Project settings:', {
    title: project?.title,
    resolution: project?.previewResolution,
    watermarkEnabled: project?.watermarkEnabled
  })

  const watermarkText = project?.watermarkEnabled
    ? (project.watermarkText || defaultWatermarkText(project.title, video?.versionLabel))
    : undefined

  debugLog('Final watermark text:', watermarkText || '(no watermark)')

  return {
    resolution: project?.previewResolution || '720p',
    skipTranscoding: project?.skipTranscoding ?? false,
    watermarkText,
    watermarkPositions: project?.watermarkPositions || 'center',
    watermarkOpacity: project?.watermarkOpacity ?? 30,
    watermarkFontSize: project?.watermarkFontSize || 'medium',
    applyLut: project?.applyPreviewLut ?? true,
  }
}

/**
 * Calculate output dimensions based on input metadata and target resolution
 * Pure function - easy to test!
 */
export function calculateOutputDimensions(
  metadata: VideoMetadata,
  resolution: string
): OutputDimensions {
  const isVertical = metadata.height > metadata.width
  const isSquareOrNearSquare = Math.abs(metadata.width - metadata.height) / Math.max(metadata.width, metadata.height) < 0.2
  const aspectRatio = metadata.width / metadata.height

  logMessage(`[WORKER] Video orientation: ${isVertical ? 'vertical' : isSquareOrNearSquare ? 'square' : 'horizontal'} (${metadata.width}x${metadata.height}, ratio: ${aspectRatio.toFixed(2)})`)

  const preset = RESOLUTION_PRESETS[resolution as keyof typeof RESOLUTION_PRESETS] || RESOLUTION_PRESETS['720p']

  let dimensions: OutputDimensions

  if (isVertical) {
    // Vertical: constrain by width, calculate height from aspect ratio
    dimensions = {
      width: preset.verticalWidth,
      height: Math.round(preset.verticalWidth / aspectRatio / 2) * 2  // Ensure even number
    }
  } else {
    // Horizontal or square: constrain by height, calculate width from aspect ratio
    // This preserves aspect ratio for 4:3, 1:1, and other non-16:9 formats
    const targetHeight = preset.horizontal.height
    const calculatedWidth = Math.round(targetHeight * aspectRatio / 2) * 2  // Ensure even number

    // Cap width to preset max to avoid oversized outputs for ultra-wide videos
    const maxWidth = preset.horizontal.width
    if (calculatedWidth <= maxWidth) {
      dimensions = {
        width: calculatedWidth,
        height: targetHeight
      }
    } else {
      // Ultra-wide: constrain by width instead
      dimensions = {
        width: maxWidth,
        height: Math.round(maxWidth / aspectRatio / 2) * 2
      }
    }
  }

  logMessage(`[WORKER] Output resolution: ${dimensions.width}x${dimensions.height}`)

  debugLog('Resolution calculation:', {
    setting: resolution,
    isVertical,
    inputDimensions: `${metadata.width}x${metadata.height}`,
    outputDimensions: `${dimensions.width}x${dimensions.height}`,
    aspectRatio: aspectRatio.toFixed(2)
  })

  return dimensions
}

/**
 * Transcode video and upload preview
 */
export async function processPreview(
  videoId: string,
  projectId: string,
  inputPath: string,
  dimensions: OutputDimensions,
  settings: ProcessingSettings,
  tempFiles: TempFiles,
  duration: number,
  runId: string
): Promise<string> {
  const tempPreviewPath = tempPath(videoId, runId, 'preview.mp4')
  tempFiles.preview = tempPreviewPath

  debugLog('Starting video transcoding...')
  debugLog('Temp preview path:', tempPreviewPath)

  const transcodeStart = Date.now()

  await transcodeVideo({
    inputPath,
    outputPath: tempPreviewPath,
    width: dimensions.width,
    height: dimensions.height,
    duration,
    watermarkText: settings.watermarkText,
    watermarkPositions: settings.watermarkPositions,
    watermarkOpacity: settings.watermarkOpacity,
    watermarkFontSize: settings.watermarkFontSize as any,
    applyLut: settings.applyLut,
    onProgress: (() => {
      let lastWrite = 0
      let writing = false
      return async (progress: number) => {
        debugLog(`Transcode progress: ${(progress * 100).toFixed(1)}%`)
        const now = Date.now()
        if (writing || now - lastWrite < 3000) return
        writing = true
        lastWrite = now
        try {
          await prisma.video.update({
            where: { id: videoId },
            data: { processingProgress: Math.round(progress * TRANSCODE_PROGRESS_WEIGHT * 100) },
          })
        } catch (err) {
          logError(`[WORKER] Progress update failed for video ${videoId}:`, err)
        } finally {
          writing = false
        }
      }
    })(),
  })

  const transcodeTime = Date.now() - transcodeStart
  logMessage(`[WORKER] Generated ${settings.resolution} preview for video ${videoId} in ${(transcodeTime / 1000).toFixed(2)}s`)

  const transcodeStats = fs.statSync(tempPreviewPath)
  debugLog('Transcoded file size:', (transcodeStats.size / 1024 / 1024).toFixed(2) + ' MB')

  const previewPath = `projects/${projectId}/videos/${videoId}/preview-${settings.resolution}.mp4`

  debugLog('Uploading preview to:', previewPath)

  const uploadStart = Date.now()
  await uploadFile(
    previewPath,
    fs.createReadStream(tempPreviewPath),
    transcodeStats.size,
    'video/mp4'
  )
  const uploadTime = Date.now() - uploadStart

  debugLog('Preview uploaded in:', (uploadTime / 1000).toFixed(2) + ' s')
  debugLog('Upload speed:', (transcodeStats.size / 1024 / 1024 / (uploadTime / 1000)).toFixed(2) + ' MB/s')

  return previewPath
}

/**
 * Generate thumbnail and upload
 */
export async function processThumbnail(
  videoId: string,
  projectId: string,
  inputPath: string,
  duration: number,
  tempFiles: TempFiles,
  runId: string
): Promise<string> {
  // Calculate thumbnail timestamp using constants
  // Seeking past the end yields no frame, so very short clips are sampled at their midpoint.
  const timestamp = Math.min(
    Math.max(duration * THUMBNAIL_CONFIG.percentage, THUMBNAIL_CONFIG.min),
    THUMBNAIL_CONFIG.max,
    duration > 0 ? duration / 2 : THUMBNAIL_CONFIG.max
  )

  const tempThumbnailPath = tempPath(videoId, runId, 'thumb.jpg')
  tempFiles.thumbnail = tempThumbnailPath

  debugLog('Generating thumbnail...')
  debugLog('Thumbnail timestamp:', timestamp + ' s')

  const thumbStart = Date.now()
  await generateThumbnail(inputPath, tempThumbnailPath, timestamp)
  const thumbTime = Date.now() - thumbStart

  logMessage(`[WORKER] Generated thumbnail for video ${videoId} in ${(thumbTime / 1000).toFixed(2)}s`)

  const thumbnailPath = `projects/${projectId}/videos/${videoId}/thumbnail.jpg`
  const statsThumbnail = fs.statSync(tempThumbnailPath)

  debugLog('Uploading thumbnail to:', thumbnailPath)
  debugLog('Thumbnail file size:', (statsThumbnail.size / 1024).toFixed(2) + ' KB')

  const uploadStart = Date.now()
  await uploadFile(
    thumbnailPath,
    fs.createReadStream(tempThumbnailPath),
    statsThumbnail.size,
    'image/jpeg'
  )
  const uploadTime = Date.now() - uploadStart

  debugLog('Thumbnail uploaded in:', (uploadTime / 1000).toFixed(2) + ' s')

  return thumbnailPath
}

/**
 * Update video record with final processing results
 */
export async function finalizeVideo(
  videoId: string,
  previewPath: string,
  thumbnailPath: string,
  metadata: VideoMetadata,
  resolution: string
): Promise<void> {
  // Preserve user-supplied thumbnails (assets) when reprocessing so we don't overwrite them
  const existingThumbnail = await prisma.video.findUnique({
    where: { id: videoId },
    select: { thumbnailPath: true },
  })

  const hasCustomThumbnail = existingThumbnail?.thumbnailPath
    ? !!(await prisma.videoAsset.findFirst({
        where: {
          videoId,
          storagePath: existingThumbnail.thumbnailPath,
        },
        select: { id: true },
      })) || existingThumbnail.thumbnailPath.includes('/videos/assets/')
    : false

  const updateData: any = {
    status: 'READY',
    processingProgress: 100,
    // Keep custom thumbnails; only overwrite system-generated ones
    thumbnailPath: hasCustomThumbnail ? existingThumbnail?.thumbnailPath : thumbnailPath,
    duration: metadata.duration,
    width: metadata.width,
    height: metadata.height,
    fps: metadata.fps,
    codec: metadata.codec,
  }

  // Store preview path in correct field based on resolution (skip if no transcoding)
  if (previewPath && resolution === '720p') {
    updateData.preview720Path = previewPath
  } else if (previewPath && resolution === '1080p') {
    updateData.preview1080Path = previewPath
  } else if (previewPath && resolution === '2160p') {
    updateData.preview2160Path = previewPath
  }

  debugLog('Updating database with final video data...')
  debugLog('Update data:', updateData)

  await prisma.video.update({
    where: { id: videoId },
    data: updateData,
  })

  debugLog('Database updated to READY status')
}

/**
 * Update video status in database
 */
export async function updateVideoStatus(
  videoId: string,
  status: 'UPLOADING' | 'PROCESSING' | 'READY' | 'ERROR',
  progress: number
): Promise<void> {
  debugLog(`Updating video status to ${status}...`)

  await prisma.video.update({
    where: { id: videoId },
    data: { status, processingProgress: progress },
  })

  debugLog(`Database updated to ${status} status`)
}

/**
 * Cleanup temporary files
 * Used in both success and error paths (DRY principle)
 */
export async function cleanupTempFiles(tempFiles: TempFiles): Promise<void> {
  debugLog('Starting temp file cleanup...')

  const files = Object.values(tempFiles).filter((f): f is string => !!f)

  for (const file of files) {
    try {
      if (fs.existsSync(file)) {
        const fileStats = fs.statSync(file)
        await fs.promises.unlink(file)
        logMessage(`[WORKER] Cleaned up temp file: ${path.basename(file)}`)
        debugLog('Freed disk space:', (fileStats.size / 1024 / 1024).toFixed(2) + ' MB')
      }
    } catch (cleanupError) {
      logError(`[WORKER ERROR] Failed to cleanup temp file ${path.basename(file)}:`, cleanupError)
    }
  }
}

/**
 * Handle processing errors - update database and log
 */
export async function handleProcessingError(
  videoId: string,
  error: unknown
): Promise<void> {
  logError(`[WORKER ERROR] Error processing video ${videoId}:`, error)

  if (error instanceof Error) {
    debugLog('Full error stack:', error.stack)
  }

  const errorMessage = error instanceof Error ? error.message : 'Unknown error'

  debugLog('Updating database with error status...')
  debugLog('Error message:', errorMessage)

  await prisma.video.update({
    where: { id: videoId },
    data: {
      status: 'ERROR',
      processingError: errorMessage,
    },
  })
}
