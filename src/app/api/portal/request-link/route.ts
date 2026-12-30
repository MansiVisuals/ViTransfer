import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { rateLimit, rateLimitByIp } from '@/lib/rate-limit'
import { safeParseBody } from '@/lib/validation'
import { isSmtpConfigured } from '@/lib/settings'
import { getClientIpAddress } from '@/lib/utils'
import { getAppDomain } from '@/lib/url'
import {
  createPortalLinkToken,
  emailHasAnyRecipient,
  hashIpUa,
  sendPortalMagicLinkEmail,
} from '@/lib/portal-link'
import { logSecurityEvent } from '@/lib/video-access'
import { logError } from '@/lib/logging'

export const runtime = 'nodejs'

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export async function POST(request: NextRequest) {
  try {
    const locale = await getConfiguredLocale()
    const messages = await loadLocaleMessages(locale)
    const portalMessages = messages?.portal || {}
    const ipAddress = getClientIpAddress(request)

    const ipLimit = await rateLimitByIp(request, {
      windowMs: 15 * 60 * 1000,
      maxRequests: 5,
      message: portalMessages.tooManyRequests || 'Too many requests. Please try again later.',
    }, 'portal-request-link-ip')
    if (ipLimit) {
      await logSecurityEvent({
        type: 'PORTAL_LINK_RATE_LIMIT_HIT',
        severity: 'WARNING',
        ipAddress,
        details: { scope: 'ip' },
        wasBlocked: true,
      })
      return ipLimit
    }

    const parsed = await safeParseBody(request)
    if (!parsed.success) return parsed.response
    const { email } = parsed.data || {}

    if (!email || typeof email !== 'string' || email.length > 255 || !EMAIL_REGEX.test(email)) {
      return NextResponse.json(
        { error: portalMessages.invalidEmail || 'Invalid email' },
        { status: 400 }
      )
    }

    const normalizedEmail = email.toLowerCase().trim()
    const emailLimit = await rateLimit(request, {
      windowMs: 15 * 60 * 1000,
      maxRequests: 3,
      message: portalMessages.tooManyRequests || 'Too many requests. Please try again later.',
    }, 'portal-request-link-email', normalizedEmail)
    if (emailLimit) {
      await logSecurityEvent({
        type: 'PORTAL_LINK_RATE_LIMIT_HIT',
        severity: 'WARNING',
        ipAddress,
        details: { scope: 'email', email: normalizedEmail },
        wasBlocked: true,
      })
      return emailLimit
    }

    const successResponse = NextResponse.json({
      success: true,
      message: portalMessages.checkInbox || 'If your email is registered, you will receive a sign-in link shortly.',
    })

    if (!(await isSmtpConfigured())) {
      // 503 mirrors share/[token]/send-otp behavior — operator-visible signal that
      // the email pipeline is down. Same response for matched and unmatched users.
      return NextResponse.json(
        { error: portalMessages.emailServiceUnavailable || 'Email service not configured.' },
        { status: 503 }
      )
    }

    const startTime = Date.now()

    const isRecipient = await emailHasAnyRecipient(normalizedEmail)
    if (!isRecipient) {
      await logSecurityEvent({
        type: 'UNAUTHORIZED_PORTAL_REQUEST',
        severity: 'WARNING',
        ipAddress,
        details: { attemptedEmail: normalizedEmail },
        wasBlocked: false,
      })
    } else {
      const ua = request.headers.get('user-agent') || ''
      // The link is built from the configured domain only: request headers are
      // set by the caller and would let them point the link at another host.
      const baseUrl = await getAppDomain()

      if (!baseUrl) {
        logError('[PORTAL] Sign-in link not sent: no domain is configured in Settings')
      } else {
        const { ipHash, uaHash } = hashIpUa(ipAddress, ua)

        const linkToken = await createPortalLinkToken({
          email: normalizedEmail,
          ipHash,
          uaHash,
        })

        const magicLinkUrl = `${baseUrl}/api/portal/verify?t=${encodeURIComponent(linkToken)}`

        // Not awaited, and a failed send is only logged: the response must not show
        // whether the address is a recipient or how long the mail server takes.
        void sendPortalMagicLinkEmail({
          email: normalizedEmail,
          magicLinkUrl,
        }).then(
          () => logSecurityEvent({
            type: 'PORTAL_LINK_SENT',
            severity: 'INFO',
            ipAddress,
            details: { email: normalizedEmail },
            wasBlocked: false,
          }),
          (error) => logError('[PORTAL] Failed to send magic-link email:', error)
        )
      }
    }

    // Recipients and non-recipients answer after the same randomised delay.
    const minDelay = 800
    const maxDelay = 2000
    const target = crypto.randomInt(minDelay, maxDelay + 1)
    const elapsed = Date.now() - startTime
    if (elapsed < target) {
      await new Promise((r) => setTimeout(r, target - elapsed))
    }

    return successResponse
  } catch (error) {
    logError('[PORTAL] request-link error:', error)
    return NextResponse.json(
      { error: 'Failed to process request' },
      { status: 500 }
    )
  }
}
