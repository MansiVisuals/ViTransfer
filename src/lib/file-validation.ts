import { logMessage } from './logging'

// Allowed video MIME types
const ALLOWED_VIDEO_TYPES = [
  'video/mp4',
  'video/quicktime',
  'video/x-msvideo',
  'video/webm',
  'video/x-matroska',
  'video/avi'
]

// File configuration
export const FILE_LIMITS = {
  ALLOWED_EXTENSIONS: ['.mp4', '.mov', '.avi', '.webm', '.mkv']
}

// Allowed asset types by category
export const ALLOWED_ASSET_TYPES = {
  image: {
    // SVG intentionally excluded - can contain embedded JavaScript/XSS payloads
    extensions: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.psd', '.ai', '.eps'],
    mimeTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/tiff', 'image/vnd.adobe.photoshop', 'application/eps', 'application/postscript', 'image/x-eps']
  },
  thumbnail: {
    extensions: ['.jpg', '.jpeg', '.png'],
    mimeTypes: ['image/jpeg', 'image/png']
  },
  audio: {
    extensions: ['.mp3', '.wav', '.aac', '.flac', '.ogg', '.m4a', '.wma'],
    mimeTypes: ['audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/aac', 'audio/flac', 'audio/ogg', 'audio/mp4', 'audio/x-m4a', 'audio/x-ms-wma', 'audio/x-ms-asf']
  },
  video: {
    extensions: ['.mp4', '.mov', '.avi', '.mkv', '.mxf', '.prores'],
    mimeTypes: ['video/mp4', 'video/x-m4v', 'video/quicktime', 'video/x-msvideo', 'video/vnd.avi', 'video/x-matroska', 'video/matroska', 'video/webm', 'application/mxf', 'application/octet-stream']
  },
  subtitle: {
    extensions: ['.srt', '.vtt', '.ass', '.ssa', '.sub'],
    mimeTypes: ['text/plain', 'text/vtt', 'application/x-subrip', 'application/octet-stream']
  },
  project: {
    extensions: ['.prproj', '.aep', '.fcp', '.fcpxml', '.fcpbundle', '.drp', '.drt', '.dra', '.zip', '.rar', '.7z'],
    mimeTypes: ['application/octet-stream', 'application/zip', 'application/x-rar-compressed', 'application/x-7z-compressed', 'application/xml', 'text/xml']
  },
  document: {
    extensions: ['.pdf', '.doc', '.docx', '.txt', '.md', '.rtf'],
    mimeTypes: ['application/pdf', 'application/msword', 'application/x-cfb', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/plain', 'text/markdown', 'application/rtf']
  },
  other: {
    extensions: ['.zip', '.rar', '.7z', '.tar', '.gz'],
    mimeTypes: ['application/zip', 'application/x-rar-compressed', 'application/x-7z-compressed', 'application/x-tar', 'application/gzip']
  }
}

/**
 * Validate file extension
 */
function validateFileExtension(filename: string): boolean {
  if (!filename || typeof filename !== 'string') {
    return false
  }

  const ext = filename.toLowerCase().slice(filename.lastIndexOf('.'))
  return FILE_LIMITS.ALLOWED_EXTENSIONS.includes(ext)
}

/**
 * Validate MIME type
 */
function validateMimeType(mimeType: string): boolean {
  if (!mimeType || typeof mimeType !== 'string') {
    return false
  }

  return ALLOWED_VIDEO_TYPES.includes(mimeType.toLowerCase())
}


/**
 * Sanitize filename to prevent path traversal and other attacks
 */
export function sanitizeFilename(filename: string): string {
  if (!filename || typeof filename !== 'string') {
    return 'upload.bin'
  }
  
  // Remove any path components (/, \, :)
  let safe = filename.split(/[/\\:]+/).pop() || 'upload'
  
  // Remove null bytes
  safe = safe.replace(/\x00/g, '')
  
  // Remove control characters
  safe = safe.replace(/[\x00-\x1F\x7F]/g, '')
  
  // Remove leading/trailing dots and spaces
  while (safe.length > 0 && (safe[0] === '.' || safe[0] === ' ')) safe = safe.slice(1)
  while (safe.length > 0 && (safe[safe.length - 1] === '.' || safe[safe.length - 1] === ' ')) safe = safe.slice(0, -1)
  
  // Prevent directory traversal
  safe = safe.replace(/\.\./g, '')
  
  // Limit length while preserving extension
  if (safe.length > 255) {
    const ext = safe.slice(safe.lastIndexOf('.'))
    const name = safe.slice(0, 255 - ext.length)
    safe = name + ext
  }
  
  // Ensure not empty and not just dots
  if (!safe || safe === '.' || safe === '..') {
    safe = 'upload.bin'
  }
  
  // Additional safety: only allow alphanumeric, dash, underscore, dot
  safe = safe.replace(/[^a-zA-Z0-9._-]/g, '_')
  
  return safe
}

/**
 * Check if filename is suspicious
 */
export function isSuspiciousFilename(filename: string): boolean {
  const suspiciousPatterns = [
    /\.exe$/i,
    /\.sh$/i,
    /\.bat$/i,
    /\.cmd$/i,
    /\.com$/i,
    /\.scr$/i,
    /\.pif$/i,
    /\.app$/i,
    /\.deb$/i,
    /\.rpm$/i,
    /\.dmg$/i,
    /\.pkg$/i,
    /\.php$/i,
    /\.asp$/i,
    /\.jsp$/i,
    /\.js$/i,
    /\.vbs$/i,
    /\.ws$/i,
    /\.wsf$/i,
    /\.svg$/i,  // SVG can contain embedded JavaScript/XSS
    /\.svgz$/i, // Compressed SVG
    /\.html?$/i, // HTML files
    /\.xml$/i,  // XML files (potential XXE)
    /\.\./,  // Directory traversal
    /^\.ht/,  // .htaccess, .htpasswd
    /^\.env/, // Environment files
  ]
  
  return suspiciousPatterns.some(pattern => pattern.test(filename))
}

/**
 * Comprehensive file validation
 */
export function validateUploadedFile(
  filename: string,
  mimeType: string
): { valid: boolean; error?: string; sanitizedFilename?: string } {
  // Sanitize filename first
  const sanitizedFilename = sanitizeFilename(filename)

  if (isSuspiciousFilename(filename)) {
    return {
      valid: false,
      error: 'Filename contains suspicious patterns'
    }
  }

  if (!validateFileExtension(sanitizedFilename)) {
    return {
      valid: false,
      error: `Invalid file type. Allowed: ${FILE_LIMITS.ALLOWED_EXTENSIONS.join(', ')}`
    }
  }

  if (!validateMimeType(mimeType)) {
    return {
      valid: false,
      error: `Invalid MIME type. Allowed: ${ALLOWED_VIDEO_TYPES.join(', ')}`
    }
  }

  return {
    valid: true,
    sanitizedFilename
  }
}

/**
 * Validate asset file (images, audio, documents, etc.)
 */
export function validateAssetFile(
  filename: string,
  mimeType: string,
  category?: string,
  options: { acceptListedMimeType?: boolean } = {}
): { valid: boolean; error?: string; sanitizedFilename?: string; detectedCategory?: string } {
  // Sanitize filename first
  const sanitizedFilename = sanitizeFilename(filename)

  if (isSuspiciousFilename(filename)) {
    return {
      valid: false,
      error: 'Filename contains suspicious patterns'
    }
  }

  const ext = sanitizedFilename.toLowerCase().slice(sanitizedFilename.lastIndexOf('.'))

  if (typeof category === 'string' && Object.prototype.hasOwnProperty.call(ALLOWED_ASSET_TYPES, category)) {
    const categoryConfig = ALLOWED_ASSET_TYPES[category as keyof typeof ALLOWED_ASSET_TYPES]

    if (!categoryConfig.extensions.includes(ext)) {
      return {
        valid: false,
        error: `Invalid file type for ${category}. Allowed: ${categoryConfig.extensions.join(', ')}`
      }
    }

    // The generic binary type is accepted: browsers report it for many formats,
    // and the extension has already matched the category.
    const normalizedMime = mimeType.toLowerCase()
    if (!categoryConfig.mimeTypes.includes(normalizedMime) &&
        normalizedMime !== 'application/octet-stream') {
      logMessage(`[FILE-VALIDATION] Rejected ${ext} for ${category}: MIME type ${mimeType} is not allowed. Allowed: ${categoryConfig.mimeTypes.join(', ')}`)
      return {
        valid: false,
        error: `Invalid MIME type for ${category}. Received: ${mimeType}. Allowed: ${categoryConfig.mimeTypes.join(', ')}`
      }
    }

    return {
      valid: true,
      sanitizedFilename,
      detectedCategory: category
    }
  }

  for (const [cat, config] of Object.entries(ALLOWED_ASSET_TYPES)) {
    if (config.extensions.includes(ext)) {
      return {
        valid: true,
        sanitizedFilename,
        detectedCategory: cat
      }
    }
  }

  // Admin uploads can be registered under a display name that has no file
  // extension (the Resolve plugin sends clip names), so there a listed MIME type
  // counts as well. Client uploads never get this: the declared type is their input.
  if (options.acceptListedMimeType) {
    const normalizedMime = mimeType.toLowerCase()
    for (const [cat, config] of Object.entries(ALLOWED_ASSET_TYPES)) {
      if (config.mimeTypes.includes(normalizedMime)) {
        return {
          valid: true,
          sanitizedFilename,
          detectedCategory: cat
        }
      }
    }
  }

  return {
    valid: false,
    error: `Unsupported file type: ${ext}. Please upload images, audio, documents, or project files.`
  }
}

function extensionOf(name: string): string {
  const baseName = name.slice(name.lastIndexOf('/') + 1)
  const dotIndex = baseName.lastIndexOf('.')
  return dotIndex === -1 ? '' : baseName.slice(dotIndex).toLowerCase()
}

/**
 * Extension check for a finished upload. The name the file is stored under
 * decides. `declaredName` is only for records that can be stored without a
 * listed extension (admin asset uploads): those are judged by the name sent
 * with the upload.
 */
export function isAllowedUploadExtension(
  storagePath: string,
  allowedExtensions: readonly string[],
  declaredName?: unknown
): boolean {
  if (allowedExtensions.includes(extensionOf(storagePath))) return true
  return typeof declaredName === 'string' && allowedExtensions.includes(extensionOf(declaredName))
}

// Camera raw formats. Neither browsers nor sharp can read these, so the worker
// renders their thumbnail and preview through LibRaw; the original is stored and
// downloaded untouched.
const RAW_PHOTO_MIME_BY_EXTENSION: Record<string, string> = {
  '.rw2': 'image/x-panasonic-rw2',
  '.dng': 'image/x-adobe-dng',
  '.cr2': 'image/x-canon-cr2',
  '.cr3': 'image/x-canon-cr3',
  '.nef': 'image/x-nikon-nef',
  '.arw': 'image/x-sony-arw',
  '.orf': 'image/x-olympus-orf',
  '.raf': 'image/x-fujifilm-raf',
}

const RAW_PHOTO_TYPES = {
  extensions: Object.keys(RAW_PHOTO_MIME_BY_EXTENSION),
  mimeTypes: Object.values(RAW_PHOTO_MIME_BY_EXTENSION),
}

/** The raw MIME type a filename claims, or undefined if it is not a raw. */
export function rawPhotoMimeForFile(fileName: string): string | undefined {
  return RAW_PHOTO_MIME_BY_EXTENSION[fileName.toLowerCase().slice(fileName.lastIndexOf('.'))]
}

// Allowed photo types for photo albums (browser-displayable + sharp-supported)
// SVG intentionally excluded - can contain embedded JavaScript/XSS payloads
export const ALLOWED_PHOTO_TYPES = {
  extensions: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', ...RAW_PHOTO_TYPES.extensions],
  mimeTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', ...RAW_PHOTO_TYPES.mimeTypes]
}

export function isRawPhotoMime(mimeType: string): boolean {
  return RAW_PHOTO_TYPES.mimeTypes.includes(mimeType.toLowerCase())
}

/**
 * Validate photo file for photo albums
 */
export function validatePhotoFile(
  filename: string,
  mimeType: string
): { valid: boolean; error?: string; sanitizedFilename?: string } {
  const sanitizedFilename = sanitizeFilename(filename)

  if (isSuspiciousFilename(filename)) {
    return {
      valid: false,
      error: 'Filename contains suspicious patterns'
    }
  }

  const ext = sanitizedFilename.toLowerCase().slice(sanitizedFilename.lastIndexOf('.'))

  if (!ALLOWED_PHOTO_TYPES.extensions.includes(ext)) {
    return {
      valid: false,
      error: `Invalid photo type. Allowed: ${ALLOWED_PHOTO_TYPES.extensions.join(', ')}`
    }
  }

  // Accept generic binary MIME — worker performs strict magic byte validation
  const normalizedMime = mimeType.toLowerCase()
  if (!ALLOWED_PHOTO_TYPES.mimeTypes.includes(normalizedMime) &&
      normalizedMime !== 'application/octet-stream') {
    return {
      valid: false,
      error: `Invalid MIME type for photo. Received: ${mimeType}`
    }
  }

  return {
    valid: true,
    sanitizedFilename
  }
}

/**
 * Sanitize a MIME content-type string.
 * Strips parameters (e.g. "; charset=utf-8") and lowercases.
 * Returns 'application/octet-stream' for empty/invalid input.
 */
export function sanitizeContentType(raw: string | undefined | null): string {
  if (!raw || typeof raw !== 'string') return 'application/octet-stream'
  const base = raw.split(';')[0].trim().toLowerCase()
  if (!base || !/^[a-z0-9][a-z0-9!#$&\-^_]*\/[a-z0-9][a-z0-9!#$&\-^_.+]*$/.test(base)) {
    return 'application/octet-stream'
  }
  return base
}
