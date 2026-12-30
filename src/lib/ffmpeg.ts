import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { getCpuAllocation } from './cpu-config'
import { logError, logMessage } from './logging'
import { ProcessTimeoutError, formatTimeLimit, watchChildProcess } from './process-watchdog'

// Debug mode - outputs verbose FFmpeg logs
// Enable with: DEBUG_WORKER=true environment variable
const DEBUG = process.env.DEBUG_WORKER === 'true'

// Only the tail of FFmpeg's log is kept, and only its error lines reach the stored message.
const STDERR_TAIL_CHARS = 8192
const ERROR_SUMMARY_LINES = 5
const ERROR_SUMMARY_CHARS = 1000

// Probing and single-frame work finish in seconds, so a fixed ceiling is safe.
// A transcode has no upper bound on run time: it is stopped only when it stops
// producing output.
const PROBE_TIMEOUT_MS = 10 * 60 * 1000
const STILL_TIMEOUT_MS = 15 * 60 * 1000
const TRANSCODE_STALL_TIMEOUT_MS = 30 * 60 * 1000

// Use system-installed ffmpeg (installed via apk in Dockerfile)
const ffmpegPath = 'ffmpeg'
const ffprobePath = 'ffprobe'

// 'faster' is the speed/size sweet spot for CRF-based review proxies; FFMPEG_PRESET overrides
const VALID_PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow']
const FFMPEG_PRESET = VALID_PRESETS.includes(process.env.FFMPEG_PRESET ?? '') ? process.env.FFMPEG_PRESET! : 'faster'

const PROGRESS_LINE = /^(frame|fps|stream_\d+_\d+_q|bitrate|total_size|out_time_us|out_time_ms|out_time|dup_frames|drop_frames|speed|progress)=/
const ERROR_LINE = /error|invalid|not found|no such file|moov atom|failed|unable to|could not|cannot|permission denied/i

// Above this, r_frame_rate is a container time base (600, 1000, 90000) rather than a frame rate.
const MAX_NOMINAL_FPS = 240
const NTSC_RATES = [24000 / 1001, 30000 / 1001, 60000 / 1001, 120000 / 1001]

export interface VideoMetadata {
  duration: number
  width: number
  height: number
  fps?: number
  codec?: string
}

/**
 * The lines of an FFmpeg log that explain a failure, or its last lines when
 * none stand out.
 */
function summarizeStderr(stderr: string): string {
  const lines = stderr
    .split(/[\r\n]+/)
    .map(line => line.trim())
    .filter(line => line && !PROGRESS_LINE.test(line))
  const errorLines = lines.filter(line => ERROR_LINE.test(line))
  const summary = (errorLines.length > 0 ? errorLines : lines).slice(-ERROR_SUMMARY_LINES).join('; ')

  return summary.slice(-ERROR_SUMMARY_CHARS) || 'Unknown error'
}

/**
 * Validate watermark text for the drawtext filter
 * Defense-in-depth: validates even if upstream validation exists
 *
 * @throws Error if text contains invalid characters or exceeds length limit
 */
function validateWatermarkText(text: string): void {
  if (text.length > 100) {
    throw new Error('Watermark text exceeds 100 character limit')
  }

  // Only alphanumeric, spaces, and safe punctuation: nothing drawtext could interpret
  const invalidChars = text.match(/[^a-zA-Z0-9\s\-_.()]/g)
  if (invalidChars) {
    const uniqueInvalid = [...new Set(invalidChars)].join(', ')
    throw new Error(`Watermark text contains invalid characters: ${uniqueInvalid}`)
  }
}

function parseFrameRate(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const [num, den = 1] = value.split('/').map(Number)
  const rate = num / den
  return Number.isFinite(rate) && rate > 0 ? rate : undefined
}

/**
 * Frame rate for timecode maths.
 *
 * r_frame_rate is the nominal rate and is exact for constant-frame-rate files.
 * With irregular timestamps it degrades to the container time base, and the
 * average is used instead, snapped to a rate that timecode can count in.
 */
