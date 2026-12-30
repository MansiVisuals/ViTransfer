import * as fs from 'fs'
import * as path from 'path'
import { Readable } from 'stream'
import { ReadStream } from 'fs'
import { pipeline } from 'stream/promises'
import { mkdir } from 'fs/promises'
import { s3UploadFile, s3DownloadFile, s3DeleteFile, s3DeleteDirectory } from './s3-storage'
import { logError } from './logging'

const STORAGE_ROOT = process.env.STORAGE_ROOT || '/app/uploads'

/** True when STORAGE_PROVIDER=s3 is set. */
export function isS3Mode(): boolean {
  return process.env.STORAGE_PROVIDER === 's3'
}

/**
 * Resolve symlinks on the deepest existing ancestor of a path, then re-append
 * the not-yet-created segments. Paths for new uploads do not exist yet, so
 * realpathSync cannot be called on them directly.
 */
function resolveRealPath(target: string): string {
  let current = path.resolve(target)
  const pending: string[] = []

  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...pending.reverse())
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(target)
      pending.push(path.basename(current))
      current = parent
    }
  }
}

/**
 * Validate a relative storage path against STORAGE_ROOT.
 * Guards against null bytes, URL-encoded traversal, backslashes, .. sequences,
 * and symlinks that point outside the storage root.
 */
function validatePath(filePath: string): string {
  if (filePath.includes('\0')) throw new Error('Invalid file path - null byte detected')

  let decoded = filePath
  try {
    decoded = decodeURIComponent(decoded)
    decoded = decodeURIComponent(decoded) // double-decode catches %252e%252e etc.
  } catch {
    decoded = filePath
  }

  decoded = decoded.replace(/\\/g, '/')
  while (decoded.includes('..')) decoded = decoded.replace(/\.\./g, '')

  const fullPath = path.join(STORAGE_ROOT, path.normalize(decoded))
  const realPath = resolveRealPath(fullPath)
  const realRoot = resolveRealPath(STORAGE_ROOT)

  if (!realPath.startsWith(realRoot + path.sep) && realPath !== realRoot) {
    throw new Error('Invalid file path - path traversal detected')
  }

  return fullPath
}

export async function initStorage() {
  // S3 mode: bucket must exist; no local directory needed.
  if (isS3Mode()) return
  await mkdir(STORAGE_ROOT, { recursive: true })
}

export async function uploadFile(
  filePath: string,
  stream: Readable | Buffer,
  size: number,
  contentType: string = 'application/octet-stream'
): Promise<void> {
  if (isS3Mode()) {
    await s3UploadFile(filePath, stream, contentType, size)
    return
  }

  const fullPath = validatePath(filePath)
  const dir = path.dirname(fullPath)

  await mkdir(dir, { recursive: true })

  const inputStream = Buffer.isBuffer(stream) ? Readable.from(stream) : stream
  const writeStream = fs.createWriteStream(fullPath)
  await pipeline(inputStream, writeStream)

  const stats = await fs.promises.stat(fullPath)
  if (stats.size !== size) {
    await fs.promises.unlink(fullPath).catch(() => {})
    throw new Error(
      `File size mismatch: expected ${size} bytes, got ${stats.size} bytes. ` +
      `Upload may have been corrupted.`
    )
  }
}

/**
 * Move a file from a temporary path into final storage.
 *
 * - In FS mode: tries `fs.rename` first, which is O(1) but only works when the
 *   temp path and STORAGE_ROOT share a filesystem. On `EXDEV` (STORAGE_ROOT on
 *   its own volume, as in the Docker images) falls back to copy + unlink.
 * - In S3 mode: streams the temp file into the bucket, then deletes the temp.
 *
 * Used by the TUS upload finish handlers. Prefer this over `uploadFile()`,
 * which always copies even when a rename would do.
 */
export async function moveFile(
  tempPath: string,
  finalPath: string,
  size: number,
  contentType: string = 'application/octet-stream'
): Promise<void> {
  if (isS3Mode()) {
    const stream = fs.createReadStream(tempPath)
    try {
      await s3UploadFile(finalPath, stream, contentType, size)
    } finally {
      await fs.promises.unlink(tempPath).catch(() => {})
    }
    return
  }

  const fullPath = validatePath(finalPath)
  await mkdir(path.dirname(fullPath), { recursive: true })

  try {
    await fs.promises.rename(tempPath, fullPath)
  } catch (err: any) {
    if (err?.code !== 'EXDEV') throw err
    // Cross-device — copy then unlink
    await fs.promises.copyFile(tempPath, fullPath)
    await fs.promises.unlink(tempPath).catch(() => {})
  }

  const stats = await fs.promises.stat(fullPath)
  if (stats.size !== size) {
    await fs.promises.unlink(fullPath).catch(() => {})
    throw new Error(
      `File size mismatch: expected ${size} bytes, got ${stats.size} bytes. ` +
      `Upload may have been corrupted.`
    )
  }
}

