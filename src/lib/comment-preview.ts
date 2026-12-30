/**
 * Plain-text form of stored comment HTML, for places that render it as text
 * (tooltips, reply previews). Decodes entities and drops tags.
 */
export function commentHtmlToText(html: string | null | undefined): string {
  if (!html) return ''

  // Block boundaries carry no whitespace of their own
  const spaced = html.replace(/<(?:br\s*\/?|\/(?:p|li|ul|ol))>/gi, '$& ')

  if (typeof DOMParser === 'undefined') {
    return spaced.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
  }

  const doc = new DOMParser().parseFromString(spaced, 'text/html')
  return (doc.body.textContent || '').replace(/\s+/g, ' ').trim()
}
