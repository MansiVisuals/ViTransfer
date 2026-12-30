import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { prisma } from '@/lib/db'
import { rateLimit, rateLimitByIp } from '@/lib/rate-limit'
import { isSmtpConfigured } from '@/lib/settings'
import { safeParseBodyTolerant } from '@/lib/validation'
import { generatePasswordResetToken, buildPasswordResetUrl } from '@/lib/password-reset'
import { sendPasswordResetEmail } from '@/lib/email'
import { logSecurityEvent } from '@/lib/video-access'
import { getAppDomain } from '@/lib/url'
import { getClientIpAddress } from '@/lib/utils'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError, logMessage } from '@/lib/logging'


export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MIN_RESPONSE_DELAY_MS = 800
const MAX_RESPONSE_DELAY_MS = 2000

// Known and unknown accounts answer after the same randomised delay.
async function waitForResponseDelay(startTime: number): Promise<void> {
  const target = crypto.randomInt(MIN_RESPONSE_DELAY_MS, MAX_RESPONSE_DELAY_MS + 1)
  const elapsed = Date.now() - startTime
  if (elapsed < target) {
    await new Promise((resolve) => setTimeout(resolve, target - elapsed))
  }
}

/**
 * POST /api/auth/forgot-password
 * SECURITY: Always returns success to prevent email enumeration.
 */
export async function POST(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const authMessages = messages?.auth || {}

  const rateLimitResult = await rateLimitByIp(request, {
    windowMs: 15 * 60 * 1000,
    maxRequests: 3,
    message: authMessages.tooManyPasswordResetRequests || 'Too many password reset requests. Please try again later.',
  }, 'forgot-password')

  if (rateLimitResult) {
    await logSecurityEvent({
      type: 'ADMIN_PASSWORD_RESET_RATE_LIMIT_HIT',
      severity: 'WARNING',
      ipAddress: getClientIpAddress(request),
      details: {
        reason: 'Too many password reset requests',
      },
    })
    return rateLimitResult
  }

  try {
    const parsed = await safeParseBodyTolerant(request)
    if (!parsed.success) return parsed.response
    const body = parsed.data
    const email = typeof body?.email === 'string' ? body.email.trim() : ''

    // Always return success to prevent email enumeration
    const successResponse = NextResponse.json({
      success: true,
      message: authMessages.passwordResetEmailSentGeneric || 'If an account exists with this email, you will receive password reset instructions.',
    })

    if (!email || email.length === 0) {
      return successResponse
    }

    // Per-email rate limit: prevents flooding one victim's inbox by rotating IPs
    const emailRateLimitResult = await rateLimit(request, {
      windowMs: 15 * 60 * 1000,
      maxRequests: 3,
      message: authMessages.tooManyPasswordResetRequests || 'Too many password reset requests. Please try again later.',
    }, 'forgot-password-email', email.toLowerCase())

    if (emailRateLimitResult) {
      await logSecurityEvent({
        type: 'ADMIN_PASSWORD_RESET_RATE_LIMIT_HIT',
        severity: 'WARNING',
        ipAddress: getClientIpAddress(request),
        details: {
          reason: 'Too many password reset requests for this email',
          email,
        },
      })
      // Return generic success so attackers can't tell which emails are being targeted
      return successResponse
    }

    const startTime = Date.now()

    // The case-insensitive match treats %, _ and a backslash as pattern characters,
    // so rows are compared again and an input with a backslash matches nothing.
    const typed = email.toLowerCase()
    const candidates = email.includes('\\')
      ? []
      : await prisma.user.findMany({
          where: {
            OR: [
              { email: { equals: email, mode: 'insensitive' } },
              { username: { equals: email, mode: 'insensitive' } },
            ],
          },
          select: {
            id: true,
            email: true,
            username: true,
            name: true,
          },
          orderBy: { createdAt: 'asc' },
        })
    const user = candidates.find(
      (candidate) => candidate.email.toLowerCase() === typed || candidate.username?.toLowerCase() === typed
    )

    if (!user) {
      await logSecurityEvent({
        type: 'ADMIN_PASSWORD_RESET_UNKNOWN_EMAIL',
        severity: 'INFO',
        ipAddress: getClientIpAddress(request),
        details: {
          email,
        },
      })
      await waitForResponseDelay(startTime)
      return successResponse
    }

    const smtpConfigured = await isSmtpConfigured()

    // Log the reset request
    await logSecurityEvent({
      type: 'ADMIN_PASSWORD_RESET_REQUESTED',
      severity: 'INFO',
      ipAddress: getClientIpAddress(request),
      details: {
        userId: user.id,
        email: user.email,
      },
    })

    const token = generatePasswordResetToken({
      userId: user.id,
      userEmail: user.email,
    })

    // Build reset URL from configured app domain only (prevents host-header poisoning)
    const appUrl = await getAppDomain()
    if (!appUrl) {
      await logSecurityEvent({
        type: 'ADMIN_PASSWORD_RESET_EMAIL_FAILED',
        severity: 'WARNING',
        ipAddress: getClientIpAddress(request),
        details: {
          userId: user.id,
          email: user.email,
          reason: 'App domain not configured',
        },
      })
      await waitForResponseDelay(startTime)
      return successResponse
    }
    const resetUrl = buildPasswordResetUrl(appUrl, token)

    if (smtpConfigured) {
      const ipAddress = getClientIpAddress(request)

      // Not awaited: the response must not depend on how long the mail server takes.
      void sendPasswordResetEmail({
        adminEmail: user.email,
        adminName: user.name || 'Admin',
        resetUrl,
      }).then(
        () => logSecurityEvent({
          type: 'ADMIN_PASSWORD_RESET_EMAIL_SENT',
          severity: 'INFO',
          ipAddress,
          details: {
            userId: user.id,
            email: user.email,
          },
        }),
        (emailError) => {
          logError(`[PASSWORD_RESET] Email send error for userId ${user.id}`, emailError)
          return logSecurityEvent({
            type: 'ADMIN_PASSWORD_RESET_EMAIL_FAILED',
            severity: 'WARNING',
            ipAddress,
            details: {
              userId: user.id,
              email: user.email,
              error: emailError instanceof Error ? emailError.message : 'Unknown error',
            },
          })
        }
      )
    } else {
      logMessage(`[PASSWORD_RESET] SMTP not configured, reset token generated but email not sent (userId=${user.id})`)
      await logSecurityEvent({
        type: 'ADMIN_PASSWORD_RESET_EMAIL_FAILED',
        severity: 'WARNING',
        ipAddress: getClientIpAddress(request),
        details: {
          userId: user.id,
          email: user.email,
          reason: 'SMTP not configured',
        },
      })
    }

    await waitForResponseDelay(startTime)
    return successResponse
  } catch (error) {
    logError('[PASSWORD_RESET] Error:', error)
    return NextResponse.json({
      success: true,
      message: authMessages.passwordResetEmailSentGeneric || 'If an account exists with this email, you will receive password reset instructions.',
    })
  }
}
