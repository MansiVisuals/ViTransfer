import { NextRequest, NextResponse } from 'next/server'
import { verifyCredentials, issueAdminTokens, hashUserAgent } from '@/lib/auth'
import { checkRateLimit, incrementRateLimit, clearRateLimit, rateLimitByIp } from '@/lib/rate-limit'
import { validateRequest, loginSchema, safeParseBody } from '@/lib/validation'
import { logSecurityEvent } from '@/lib/video-access'
import { getClientIpAddress } from '@/lib/utils'
import { enqueueExternalNotification } from '@/lib/external-notifications/enqueueExternalNotification'
import { getLoginLinkForRequest } from '@/lib/login-link'
import { prisma } from '@/lib/db'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
export const runtime = 'nodejs'




export const dynamic = 'force-dynamic'

export async function POST(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const authMessages = messages?.auth || {}

  try {
    const parsed = await safeParseBody(request)
    if (!parsed.success) return parsed.response
    const body = parsed.data

    // Validate input first to get the email/username
    const validation = validateRequest(loginSchema, body)
    if (!validation.success) {
      // Don't count validation errors as failed login attempts
      // This prevents attackers from triggering rate limit with invalid input
      return NextResponse.json(
        { error: validation.error, details: validation.details },
        { status: 400 }
      )
    }
    
    const { email, password } = validation.data

    // Per-IP ceiling: the per-account lockout below does not bound attempts spread across accounts.
    const ipRateLimit = await rateLimitByIp(request, {
      windowMs: 60 * 1000,
      maxRequests: 30,
      message: authMessages.tooManyRequestsTryAgainLater || 'Too many requests. Please try again later.',
    }, 'login-ip')
    if (ipRateLimit) return ipRateLimit

    // Check rate limit TIED TO THE USERNAME/EMAIL being attempted
    // This prevents brute-force attacks via browser rotation
    const rateLimitCheck = await checkRateLimit(request, 'login', email)
    // Counted before the password is checked, so parallel requests cannot share one attempt.
    const attempt = rateLimitCheck.limited ? null : await incrementRateLimit(request, 'login', email)
    if (!attempt || attempt.exceeded) {
      const ipAddress = getClientIpAddress(request)

      await logSecurityEvent({
        type: 'ADMIN_LOGIN_RATE_LIMIT_HIT',
        severity: 'WARNING',
        ipAddress,
        details: {
          email,
          retryAfter: rateLimitCheck.retryAfter,
        },
        wasBlocked: true,
      })

      return NextResponse.json(
        {
          error: authMessages.tooManyFailedLoginAttempts || 'Too many failed login attempts for this account. Please try again later.',
          retryAfter: rateLimitCheck.retryAfter
        },
        {
          status: 429,
          headers: {
            'Retry-After': String(rateLimitCheck.retryAfter || 900)
          }
        }
      )
    }

    // Verify credentials (supports both username and email)
    const user = await verifyCredentials(email, password)

    if (!user) {
      const { lockedOut } = attempt

      const ipAddress = getClientIpAddress(request)
      await logSecurityEvent({
        type: 'ADMIN_PASSWORD_LOGIN_FAILED',
        severity: 'WARNING',
        ipAddress,
        details: {
          email,
        },
        wasBlocked: false,
      })

      if (lockedOut) {
        // Lockout just triggered — send SECURITY_ALERT (not ADMIN_ACCESS)
        void enqueueExternalNotification({
          eventType: 'SECURITY_ALERT',
          title: authMessages.securityAlertTitle || 'Security Alert',
          body: authMessages.adminLoginLockedOutForEmailAfterTooManyAttempts?.replace('{email}', email)
            || `Admin login locked out for ${email} after too many failed attempts`,
          notifyType: 'failure',
          pushData: {
            email,
            ip: ipAddress,
            title: authMessages.securityAlertTitle || 'Security Alert',
            body: authMessages.adminLoginLockedOutForEmailAfterTooManyAttempts?.replace('{email}', email)
              || `Admin login locked out for ${email} after too many failed attempts`,
          },
        }).catch(() => {})
      } else {
        // Normal failed attempt — send ADMIN_ACCESS warning
        void enqueueExternalNotification({
          eventType: 'ADMIN_ACCESS',
          title: authMessages.failedLoginAttemptTitle || 'Failed Login Attempt',
          body: await (async () => {
            const link = await getLoginLinkForRequest(request)

            return [
              authMessages.someoneTriedToLogInWithEmailViaPassword?.replace('{email}', email)
                || `Someone tried to log in with ${email} via password`,
              link ? `Link: ${link}` : null,
            ]
              .filter(Boolean)
              .join('\n')
          })(),
          notifyType: 'warning',
          pushData: {
            email,
            ip: ipAddress,
            title: authMessages.failedLoginAttemptTitle || 'Failed Login Attempt',
            body: authMessages.someoneTriedToLogInWithEmailViaPassword?.replace('{email}', email)
              || `Someone tried to log in with ${email} via password`,
          },
        }).catch(() => {})
      }

      return NextResponse.json(
        { error: authMessages.invalidUsernameEmailOrPassword || 'Invalid username/email or password' },
        { status: 401 }
      )
    }

    // The password was correct: the attempt counted above is cleared, also when a passkey is required.
    await clearRateLimit(request, 'login', email)

    // SECURITY ENHANCEMENT: Check if user has passkeys configured
    // If passkeys are registered, require their use instead of password
    const passkeyCount = await prisma.passkeyCredential.count({
      where: { userId: user.id },
    })

    if (passkeyCount > 0) {
      const ipAddress = getClientIpAddress(request)
      
      await logSecurityEvent({
        type: 'ADMIN_PASSWORD_LOGIN_BLOCKED_PASSKEY_REQUIRED',
        severity: 'WARNING',
        ipAddress,
        details: {
          userId: user.id,
          email: user.email,
          passkeyCount,
        },
        wasBlocked: true,
      })

      return NextResponse.json(
        { 
          error: authMessages.passkeyRequired || 'Passkey required',
          passkeyRequired: true,
          message: authMessages.passkeyRequiredMessage || 'This account has passkey authentication enabled. Please use your passkey to sign in for enhanced security.',
        },
        { status: 403 }
      )
    }

    const tokens = await issueAdminTokens(user, hashUserAgent(request))

    const ipAddress = getClientIpAddress(request)
    await logSecurityEvent({
      type: 'ADMIN_PASSWORD_LOGIN_SUCCESS',
      severity: 'INFO',
      ipAddress,
      details: {
        userId: user.id,
        email: user.email,
      },
      wasBlocked: false,
    })

    void enqueueExternalNotification({
      eventType: 'ADMIN_ACCESS',
      title: authMessages.adminLogin || 'Admin Login',
      body: authMessages.userLoggedInViaPassword?.replace('{user}', user.name || user.email)
        || `${user.name || user.email} logged in via password`,
      notifyType: 'info',
      pushData: {
        email: user.email,
        ip: ipAddress,
        title: authMessages.adminLogin || 'Admin Login',
        body: authMessages.userLoggedInViaPassword?.replace('{user}', user.name || user.email)
          || `${user.name || user.email} logged in via password`,
      },
    }).catch(() => {})

    return NextResponse.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
      },
      tokens: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        accessExpiresAt: tokens.accessExpiresAt,
        refreshExpiresAt: tokens.refreshExpiresAt,
      },
    })
  } catch (error) {
    logError('[AUTH] Login error:', error)
    return NextResponse.json(
      { error: authMessages.errorOccurredDuringLogin || 'An error occurred during login' },
      { status: 500 }
    )
  }
}
