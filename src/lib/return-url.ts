export const DEFAULT_RETURN_PATH = '/admin/projects'

/**
 * True for a same-origin path. Browsers treat `\` as `/` and drop tab/newline
 * while parsing, so `/\host` and `/<tab>/host` resolve to another origin.
 */
export function isSafeReturnPath(value: string): boolean {
  return /^\/(?![/\\])/.test(value) && !/[\\\u0000-\u001f\u007f]/.test(value)
}

export function safeReturnPath(value: string | null | undefined): string {
  return value && isSafeReturnPath(value) ? value : DEFAULT_RETURN_PATH
}
