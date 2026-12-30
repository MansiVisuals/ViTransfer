import { NextRequest, NextResponse } from 'next/server'
import { rateLimitByIp } from '@/lib/rate-limit'
import { parseBearerToken } from '@/lib/auth'
import {
  verifyPortalSession,
  revokePortalSession,
  remainingPortalTokenSeconds,
} from '@/lib/portal-token'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'

export const runtime = 'nodejs'

export async function POST(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const authMessages = messages?.auth || {}

  try {
    // Mirrors auth/logout — caps denylist-write spam from a stolen JWT.
    const limit = await rateLimitByIp(request, {
      windowMs: 60 * 1000,
      maxRequests: 60,
      message: authMessages.tooManyLogoutAttempts || 'Too many logout attempts. Please try again later.',
    }, 'portal-logout')
    if (limit) return limit

    const bearer = parseBearerToken(request)
    if (!bearer) {
      return NextResponse.json({ success: true })
    }

    const session = await verifyPortalSession(bearer)
    if (!session) {
      return NextResponse.json({ success: true })
    }

    const remaining = remainingPortalTokenSeconds(session)
    if (remaining > 0) {
      await revokePortalSession(session.sessionId, remaining)
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    // The session is still valid on the server, so the client is told to retry.
    logError('[PORTAL] logout error:', error)
    return NextResponse.json(
      { error: authMessages.logoutFailed || 'Logout failed. Please try again.' },
      { status: 503 }
    )
  }
}
