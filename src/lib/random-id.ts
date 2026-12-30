/**
 * Random id for client-side bookkeeping (upload rows, queue keys). Not a secret.
 * crypto.randomUUID only exists in secure contexts, so plain-HTTP installs get
 * the same randomness through getRandomValues.
 */
export function randomId(): string {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }

  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}
