import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { verifyOTP } from '@/lib/otp'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logSecurityEvent } from '@/lib/video-access'
import { getClientIpAddress } from '@/lib/utils'
import { getMaxAuthAttempts } from '@/lib/settings'
import { getRedis } from '@/lib/redis'
import { rateLimitByIp, consumeAttemptSlot } from '@/lib/rate-limit'
import { signShareToken, verifyShareToken } from '@/lib/auth'
import { getShareTokenTtlSeconds } from '@/lib/settings'
import { trackSharePageAccess, readAnalyticsConsent } from '@/lib/share-access-tracking'
import { enqueueExternalNotification } from '@/lib/external-notifications/enqueueExternalNotification'
import { safeParseBody } from '@/lib/validation'
import crypto from 'crypto'
import { logError } from '@/lib/logging'

export const runtime = 'nodejs'




const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000

function getIdentifier(request: NextRequest, token: string, email: string): string{
  const ip = getClientIpAddress(request)

  const hash = crypto
    .createHash('sha256')
    .update(`${ip}:${token}:${email}`)
    .digest('hex')
    .slice(0, 16)

  return `ratelimit:share-verify-otp-failed:${token}:${hash}`
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  try {
    const configuredLocale = await getConfiguredLocale()
    const messages = await loadLocaleMessages(configuredLocale)
  const shareMessages = messages?.share || {}
  const notificationsText = messages?.notificationsText || {}

    const { token } = await params

    const ipRateLimitResult = await rateLimitByIp(request, {
      windowMs: RATE_LIMIT_WINDOW_MS,
      maxRequests: 30,
      message: shareMessages.tooManyRequests || 'Too many requests. Please try again later.'
    }, 'share-verify-otp-ip')
    if (ipRateLimitResult) return ipRateLimitResult

    const parsed = await safeParseBody(request)
    if (!parsed.success) return parsed.response
    const { email, code } = parsed.data

    if (!email || typeof email !== 'string') {
      return NextResponse.json(
        { error: shareMessages.emailRequired || 'Email is required' },
        { status: 400 }
      )
    }

    if (!code || typeof code !== 'string') {
      return NextResponse.json(
        { error: shareMessages.verificationCodeRequired || 'Verification code is required' },
        { status: 400 }
      )
    }

    // SECURITY: Validate input lengths to prevent DoS
    if (email.length > 255) {
      return NextResponse.json(
        { error: shareMessages.invalidEmail || 'Invalid email' },
        { status: 400 }
      )
    }

    if (code.length > 10) {
      return NextResponse.json(
        { error: shareMessages.invalidCode || 'Invalid code' },
        { status: 400 }
      )
    }

    if (!/^\d+$/.test(code.trim())) {
      return NextResponse.json(
        { error: shareMessages.invalidCode || 'Invalid code' },
        { status: 400 }
      )
    }

    const MAX_FAILED_ATTEMPTS = await getMaxAuthAttempts()

    const redisClient = getRedis()
    const rateLimitKey = getIdentifier(request, token, email.toLowerCase().trim())

    const lockedOutResponse = async (lockout: { retryAfter: number; count: number }) => {
      await logSecurityEvent({
        type: 'OTP_RATE_LIMIT_HIT',
        severity: 'WARNING',
        ipAddress: getClientIpAddress(request),
        details: {
          shareToken: token,
          email,
          failedAttempts: lockout.count,
          retryAfter: lockout.retryAfter,
        },
        wasBlocked: true,
      })

      return NextResponse.json(
        { error: shareMessages.tooManyFailedAttempts || 'Too many failed attempts. Please try again later.', retryAfter: lockout.retryAfter },
        { status: 429, headers: { 'Retry-After': String(lockout.retryAfter) } }
      )
    }

    const lockoutData = await redisClient.get(rateLimitKey)
    if (lockoutData) {
      const { count, lockoutUntil } = JSON.parse(lockoutData)
      const now = Date.now()

      if (lockoutUntil && lockoutUntil > now) {
        return lockedOutResponse({ retryAfter: Math.ceil((lockoutUntil - now) / 1000), count })
      }
    }

    const project = await prisma.project.findUnique({
      where: { slug: token },
      select: {
        id: true,
        title: true,
        authMode: true,
        status: true,
      },
    })

    if (!project || project.status === 'ARCHIVED') {
      return NextResponse.json(
  { error: shareMessages.accessDenied || 'Access denied' },
        { status: 403 }
      )
    }

    if (project.authMode !== 'OTP' && project.authMode !== 'BOTH') {
      return NextResponse.json(
        { error: shareMessages.otpNotEnabled || 'OTP authentication not enabled for this project' },
        { status: 403 }
      )
    }

    // Each attempt takes its slot before the code is checked, so concurrent
    // requests cannot all be checked against one remaining attempt.
    const attempt = await consumeAttemptSlot(rateLimitKey, MAX_FAILED_ATTEMPTS, RATE_LIMIT_WINDOW_MS)
    if (!attempt.granted) {
      return lockedOutResponse(attempt)
    }

    // Verify OTP directly — no recipient pre-check.
    // verifyOTP looks up (projectId, emailHash) in Redis; if the email isn't a recipient,
    // no OTP entry exists and verifyOTP returns the same generic 'Invalid or expired code'
    // with no side effects. Skipping the pre-check eliminates the timing oracle that
    // distinguished "non-recipient" (instant) from "recipient" (Redis round-trip).
    const result = await verifyOTP(email, project.id, code)

    if (!result.success) {
      const count = attempt.count

      const ipAddress = getClientIpAddress(request)
      await logSecurityEvent({
        type: 'OTP_VERIFICATION_FAILED',
        severity: count >= MAX_FAILED_ATTEMPTS ? 'CRITICAL' : 'WARNING',
        projectId: project.id,
        ipAddress,
        details: {
          shareToken: token,
          email,
          error: result.error,
          failedAttempts: count,
          attemptsLeft: result.attemptsLeft,
        },
        wasBlocked: count >= MAX_FAILED_ATTEMPTS,
      })

      // Lockout just triggered — send SECURITY_ALERT
      if (count >= MAX_FAILED_ATTEMPTS) {
        void enqueueExternalNotification({
          eventType: 'SECURITY_ALERT',
          title: notificationsText.securityAlertTitle || 'Security Alert',
          body: (shareMessages.otpVerificationLockoutBody || 'OTP verification locked out on {projectTitle} for {email}')
            .replace('{projectTitle}', project.title)
            .replace('{email}', email),
          notifyType: 'failure',
          pushData: {
            projectTitle: project.title,
            projectId: project.id,
            email,
            title: notificationsText.securityAlertTitle || 'Security Alert',
            body: (shareMessages.otpVerificationLockoutBody || 'OTP verification locked out on {projectTitle} for {email}')
              .replace('{projectTitle}', project.title)
              .replace('{email}', email),
          },
        }).catch((notificationError) => {
          logError('[SHARE VERIFY OTP] Failed to enqueue external lockout notification:', notificationError)
        })
      }

      // SECURITY: Return same generic error as non-recipient to prevent enumeration
      // Don't reveal specific details like attempts remaining
      return NextResponse.json(
        {
          error: shareMessages.invalidCode || 'Invalid or expired code',
        },
        { status: 403 }
      )
    }

    await redisClient.del(rateLimitKey)

    // Get recipient ID for token (secure: only UUID, no PII in token)
    const recipient = await prisma.projectRecipient.findFirst({
      where: {
        projectId: project.id,
        email: { equals: email.toLowerCase().trim(), mode: 'insensitive' }
      },
      select: { id: true }
    })

    const shareTokenTtl = await getShareTokenTtlSeconds()
    const shareToken = signShareToken({
      shareId: token,
      projectId: project.id,
      permissions: ['view', 'comment', 'download'],
      guest: false,
      recipientId: recipient?.id,
      ttlSeconds: shareTokenTtl,
    })

    const ipAddress = getClientIpAddress(request)
    await logSecurityEvent({
      type: 'OTP_VERIFICATION_SUCCESS',
      severity: 'INFO',
      projectId: project.id,
      ipAddress,
      details: {
        shareToken: token,
        email,
      },
      wasBlocked: false,
    })

    // Track share page access for analytics (GDPR: respect consent header)
    const shareTokenPayload = await verifyShareToken(shareToken)
    if (shareTokenPayload?.sessionId) {
      await trackSharePageAccess({
        projectId: project.id,
        accessMethod: 'OTP',
        email: email.toLowerCase().trim(),
        sessionId: shareTokenPayload.sessionId,
        request,
        analyticsConsent: readAnalyticsConsent(request),
      })
    }

    return NextResponse.json({ success: true, shareToken })
  } catch (error) {
    logError('Error verifying OTP:', error)
    const locale = await getConfiguredLocale().catch(() => 'en')
    const messages = await loadLocaleMessages(locale).catch(() => null)
    const shareMessages = messages?.share || {}
    return NextResponse.json(
      { error: shareMessages.failedToSendCodeShort || 'Failed to verify code' },
      { status: 500 }
    )
  }
}
