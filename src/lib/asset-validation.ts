const ALLOWED_ASSET_EXTENSIONS = {
  thumbnail: ['.jpg', '.jpeg', '.png'],
  image: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.psd', '.ai', '.eps'],
  audio: ['.wav', '.mp3', '.aac', '.flac', '.m4a', '.ogg', '.wma'],
  video: ['.mp4', '.mov', '.avi', '.mkv', '.mxf', '.prores'],
  subtitle: ['.srt', '.vtt', '.ass', '.ssa', '.sub'],
  project: ['.prproj', '.aep', '.fcp', '.drp', '.drt', '.dra', '.fcpbundle', '.fcpxml'],
  document: ['.pdf', '.txt', '.md', '.doc', '.docx', '.rtf'],
  archive: ['.zip', '.rar', '.7z', '.tar', '.gz']
} as const

export const ALL_ALLOWED_EXTENSIONS = [
  ...ALLOWED_ASSET_EXTENSIONS.thumbnail,
  ...ALLOWED_ASSET_EXTENSIONS.image,
  ...ALLOWED_ASSET_EXTENSIONS.audio,
  ...ALLOWED_ASSET_EXTENSIONS.video,
  ...ALLOWED_ASSET_EXTENSIONS.subtitle,
  ...ALLOWED_ASSET_EXTENSIONS.project,
  ...ALLOWED_ASSET_EXTENSIONS.document,
  ...ALLOWED_ASSET_EXTENSIONS.archive
] as string[]

/** Deduplicated comma-separated string for HTML input accept attribute. */
export const ACCEPTED_FILE_INPUT = [...new Set(ALL_ALLOWED_EXTENSIONS)].join(',')

export function validateAssetExtension(
  filename: string,
  category?: string
): { valid: boolean; error?: string } {
  const ext = filename.toLowerCase().slice(filename.lastIndexOf('.'))

  if (!ALL_ALLOWED_EXTENSIONS.includes(ext)) {
    return {
      valid: false,
      error: `File type "${ext}" is not allowed. Allowed types: ${ALL_ALLOWED_EXTENSIONS.join(', ')}`
    }
  }

  if (category === 'thumbnail' && !ALLOWED_ASSET_EXTENSIONS.thumbnail.includes(ext as any)) {
    return {
      valid: false,
      error: `Thumbnails must be JPG or PNG format. Selected: ${ext}`
    }
  }

  return { valid: true }
}

export function detectAssetCategory(filename: string): string {
  const ext = filename.toLowerCase().slice(filename.lastIndexOf('.'))

  if (ALLOWED_ASSET_EXTENSIONS.audio.includes(ext as any)) return 'audio'
  if (ALLOWED_ASSET_EXTENSIONS.video.includes(ext as any)) return 'video'
  if (ALLOWED_ASSET_EXTENSIONS.subtitle.includes(ext as any)) return 'subtitle'
  if (ALLOWED_ASSET_EXTENSIONS.project.includes(ext as any)) return 'project'
  if (ALLOWED_ASSET_EXTENSIONS.document.includes(ext as any)) return 'document'
  if (ALLOWED_ASSET_EXTENSIONS.archive.includes(ext as any)) return ''
  if (ALLOWED_ASSET_EXTENSIONS.image.includes(ext as any)) return 'image'

  return ''
}

/** Display label for an asset category; an asset without one gets the caller's "other" label. */
export function formatAssetCategory(category: string | null | undefined, otherLabel: string): string {
  if (!category) return otherLabel
  return category.charAt(0).toUpperCase() + category.slice(1)
}