function resolveFrameRate(videoStream: any): number | undefined {
  const nominal = parseFrameRate(videoStream.r_frame_rate)
  const average = parseFrameRate(videoStream.avg_frame_rate)

  if (nominal && nominal <= MAX_NOMINAL_FPS) return nominal
  if (!average) return undefined
  if (nominal && nominal <= average * 1.5) return nominal

  const ntsc = NTSC_RATES.find(rate => Math.abs(average - rate) / rate < 0.001)
  return ntsc ?? Math.max(1, Math.round(average))
}

export async function getVideoMetadata(inputPath: string): Promise<VideoMetadata> {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'verbose', // Enable verbose logging for debug
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      inputPath
    ]

    if (DEBUG) {
      logMessage('[FFPROBE DEBUG] Executing:', ffprobePath, args.join(' '))
      logMessage('[FFPROBE DEBUG] Input file:', inputPath)
    }

    const ffprobe = spawn(ffprobePath, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const watchdog = watchChildProcess(ffprobe, PROBE_TIMEOUT_MS)
    let stdout = ''
    let stderr = ''

    ffprobe.stdout.on('data', (data) => {
      const text = data.toString()
      stdout += text
      if (DEBUG) {
        logMessage('[FFPROBE STDOUT]', text.trim())
      }
    })

    ffprobe.stderr.on('data', (data) => {
      const text = data.toString()
      stderr = (stderr + text).slice(-STDERR_TAIL_CHARS)
      if (DEBUG) {
        logMessage('[FFPROBE STDERR]', text.trim())
      }
    })

    ffprobe.on('close', (code) => {
      if (DEBUG) {
        logMessage('[FFPROBE DEBUG] Process exited with code:', code)
      }

      if (watchdog.expired()) {
        reject(new ProcessTimeoutError(`ffprobe did not finish within ${formatTimeLimit(PROBE_TIMEOUT_MS)} and was stopped`))
        return
      }

      if (code !== 0) {
        const errorMessage = summarizeStderr(stderr)

        if (DEBUG) {
          logError('[FFPROBE DEBUG] Error detected:', errorMessage)
        }

        reject(new Error(
          `ffprobe failed with exit code ${code}: ${errorMessage}. ` +
          `This usually indicates a corrupted or incomplete video file.`
        ))
        return
      }

      try {
        const metadata = JSON.parse(stdout)
        const videoStream = metadata.streams.find((s: any) => s.codec_type === 'video')

        if (DEBUG) {
          logMessage('[FFPROBE DEBUG] Parsed metadata:', JSON.stringify(metadata, null, 2))
        }

        if (!videoStream) {
          if (DEBUG) {
            logError('[FFPROBE DEBUG] No video stream found in metadata')
          }
          reject(new Error('No video stream found in file. The file may be audio-only or corrupted.'))
          return
        }

        // FFmpeg and players apply the display rotation, so a clip stored sideways
        // is reported with the dimensions it is shown at.
        const rotation = Number(
          videoStream.side_data_list?.find((entry: any) => entry.rotation !== undefined)?.rotation
            ?? videoStream.tags?.rotate
            ?? 0
        )
        const isSideways = Math.abs(Math.round(rotation)) % 180 === 90

        const result = {
          duration: parseFloat(metadata.format.duration) || 0,
          width: (isSideways ? videoStream.height : videoStream.width) || 0,
          height: (isSideways ? videoStream.width : videoStream.height) || 0,
          fps: resolveFrameRate(videoStream),
          codec: videoStream.codec_name,
        }

        if (DEBUG) {
          logMessage('[FFPROBE DEBUG] Extracted video metadata:', result)
        }

        resolve(result)
      } catch (error) {
        if (DEBUG) {
          logError('[FFPROBE DEBUG] Failed to parse output:', error)
        }
        reject(new Error(`Failed to parse ffprobe output: ${error}. Output was: ${stdout.substring(0, 200)}`))
      }
    })

    ffprobe.on('error', (err) => {
      reject(new Error(`Failed to spawn ffprobe: ${err.message}. Is ffprobe installed?`))
    })
  })
}

interface FfmpegRun {
  args: string[]
  /** Tag for DEBUG log lines */
  tag: string
  /** How long the process may go without progress before it is stopped */
  idleLimitMs: number
  /** Output file whose growth counts as progress */
  outputPath?: string
  /** Receives each stderr chunk; returns true when the chunk shows progress */
  onStderr?: (text: string) => boolean
  describeFailure: (code: number | null, summary: string) => string
  describeTimeout: () => string
}

