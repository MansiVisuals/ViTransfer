/**
 * Copies text to the clipboard. Resolves false when the Clipboard API is
 * unavailable (it only exists on HTTPS and localhost) or the write is rejected.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard) return false
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
