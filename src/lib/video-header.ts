import { FILE_LIMITS } from './file-validation'

export type VideoHeaderCheck = 'valid' | 'empty' | 'tooSmall' | 'invalid' | 'unreadable'

// Box types an MP4/MOV file can open with
const LEADING_BOX_TYPES = ['ftyp', 'mdat', 'wide', 'free', 'moov']

/** Checks that a file starts with an ISO base media box, as MP4 and MOV files do. */
export async function checkVideoFileHeader(file: File): Promise<VideoHeaderCheck> {
  if (file.size === 0) return 'empty'

  try {
    const headerBytes = await new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = (e) => {
        if (e.target?.result) {
          resolve(new Uint8Array(e.target.result as ArrayBuffer))
        } else {
          reject(new Error('Failed to read file'))
        }
      }
      reader.onerror = () => reject(new Error('Failed to read file'))
      reader.readAsArrayBuffer(file.slice(0, 12))
    })

    if (headerBytes.length < 12) return 'tooSmall'

    const boxType = String.fromCharCode(...headerBytes.subarray(4, 8))
    return LEADING_BOX_TYPES.includes(boxType) ? 'valid' : 'invalid'
  } catch {
    return 'unreadable'
  }
}

/** Browsers report no MIME type for containers the OS does not know, so the extension decides then. */
export function looksLikeVideoFile(file: File): boolean {
  if (file.type) return file.type.startsWith('video/')
  const name = file.name.toLowerCase()
  return FILE_LIMITS.ALLOWED_EXTENSIONS.includes(name.slice(name.lastIndexOf('.')))
}
