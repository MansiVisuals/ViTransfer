import { NextRequest, NextResponse } from 'next/server'
import { generatePasskeyAuthenticationOptions } from '@/lib/passkey'
import { isPasskeyConfigured } from '@/lib/settings'
import { checkRateLimit, rateLimitByIp } from '@/lib/rate-limit'
import { getClientIpAddress } from '@/lib/utils'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'

export const runtime = 'nodejs'




/**
 * Generate PassKey Authentication Options
 *
 * POST /api/auth/passkey/authenticate/options
 *
 * SECURITY:
 * - No authentication required (this is the login endpoint)
 * - Rate limited per IP, and refused while the IP is locked out of login
 * - Generates challenge and stores in Redis (5-min TTL)
 * - Challenge is one-time use (deleted after verification)
 *
 * Returns:
 * - PublicKeyCredentialRequestOptions for browser
 * - sessionId to send back with the verification request
 */
export async function POST(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const authMessages = messages?.auth || {}

  try {
    // Every call stores a challenge in Redis.
    const rateLimitResult = await rateLimitByIp(request, {
      windowMs: 60 * 1000,
      maxRequests: 30,
      message: authMessages.tooManyRequestsTryAgainLater || 'Too many requests. Please try again later.',
    }, 'passkey-auth-options')
    if (rateLimitResult) return rateLimitResult

    const rateLimitCheck = await checkRateLimit(request, 'login', getClientIpAddress(request))
    if (rateLimitCheck.limited) {
      return NextResponse.json(
        {
          error: authMessages.tooManyRequestsTryAgainLater || 'Too many requests. Please try again later.',
          retryAfter: rateLimitCheck.retryAfter,
        },
        {
          status: 429,
          headers: {
            'Retry-After': String(rateLimitCheck.retryAfter || 900),
          },
        }
      )
    }

    const configured = await isPasskeyConfigured()
    if (!configured) {
      return NextResponse.json(
        {
          error: authMessages.passkeyAuthenticationNotConfigured || 'PassKey authentication is not configured.',
        },
        { status: 503 }
      )
    }

    const { options, sessionId } = await generatePasskeyAuthenticationOptions()

    return NextResponse.json({
      options,
      sessionId,
    })
  } catch (error) {
    logError('[PASSKEY] Authentication options error:', error)

    // SECURITY: Never expose internal error details — prevents user enumeration
    return NextResponse.json(
      {
        error: authMessages.failedToGeneratePasskeyAuthenticationOptions || 'Failed to generate PassKey authentication options',
      },
      { status: 500 }
    )
  }
}