function fileState(filePath: string): string | undefined {
  try {
    const stats = fs.statSync(filePath)
    return `${stats.size}:${stats.mtimeMs}`
  } catch {
    return undefined
  }
}

function runFfmpeg(run: FfmpegRun): Promise<void> {
  const { args, tag, outputPath } = run

  if (DEBUG) {
    logMessage(`[${tag}] Executing:`, 'nice -n 10', ffmpegPath, args.join(' '))
  }

  return new Promise((resolve, reject) => {
    // Run FFmpeg with lower CPU priority (nice 10) to prevent system freeze
    // This allows other processes to remain responsive during video processing
    // nice values: -20 (highest priority) to 19 (lowest priority), default is 0
    // Only stderr is read: an unread stdout pipe would block FFmpeg once it filled
    const ffmpeg = spawn('nice', ['-n', '10', ffmpegPath, ...args], {
      stdio: ['ignore', 'ignore', 'pipe']
    })
    const watchdog = watchChildProcess(
      ffmpeg,
      run.idleLimitMs,
      outputPath ? () => fileState(outputPath) : undefined
    )
    let stderr = ''

    if (DEBUG) {
      logMessage(`[${tag}] Process spawned, PID:`, ffmpeg.pid)
    }

    ffmpeg.stderr.on('data', (data) => {
      const text = data.toString()
      stderr = (stderr + text).slice(-STDERR_TAIL_CHARS)

      if (DEBUG) {
        logMessage(`[${tag} STDERR]`, text.trim())
      }

      if (run.onStderr?.(text)) watchdog.touch()
    })

    ffmpeg.on('close', (code) => {
      if (DEBUG) {
        logMessage(`[${tag}] Process exited with code:`, code)
      }

      if (watchdog.expired()) {
        reject(new ProcessTimeoutError(run.describeTimeout()))
      } else if (code === 0) {
        resolve()
      } else {
        if (DEBUG) {
          logError(`[${tag}] Failed, stderr tail:`, stderr)
        }
        reject(new Error(run.describeFailure(code, summarizeStderr(stderr))))
      }
    })

    ffmpeg.on('error', (err) => {
      if (DEBUG) {
        logError(`[${tag}] Failed to spawn FFmpeg:`, err)
      }
      reject(new Error(`Failed to start FFmpeg: ${err.message}`))
    })
  })
}

type WatermarkPosition = 'center' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
type WatermarkFontSize = 'small' | 'medium' | 'large'

export interface TranscodeOptions {
  inputPath: string
  outputPath: string
  width: number
  height: number
  /** Input duration in seconds, when the caller has already probed the file */
  duration?: number
  watermarkText?: string
  watermarkPositions?: string // comma-separated positions, e.g. "center,bottom-right"
  watermarkOpacity?: number // 10-100
  watermarkFontSize?: WatermarkFontSize
  applyLut?: boolean // Apply preview LUT for color-calibrated previews (default: true)
  onProgress?: (progress: number) => void
}