export async function downloadFile(filePath: string): Promise<Readable> {
  if (isS3Mode()) {
    return s3DownloadFile(filePath)
  }
  const fullPath = validatePath(filePath)
  return fs.createReadStream(fullPath)
}

/**
 * Give a tool that needs a filesystem path (FFmpeg, file-type) access to a stored file.
 * Local storage is read in place. An S3 object is downloaded to tempPath, which the
 * caller then owns and must delete; `temporary` tells the two apart.
 */
export async function stageFileForRead(
  filePath: string,
  tempPath: string
): Promise<{ path: string; temporary: boolean }> {
  if (!isS3Mode()) {
    return { path: validatePath(filePath), temporary: false }
  }

  try {
    await pipeline(await s3DownloadFile(filePath), fs.createWriteStream(tempPath))
  } catch (error) {
    await fs.promises.unlink(tempPath).catch(() => {})
    throw error
  }
  return { path: tempPath, temporary: true }
}

/** Read a stored file fully into memory. Only for small files such as branding assets. */
export async function readFileBuffer(filePath: string): Promise<Buffer> {
  const stream = await downloadFile(filePath)
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

/**
 * Download stream that opens the file only on first read.
 *
 * ZIP builders append every entry up front but archiver consumes them one at a
 * time. Opening each stream eagerly holds one S3 socket per file, and the SDK
 * pool caps at 50 — album zips with more photos than that stall before the
 * first byte reaches the client.
 *
 * A file that cannot be opened or read to the end yields an empty or short
 * entry: the response headers are already sent by then, so failing hard would
 * truncate the whole archive. Local files report a missing path on first read,
 * not on open, so reading is inside the guard as well.
 */
export function lazyDownloadFile(filePath: string): Readable {
  async function* read() {
    try {
      yield* await downloadFile(filePath)
    } catch (error) {
      logError(`Error reading ${filePath} for archive:`, error)
    }
  }
  return Readable.from(read(), { objectMode: false })
}

export async function deleteFile(filePath: string): Promise<void> {
  if (isS3Mode()) {
    await s3DeleteFile(filePath)
    return
  }
  const fullPath = validatePath(filePath)
  if (fs.existsSync(fullPath)) {
    await fs.promises.unlink(fullPath)
  }
}

export async function deleteDirectory(dirPath: string): Promise<void> {
  if (isS3Mode()) {
    await s3DeleteDirectory(dirPath)
    return
  }
  const fullPath = validatePath(dirPath)
  if (fs.existsSync(fullPath)) {
    await fs.promises.rm(fullPath, { recursive: true, force: true })
  }
}

export function getFilePath(filePath: string): string {
  return validatePath(filePath)
}

const VIDEO_MIME_MAP: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
}

export function getVideoContentType(filename: string): string {
  if (!filename) return 'video/mp4'
  const ext = filename.toLowerCase().slice(filename.lastIndexOf('.'))
  return VIDEO_MIME_MAP[ext] || 'video/mp4'
}

/** Convert a Node.js ReadStream to a Web ReadableStream for NextResponse.
 *
 * Manual implementation with proper backpressure:
 *   - Each Node `data` event is enqueued straight to the controller.
 *   - If the controller's queue is saturated (`desiredSize <= 0`), pause
 *     the underlying ReadStream so we don't buffer the whole file in RAM.
 *   - When the consumer pulls, resume Node so it emits the next chunk.
 *
 * Prefer this over `Readable.toWeb()` here: that adapter returns a byte
 * (BYOB) stream, which adds per-chunk overhead in the Next.js response
 * pipeline.
 */
export function createWebReadableStream(fileStream: ReadStream): ReadableStream {
  let closed = false
  return new ReadableStream({
    start(controller) {
      fileStream.on('data', (chunk) => {
        if (closed) return
        controller.enqueue(chunk)
        // Backpressure: pause Node when the Web stream's queue is full.
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          fileStream.pause()
        }
      })
      fileStream.on('end', () => {
        if (closed) return
        closed = true
        try { controller.close() } catch { /* already closed */ }
      })
      fileStream.on('error', (err) => {
        if (closed) return
        closed = true
        try { controller.error(err) } catch { /* already errored */ }
      })
    },
    pull() {
      // Consumer is ready for more — resume Node's reader.
      fileStream.resume()
    },
    cancel() {
      closed = true
      fileStream.destroy()
    },
  })
}

/** Strip characters unsafe in Content-Disposition headers (CRLF injection, non-ASCII). */
export function sanitizeFilenameForHeader(filename: string): string {
  if (!filename) return 'download.mp4'

  return filename
    .replace(/["\\]/g, '')         // Remove quotes and backslashes
    .replace(/[\r\n]/g, '')        // Remove CRLF (header injection)
    .replace(/[^\x20-\x7E]/g, '_') // Replace non-ASCII with underscore
    .substring(0, 255)             // Limit length to 255 characters
    .trim() || 'download.mp4'      // Fallback if empty after sanitization
}
