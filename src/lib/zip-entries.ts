/**
 * One path segment of a ZIP entry built from a user-supplied name. Separators
 * and dot-only names would create folders or point outside the extraction root.
 */
export function sanitizeZipEntrySegment(name: string): string {
  const cleaned = name.replace(/[/\\:\x00-\x1f]/g, '_')
  return /^\.*$/.test(cleaned) ? '_' : cleaned
}

/**
 * Returns a function that makes entry names unique within one archive
 * (photo.jpg, photo_1.jpg, ...). Extractors overwrite entries that share a name.
 */
export function createZipEntryNamer(): (name: string) => string {
  const usedNames = new Set<string>()

  return (name: string): string => {
    if (!usedNames.has(name)) {
      usedNames.add(name)
      return name
    }

    const slash = name.lastIndexOf('/')
    const dot = name.lastIndexOf('.')
    const hasExt = dot > slash + 1
    const base = hasExt ? name.slice(0, dot) : name
    const ext = hasExt ? name.slice(dot) : ''

    let counter = 1
    let candidate = `${base}_${counter}${ext}`
    while (usedNames.has(candidate)) {
      counter += 1
      candidate = `${base}_${counter}${ext}`
    }
    usedNames.add(candidate)
    return candidate
  }
}