export async function transcodeVideo(options: TranscodeOptions): Promise<void> {
  const {
    inputPath,
    outputPath,
    width,
    height,
    watermarkText,
    onProgress
  } = options

  if (DEBUG) {
    logMessage('[FFMPEG DEBUG] Starting transcodeVideo with options:', {
      inputPath,
      outputPath,
      width,
      height,
      watermarkText,
      hasProgressCallback: !!onProgress
    })
  }

  // This coordinates with worker concurrency to prevent CPU overload
  const cpuAllocation = getCpuAllocation()
  const threads = cpuAllocation.threadsPerJob
  const preset = FFMPEG_PRESET

  if (DEBUG) {
    logMessage('[FFMPEG DEBUG] CPU optimization:', {
      totalThreads: cpuAllocation.totalThreads,
      threadsPerJob: threads,
      selectedPreset: preset
    })
  }

  // Duration is needed for progress calculation
  const duration = options.duration ?? (await getVideoMetadata(inputPath)).duration

  // Build video filters
  const filters: string[] = []

  // Scale video
  filters.push(`scale=${width}:${height}`)

  // Add watermark if specified
  let watermarkDir: string | null = null
  if (watermarkText) {
    validateWatermarkText(watermarkText)

    // SECURITY: Write watermark to secure temp directory instead of inline
    // mkdtempSync creates a directory with restricted permissions (0700)
    watermarkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watermark-'))
    const watermarkTextFile = path.join(watermarkDir, 'text.txt')
    fs.writeFileSync(watermarkTextFile, watermarkText, 'utf-8')

    // Parse positions (comma-separated, default: center)
    const positionsStr = options.watermarkPositions || 'center'
    const positions = positionsStr.split(',').map(p => p.trim()).filter(Boolean) as WatermarkPosition[]

    // Convert opacity 10-100 to FFmpeg alpha 0.1-1.0
    const rawOpacity = Math.max(10, Math.min(100, options.watermarkOpacity ?? 30))
    const alpha = (rawOpacity / 100).toFixed(2)
    const shadowAlpha = (rawOpacity / 200).toFixed(2)

    // Font size multipliers relative to video width
    const fontSize = options.watermarkFontSize || 'medium'
    const isVertical = height > width
    const sizeMultipliers = {
      small:  { center: isVertical ? 0.05 : 0.025, corner: isVertical ? 0.035 : 0.018 },
      medium: { center: isVertical ? 0.08 : 0.04,  corner: isVertical ? 0.05  : 0.025 },
      large:  { center: isVertical ? 0.12 : 0.06,  corner: isVertical ? 0.07  : 0.035 },
    }
    const multiplier = sizeMultipliers[fontSize] || sizeMultipliers.medium
    const centerFontPx = Math.round(width * multiplier.center)
    const cornerFontPx = Math.round(width * multiplier.corner)

    const spacing = isVertical ? 30 : 50
    const font = `/usr/share/fonts/dejavu/DejaVuSans.ttf`

    const positionMap: Record<WatermarkPosition, { x: string; y: string; fs: number; shadow: number }> = {
      'center':       { x: '(w-text_w)/2', y: '(h-text_h)/2', fs: centerFontPx, shadow: 2 },
      'top-left':     { x: `${spacing}`, y: `${spacing}`, fs: cornerFontPx, shadow: 1 },
      'top-right':    { x: `w-text_w-${spacing}`, y: `${spacing}`, fs: cornerFontPx, shadow: 1 },
      'bottom-left':  { x: `${spacing}`, y: `h-text_h-${spacing}`, fs: cornerFontPx, shadow: 1 },
      'bottom-right': { x: `w-text_w-${spacing}`, y: `h-text_h-${spacing}`, fs: cornerFontPx, shadow: 1 },
    }

    for (const pos of positions) {
      const coords = positionMap[pos]
      if (!coords) continue
      filters.push(
        `drawtext=textfile='${watermarkTextFile}':fontfile=${font}:fontsize=${coords.fs}:fontcolor=white@${alpha}:x=${coords.x}:y=${coords.y}:shadowcolor=black@${shadowAlpha}:shadowx=${coords.shadow}:shadowy=${coords.shadow}`
      )
    }
  }

  // Apply preview LUT unless explicitly disabled.
  // Convert to BT.709 limited-range yuv420p first — this matches what a decoded
  // H.264 proxy would look like, which is what the LUT was calibrated against.
  // Then apply the LUT to those normalised values as the very last step.
  if (options.applyLut !== false) {
    filters.push('format=yuv420p')
    filters.push('lut3d=/usr/share/ffmpeg/previewlut.cube')
  }

  const filterComplex = filters.join(',')

  if (DEBUG) {
    logMessage('[FFMPEG DEBUG] Built filter complex:', filterComplex)
  }

  // No -level: libx264 picks the lowest level the frame size and rate fit in.
  const args = [
    '-v', 'verbose', // Enable verbose logging for debug
    '-i', inputPath,
    '-vf', filterComplex,
    '-c:v', 'libx264',
    '-preset', preset,
    '-crf', '23', // Constant Rate Factor: 18-28 range (lower = better quality, 23 is default)
    '-threads', threads.toString(),
    '-profile:v', 'high',
    '-pix_fmt', 'yuv420p', // Ensure compatibility with all players (especially Safari/iOS)
    '-c:a', 'aac',
    '-b:a', '128k', // Reduced from 192k to 128k (sufficient for most use cases, saves bandwidth)
    '-ar', '48000', // Standard audio sample rate
    '-movflags', '+faststart', // Enable progressive download (moov atom at start)
    '-max_muxing_queue_size', '1024', // Prevent muxing errors on high-bitrate videos
    '-progress', 'pipe:2',
    '-y', // Overwrite output file
    outputPath
  ]

  let encodedSeconds = 0

  try {
    await runFfmpeg({
      args,
      tag: 'FFMPEG DEBUG',
      idleLimitMs: TRANSCODE_STALL_TIMEOUT_MS,
      // Covers the faststart pass, which rewrites the file without reporting progress.
      outputPath,
      onStderr: (text) => {
        // Log errors and warnings (even when not in debug mode)
        if (!DEBUG && (text.includes('error') || text.includes('Error') || text.includes('failed'))) {
          logError('FFmpeg stderr:', text)
        }

        const timeMatch = text.match(/time=(\d{2}):(\d{2}):(\d{2}\.\d{2})/)
        if (!timeMatch) return false

        const hours = parseInt(timeMatch[1], 10)
        const minutes = parseInt(timeMatch[2], 10)
        const seconds = parseFloat(timeMatch[3])
        const currentTime = hours * 3600 + minutes * 60 + seconds

        if (onProgress && duration > 0) {
          const progress = Math.min(currentTime / duration, 1)
          if (DEBUG) {
            logMessage('[FFMPEG DEBUG] Progress:', Math.round(progress * 100) + '%')
          }
          onProgress(progress)
        }

        // The report repeats while FFmpeg is blocked, so only an advancing position counts.
        if (currentTime <= encodedSeconds) return false
        encodedSeconds = currentTime
        return true
      },
      describeFailure: (code, summary) => `FFmpeg exited with code ${code}: ${summary}`,
      describeTimeout: () =>
        `FFmpeg made no progress for ${formatTimeLimit(TRANSCODE_STALL_TIMEOUT_MS)} and was stopped`,
    })
  } finally {
    if (watermarkDir) {
      try {
        fs.rmSync(watermarkDir, { recursive: true, force: true })
      } catch (cleanupErr) {
        logError('Failed to cleanup watermark temp file:', cleanupErr)
      }
    }
  }
}

