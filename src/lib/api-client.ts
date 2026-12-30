import { clearTokens, getAccessToken, getRefreshToken, setTokens } from './token-store'
import { logError } from './logging'

// 'unavailable': the server did not answer the refresh, so the stored token may still be valid.
type RefreshOutcome = 'refreshed' | 'rejected' | 'unavailable'

const REFRESH_LOCK_NAME = 'vitransfer_token_refresh'
const REFRESH_LOCK_WAIT_MS = 10 * 1000

let isRedirecting = false
let refreshInFlight: Promise<RefreshOutcome> | null = null

export async function apiFetch(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> {
  const requestInit = withAuthHeader(init)

  try {
    const response = await fetch(input, requestInit)

    // Reset redirect flag on successful responses so future 401s are handled
    if (response.ok) {
      isRedirecting = false
    }

    if (response.status === 401) {
      const outcome = await refreshTokens()
      if (outcome === 'refreshed') {
        const retryResponse = await fetch(input, withAuthHeader(init))
        if (retryResponse.status !== 401) {
          return retryResponse
        }
      }

      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const isSharePage = typeof window !== 'undefined' && window.location.pathname.startsWith('/share/')
      const isAuthEndpoint = url.includes('/api/auth')
      if (outcome !== 'unavailable' && !isSharePage && !isAuthEndpoint && !isRedirecting) {
        handleSessionExpired()
      }
    }

    return response
  } catch (error) {
    logError('[API] Request failed:', error)
    throw error
  }
}

async function apiJson<T = any>(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<T> {
  const response = await apiFetch(input, init)

  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: 'Request failed' }))
    throw new Error(error.error || `HTTP ${response.status}`)
  }

  return response.json()
}

export async function apiPost<T = any>(
  url: string,
  data: any,
  init?: RequestInit
): Promise<T> {
  return apiJson<T>(url, {
    ...init,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...init?.headers,
    },
    body: JSON.stringify(data),
  })
}

export async function apiPatch<T = any>(
  url: string,
  data: any,
  init?: RequestInit
): Promise<T> {
  return apiJson<T>(url, {
    ...init,
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...init?.headers,
    },
    body: JSON.stringify(data),
  })
}

export async function apiDelete<T = any>(
  url: string,
  init?: RequestInit
): Promise<T> {
  return apiJson<T>(url, {
    ...init,
    method: 'DELETE',
    headers: {
      ...init?.headers,
    },
  })
}

function withAuthHeader(init?: RequestInit): RequestInit {
  const headers = new Headers(init?.headers || {})
  // Only inject the stored admin token when no Authorization header was
  // explicitly provided.  Share-page uploads pass their own bearer token;
  // overwriting it with a stale admin token would break auth.
  if (!headers.has('Authorization')) {
    const token = getAccessToken()
    if (token) {
      headers.set('Authorization', `Bearer ${token}`)
    }
  }
  return { ...init, headers }
}

export async function attemptRefresh(): Promise<boolean> {
  return (await refreshTokens()) === 'refreshed'
}

function refreshTokens(): Promise<RefreshOutcome> {
  if (!refreshInFlight) {
    // Nothing to refresh (e.g. a share page visitor): no reason to wait for the lock.
    if (!getRefreshToken()) return Promise.resolve('rejected')

    refreshInFlight = withRefreshLock(requestTokenRefresh).finally(() => {
      refreshInFlight = null
    })
  }
  return refreshInFlight
}

// One refresh at a time across tabs: the server ends every session of a user whose
// rotated refresh token is presented again. The token is read once the lock is held,
// so a tab that waited uses the token the other tab just stored.
async function withRefreshLock(task: () => Promise<RefreshOutcome>): Promise<RefreshOutcome> {
  // Web Locks only exist in secure contexts.
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (!locks) return task()

  const controller = new AbortController()
  const waitTimer = setTimeout(() => controller.abort(), REFRESH_LOCK_WAIT_MS)
  let started = false

  try {
    return await locks.request(REFRESH_LOCK_NAME, { signal: controller.signal }, async () => {
      started = true
      clearTimeout(waitTimer)
      return task()
    })
  } catch (error) {
    if (started) throw error
    // Not granted in time: refresh without the lock.
    return task()
  } finally {
    clearTimeout(waitTimer)
  }
}

async function requestTokenRefresh(): Promise<RefreshOutcome> {
  const refreshToken = getRefreshToken()
  if (!refreshToken) return 'rejected'

  let response: Response
  try {
    response = await fetch('/api/auth/refresh', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${refreshToken}`,
      },
    })
  } catch (error) {
    logError('[API] Failed to refresh token:', error)
    return 'unavailable'
  }

  // Only a 401 means the server rejected the token. Other failures (429, 5xx) leave it untouched.
  if (response.status === 401) {
    clearTokens()
    return 'rejected'
  }
  if (!response.ok) return 'unavailable'

  // The old token is rotated once the server answers 200, so an unreadable body ends the session here.
  const data = await response.json().catch(() => null)
  if (data?.tokens?.accessToken && data?.tokens?.refreshToken) {
    setTokens({
      accessToken: data.tokens.accessToken,
      refreshToken: data.tokens.refreshToken,
    })
    return 'refreshed'
  }

  clearTokens()
  return 'rejected'
}

/**
 * Revoke the current tokens on the server. Retries once when the server answers 503
 * or cannot be reached. Returns false when the revocation was not confirmed.
 */
export async function requestLogout(): Promise<boolean> {
  const accessToken = getAccessToken()
  const refreshToken = getRefreshToken()

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 500))
    }

    try {
      const response = await fetch('/api/auth/logout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
          ...(refreshToken ? { 'X-Refresh-Token': `Bearer ${refreshToken}` } : {}),
        },
        body: JSON.stringify({ refreshToken }),
      })
      if (response.ok) return true
      if (response.status !== 503) break
    } catch {
      // retried
    }
  }

  logError('[API] Logout was not confirmed by the server')
  return false
}

function handleSessionExpired() {
  if (isRedirecting) return
  isRedirecting = true

  try {
    clearTokens()
    localStorage.removeItem('vitransfer_preferences')
    sessionStorage.clear()
  } catch (error) {
    // ignore
  }

  if (typeof window !== 'undefined') {
    window.location.href = '/login?sessionExpired=true'
  }
}
