import { NextRequest, NextResponse } from 'next/server'
import { rateLimitByIp } from '@/lib/rate-limit'
import { parseBearerToken, revokePresentedTokens } from '@/lib/auth'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
import { safeParseBodyTolerant } from '@/lib/validation'

export const runtime = 'nodejs'




export const dynamic = 'force-dynamic'

/**
 * Stateless logout
 *
 * Expects:
 * - Authorization: Bearer <accessToken> (optional but revoked if present)
 * - X-Refresh-Token: Bearer <refreshToken> OR JSON body { refreshToken }
 */
export async function POST(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const authMessages = messages?.auth || {}

  try {
    const rateLimitResult = await rateLimitByIp(request, {
      windowMs: 60 * 1000,
      maxRequests: 60,
      message: authMessages.tooManyLogoutAttempts || 'Too many logout attempts. Please try again later.'
    }, 'logout')
    if (rateLimitResult) return rateLimitResult

    const accessToken = parseBearerToken(request)
    const refreshToken = await extractRefreshToken(request).catch(() => null)

    // Revocation is the actual logout primitive — if it fails (e.g. Redis down),
    // tokens remain valid until natural expiry. Surface that to the client so it can retry.
    try {
      await revokePresentedTokens({ accessToken, refreshToken })
    } catch (revokeError) {
      logError('Logout token revocation failed:', revokeError)
      return NextResponse.json(
        { error: authMessages.logoutFailed || 'Logout failed. Please try again.' },
        { status: 503 }
      )
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    logError('Logout error:', error)
    return NextResponse.json(
      { error: authMessages.logoutFailed || 'Logout failed. Please try again.' },
      { status: 503 }
    )
  }
}

async function extractRefreshToken(request: NextRequest): Promise<string | null> {
  let token = request.headers.get('x-refresh-token')
  if (token?.toLowerCase().startsWith('bearer ')) {
    token = token.slice(7)
  }
  if (token) return token

  const parsed = await safeParseBodyTolerant(request, { maxBytes: 16 * 1024 })
  const bodyToken = parsed.success ? parsed.data?.refreshToken : null
  return typeof bodyToken === 'string' && bodyToken ? bodyToken : null
}