export async function generateThumbnail(
  inputPath: string,
  outputPath: string,
  timestamp: number = 10
): Promise<void> {
  if (DEBUG) {
    logMessage('[FFMPEG DEBUG] Starting generateThumbnail:', {
      inputPath,
      outputPath,
      timestamp
    })
  }

  const args = [
    '-v', 'verbose', // Enable verbose logging for debug
    '-ss', timestamp.toString(), // Seek before input (faster - avoids decoding entire video)
    '-i', inputPath,
    '-vframes', '1', // Extract single frame
    '-vf', 'scale=w=min(1280\\,iw):h=min(720\\,ih):force_original_aspect_ratio=decrease', // Scale down if needed, preserve aspect ratio, no padding
    '-q:v', '2', // High quality JPEG (1-31 scale, 2 = excellent quality)
    '-y', // Overwrite output file
    outputPath
  ]

  await runFfmpeg({
    args,
    tag: 'FFMPEG THUMBNAIL',
    idleLimitMs: STILL_TIMEOUT_MS,
    describeFailure: (_code, summary) => `FFmpeg thumbnail generation failed: ${summary}`,
    describeTimeout: () =>
      `FFmpeg thumbnail generation did not finish within ${formatTimeLimit(STILL_TIMEOUT_MS)} and was stopped`,
  })
}

/**
 * Render an audio waveform preview image (used for client upload thumbnails)
 */
export async function generateWaveformImage(
  inputPath: string,
  outputPath: string
): Promise<void> {
  const args = [
    '-v', 'error',
    '-i', inputPath,
    '-filter_complex', 'showwavespic=s=512x288:colors=#7c8cf8',
    '-frames:v', '1',
    '-y',
    outputPath
  ]

  await runFfmpeg({
    args,
    tag: 'FFMPEG WAVEFORM',
    idleLimitMs: STILL_TIMEOUT_MS,
    describeFailure: (_code, summary) => `FFmpeg waveform generation failed: ${summary}`,
    describeTimeout: () =>
      `FFmpeg waveform generation did not finish within ${formatTimeLimit(STILL_TIMEOUT_MS)} and was stopped`,
  })
}
