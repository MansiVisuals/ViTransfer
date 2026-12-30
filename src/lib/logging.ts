export function sanitizeLogValue(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
}

function stringifyLogPart(value: unknown): string {
  if (value instanceof Error) {
    return `${value.name}: ${value.message}`
  }

  if (typeof value === 'string') {
    return value
  }

  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function formatLogParts(parts: unknown[]): string {
  return parts
    .filter((part) => part !== undefined)
    .map(stringifyLogPart)
    .join(' ')
}

export function formatErrorForLog(error: unknown): string {
  if (error instanceof Error) {
    return sanitizeLogValue(`${error.name}: ${error.message}`)
  }

  if (typeof error === 'string') {
    return sanitizeLogValue(error)
  }

  try {
    return sanitizeLogValue(JSON.stringify(error))
  } catch {
    return 'Unknown error'
  }
}

const isServer = typeof process !== 'undefined' && typeof process.stdout?.write === 'function'

// The only place a line is sanitized; callers pass unsanitized text.
function writeStdout(line: string): void {
  if (!isServer) return
  process.stdout.write(sanitizeLogValue(line) + '\n')
}

function writeStderr(line: string): void {
  if (!isServer) return
  process.stderr.write(sanitizeLogValue(line) + '\n')
}

export function logMessage(message: string, ...extra: unknown[]): void {
  writeStdout(formatLogParts([message, ...extra]))
}

export function logWarn(message: string, ...extra: unknown[]): void {
  writeStderr(formatLogParts([message, ...extra]))
}

export function logError(message: string, error?: unknown, ...extra: unknown[]): void {
  const sanitizedMessage = sanitizeLogValue(message).replace(/:\s*$/, '')

  if (error === undefined && extra.length === 0) {
    writeStderr(sanitizedMessage)
    return
  }

  if (extra.length === 0) {
    writeStderr(`${sanitizedMessage}: ${formatErrorForLog(error)}`)
    return
  }

  writeStderr(formatLogParts([`${sanitizedMessage}:`, error, ...extra]))
}
