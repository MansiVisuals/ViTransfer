import { NextRequest } from 'next/server'
import { getAppUrl } from './url'
import { isSafeReturnPath } from './return-url'

/**
 * Login link to put in an admin notification about a failed sign-in.
 * Keeps the returnUrl of the login page the request came from when it is a safe path.
 */
export async function getLoginLinkForRequest(request: NextRequest): Promise<string | null> {
  const baseUrl = await getAppUrl(request).catch(() => '')
  if (!baseUrl) return null

  const fallbackLink = `${baseUrl}/login`
  const referer = request.headers.get('referer')
  if (!referer) return fallbackLink

  try {
    const ref = new URL(referer)
    if (ref.origin !== baseUrl || ref.pathname !== '/login') return fallbackLink
    const returnUrl = ref.searchParams.get('returnUrl')
    if (!returnUrl || !isSafeReturnPath(returnUrl)) return fallbackLink
    return `${baseUrl}/login?returnUrl=${encodeURIComponent(returnUrl)}`
  } catch {
    return fallbackLink
  }
}
