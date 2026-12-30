import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { getRecipientLocale } from '@/lib/email'
import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import {

  generateOTP,
  verifyRecipientEmail,
  consumeOTPRequestSlot,
  storeOTP,
  sendOTPEmail,

} from '@/lib/otp'
import { logSecurityEvent } from '@/lib/video-access'
import { getClientIpAddress } from '@/lib/utils'
import { rateLimitByIp } from '@/lib/rate-limit'
import { enqueueExternalNotification } from '@/lib/external-notifications/enqueueExternalNotification'
import { isSmtpConfigured } from '@/lib/settings'
import { getAppUrl } from '@/lib/url'
import { buildUnsubscribeUrl, generateRecipientUnsubscribeToken } from '@/lib/unsubscribe'
import { safeParseBody } from '@/lib/validation'
import crypto from 'crypto'
import { logError } from '@/lib/logging'

export const runtime = 'nodejs'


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

    // Per address; the per-recipient limit below is the strict one
    const ipRateLimitResult = await rateLimitByIp(request, {
      windowMs: 15 * 60 * 1000,
      maxRequests: 30,
      message: shareMessages.tooManyRequests || 'Too many requests. Please try again later.'
    }, 'share-send-otp-ip')
    if (ipRateLimitResult) return ipRateLimitResult

    const parsed = await safeParseBody(request)
    if (!parsed.success) return parsed.response
    const { email } = parsed.data

    if (!email || typeof email !== 'string') {
      return NextResponse.json(
  { error: shareMessages.emailRequired || 'Email is required' },
        { status: 400 }
      )
    }

    // SECURITY: Validate email length to prevent DoS
    if (email.length > 255) {
      return NextResponse.json(
  { error: shareMessages.invalidEmail || 'Invalid email' },
        { status: 400 }
      )
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (!emailRegex.test(email)) {
      return NextResponse.json(
  { error: shareMessages.invalidEmail || 'Invalid email format' },
        { status: 400 }
      )
    }

    const smtpConfigured = await isSmtpConfigured()
    if (!smtpConfigured) {
      return NextResponse.json(
  { error: shareMessages.emailServiceUnavailable || 'Email service not configured. Please contact the administrator.' },
        { status: 503 }
      )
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

    // SECURITY: The limit counts every request before the recipient check, so it
    // cannot be used to tell a recipient from a stranger.
    const rateLimitCheck = await consumeOTPRequestSlot(email, project.id)
    if (rateLimitCheck.limited) {
      // SECURITY: Return generic message to prevent enumeration via rate limit
      const ipAddress = getClientIpAddress(request)
      await logSecurityEvent({
        type: 'OTP_RATE_LIMIT_HIT',
        severity: 'WARNING',
        projectId: project.id,
        ipAddress,
        details: {
          shareToken: token,
          email,
          retryAfter: rateLimitCheck.retryAfter,
        },
        wasBlocked: true,
      })

      return NextResponse.json(
        {
          error: shareMessages.tooManyRequests || 'Too many requests. Please try again later.',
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

    // SECURITY: Both outcomes answer with the same body after the same randomized
    // delay, so neither timing nor a delivery failure reveals whether the email is a recipient.
    const startTime = Date.now()
    const responseDelay = crypto.randomInt(800, 2001)
    const respondUniformly = async () => {
      const elapsed = Date.now() - startTime
      if (elapsed < responseDelay) {
        await new Promise(resolve => setTimeout(resolve, responseDelay - elapsed))
      }

      return NextResponse.json({
        success: true,
        message: shareMessages.otpRequestSubmitted || 'If your email is registered for this project, you will receive a verification code shortly',
      })
    }

    // Verify email is a project recipient (after rate limit check)
    const isRecipient = await verifyRecipientEmail(email, project.id)
    if (!isRecipient) {
      // SECURITY: Don't reveal if email is valid - return success to prevent enumeration
      const ipAddress = getClientIpAddress(request)
      await logSecurityEvent({
        type: 'UNAUTHORIZED_OTP_REQUEST',
        severity: 'WARNING',
        projectId: project.id,
        ipAddress,
        details: {
          shareToken: token,
          attemptedEmail: email,
        },
        wasBlocked: false,
      })

      void enqueueExternalNotification({
        eventType: 'SHARE_ACCESS',
        title: (shareMessages.unauthorizedOtpRequestTitle || 'Unauthorized Access Attempt: {projectTitle}').replace('{projectTitle}', project.title),
        body: await (async () => {
          const baseUrl = await getAppUrl(request).catch(() => '')
          const link = baseUrl ? `${baseUrl}/share/${token}` : null
          const requestBody = (shareMessages.unauthorizedOtpRequestBody || '{email} requested access but is not a registered recipient')
            .replace('{email}', email)

          return [
            requestBody,
            (notificationsText.method || 'Method: {method}').replace('{method}', shareMessages.otpMethod || 'OTP'),
            link ? (notificationsText.link || 'Link: {url}').replace('{url}', link) : null,
          ]
            .filter(Boolean)
            .join('\n')
        })(),
        notifyType: 'warning',
        pushData: {
          projectTitle: project.title,
          projectId: project.id,
          email,
          title: (shareMessages.unauthorizedOtpRequestTitle || 'Unauthorized Access Attempt: {projectTitle}').replace('{projectTitle}', project.title),
          body: (shareMessages.unauthorizedOtpRequestBody || '{email} requested access but is not a registered recipient').replace('{email}', email),
        },
      }).catch(() => {})

      // Return success without actually sending OTP
      return respondUniformly()
    }

    const code = generateOTP()

    await storeOTP(email, project.id, code)

    const recipient = await prisma.projectRecipient.findFirst({
      where: {
        projectId: project.id,
        email: { equals: email, mode: 'insensitive' },
      },
      select: { id: true, email: true },
    })

    let unsubscribeUrl: string | undefined
    if (recipient?.email) {
      try {
        const token = generateRecipientUnsubscribeToken({
          recipientId: recipient.id,
          projectId: project.id,
          recipientEmail: recipient.email,
        })
        const appUrl = await getAppUrl(request).catch(() => '')
        if (appUrl) {
          unsubscribeUrl = buildUnsubscribeUrl(appUrl, token)
        }
      } catch {
        unsubscribeUrl = undefined
      }
    }

    // Not awaited: delivery runs past the response so its duration and outcome stay invisible.
    const ipAddress = getClientIpAddress(request)
    void (async () => {
      try {
        const recipientLocale = await getRecipientLocale(email)
        await sendOTPEmail(email, project.title, code, unsubscribeUrl, recipientLocale)
        await logSecurityEvent({
          type: 'OTP_SENT',
          severity: 'INFO',
          projectId: project.id,
          ipAddress,
          details: {
            shareToken: token,
            email,
          },
          wasBlocked: false,
        })
      } catch (error) {
        logError('Error sending OTP email:', error)
      }
    })()

    return respondUniformly()
  } catch (error) {
    logError('Error sending OTP:', error)
    const locale = await getConfiguredLocale().catch(() => 'en')
    const messages = await loadLocaleMessages(locale).catch(() => null)
    const shareMessages = messages?.share || {}
    return NextResponse.json(
      { error: shareMessages.failedToSendCodeShort || 'Failed to send verification code' },
      { status: 500 }
    )
  }
}
