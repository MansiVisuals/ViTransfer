import { prisma } from './db'
import { NextRequest } from 'next/server'
import { headers } from 'next/headers'
import { logWarn } from './logging'

const HOST_PATTERN = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(:\d{1,5})?$/i

let warnedAboutHeaderOrigin = false

// A forwarded header carries one value per proxy; the first is the one the client used.
function firstHeaderValue(value: string | null): string | null {
  return value?.split(',')[0]?.trim() || null
}

// Only reached while no domain is set in settings. The headers come from the
// client or its proxy, so the result is not a trusted origin.
function originFromHeaders(
  getHeader: (name: string) => string | null,
  fallbackProto: string
): string | null {
  const host = firstHeaderValue(getHeader('x-forwarded-host')) || getHeader('host')?.trim()
  if (!host || !HOST_PATTERN.test(host)) {
    return null
  }

  const forwardedProto = firstHeaderValue(getHeader('x-forwarded-proto'))
  const proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : fallbackProto

  if (!warnedAboutHeaderOrigin) {
    warnedAboutHeaderOrigin = true
    logWarn('[URL] No domain is configured in Settings, so links are built from request headers. Set the domain to pin it.')
  }

  return `${proto}://${host}`
}

/**
 * Get the application URL from request headers
 * Priority: DB settings → Request headers (NextRequest or Server Component) → Error
 * Automatically detects headers from Server Components when request is not provided
 */
export async function getAppUrl(request?: NextRequest): Promise<string> {
  try {
    const settings = await prisma.settings.findUnique({
      where: { id: 'default' },
      select: { appDomain: true },
    })

    if (settings?.appDomain) {
      return settings.appDomain
    }
  } catch (error) {
    // DB not available, continue to request detection
  }

  if (request) {
    const origin = originFromHeaders(
      (name) => request.headers.get(name),
      request.url.startsWith('https') ? 'https' : 'http'
    )

    if (origin) {
      return origin
    }
  }

  try {
    const headersList = await headers()
    const origin = originFromHeaders((name) => headersList.get(name), 'http')

    if (origin) {
      return origin
    }
  } catch (error) {
    // Not in a request context
  }

  throw new Error('Unable to determine app URL. Please configure domain in Settings or ensure request headers are available.')
}

/**
 * Get the application domain from settings
 * Falls back to empty string if not configured (NO LOCALHOST)
 */
export async function getAppDomain(): Promise<string> {
  try {
    const settings = await prisma.settings.findUnique({
      where: { id: 'default' },
      select: { appDomain: true },
    })

    if (settings?.appDomain) {
      return settings.appDomain
    }
  } catch (error) {
    // Silent fail
  }

  // Return empty string - NO LOCALHOST FALLBACK
  return ''
}

/**
 * Share URL for a project on an already resolved app URL
 */
export function buildShareUrl(baseUrl: string, projectSlug: string): string {
  return `${baseUrl}/share/${projectSlug}`
}

/**
 * Generate a share URL for a project
 */
export async function generateShareUrl(
  projectSlug: string,
  request?: NextRequest
): Promise<string> {
  return buildShareUrl(await getAppUrl(request), projectSlug)
}
