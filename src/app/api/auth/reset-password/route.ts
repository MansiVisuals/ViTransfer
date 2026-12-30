import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { rateLimitByIp } from '@/lib/rate-limit'
import { safeParseBodyTolerant } from '@/lib/validation'
import { verifyPasswordResetTokenWithReason, PASSWORD_RESET_TOKEN_MINUTES } from '@/lib/password-reset'
import { hashPassword, validatePassword } from '@/lib/encryption'
import { invalidateAdminSessions } from '@/lib/session-invalidation'
import { logSecurityEvent } from '@/lib/video-access'
import { getRedis } from '@/lib/redis'
import { getClientIpAddress } from '@/lib/utils'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import crypto from 'crypto'
import { logError, logMessage } from '@/lib/logging'


export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const authMessages = messages?.auth || {}

  const rateLimitResult = await rateLimitByIp(request, {
    windowMs: 15 * 60 * 1000,
    maxRequests: 5,
    message: authMessages.tooManyPasswordResetAttempts || 'Too many password reset attempts. Please try again later.',
  }, 'reset-password')

  if (rateLimitResult) {
    await logSecurityEvent({
      type: 'ADMIN_PASSWORD_RESET_RATE_LIMIT_HIT',
      severity: 'WARNING',
      ipAddress: getClientIpAddress(request),
      details: {
        reason: 'Too many password reset attempts',
      },
    })
    return rateLimitResult
  }

  try {
    const parsed = await safeParseBodyTolerant(request)
    if (!parsed.success) return parsed.response
    const body = parsed.data
    const token = typeof body?.token === 'string' ? body.token.trim() : ''
    const newPassword = typeof body?.password === 'string' ? body.password : ''

    if (!token || token.length === 0) {
      return NextResponse.json(
        { error: authMessages.resetTokenRequired || 'Reset token is required' },
        { status: 400 }
      )
    }

    if (!newPassword || newPassword.length === 0) {
      return NextResponse.json(
        { error: authMessages.newPasswordRequired || 'New password is required' },
        { status: 400 }
      )
    }

    const passwordValidation = validatePassword(newPassword)
    if (!passwordValidation.isValid) {
      return NextResponse.json(
        { error: passwordValidation.errors[0] || 'Invalid password' },
        { status: 400 }
      )
    }

    const tokenResult = verifyPasswordResetTokenWithReason(token)
    if (!tokenResult.valid) {
      const eventType = tokenResult.reason === 'expired'
        ? 'ADMIN_PASSWORD_RESET_TOKEN_EXPIRED'
        : 'ADMIN_PASSWORD_RESET_TOKEN_INVALID'
      await logSecurityEvent({
        type: eventType,
        severity: 'WARNING',
        ipAddress: getClientIpAddress(request),
        details: {
          reason: tokenResult.reason === 'expired' ? 'Token expired' : 'Invalid or malformed token',
        },
      })
      return NextResponse.json(
        { error: authMessages.invalidOrExpiredResetToken || 'Invalid or expired reset token' },
        { status: 400 }
      )
    }
    const payload = tokenResult.payload

    // Atomically mark token as used (single-use enforcement via SETNX)
    const redis = getRedis()
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex')
    const tokenKey = `password_reset_used:${tokenHash}`

    const wasSet = await redis.set(tokenKey, '1', 'EX', 30 * 60, 'NX')
    if (!wasSet) {
      await logSecurityEvent({
        type: 'ADMIN_PASSWORD_RESET_TOKEN_INVALID',
        severity: 'WARNING',
        ipAddress: getClientIpAddress(request),
        details: {
          reason: 'Token already used',
          userId: payload.userId,
        },
      })
      return NextResponse.json(
        { error: authMessages.resetLinkAlreadyUsed || 'This reset link has already been used. Please request a new one.' },
        { status: 400 }
      )
    }

    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: {
        id: true,
        email: true,
        name: true,
      },
    })

    if (!user) {
      return NextResponse.json(
        { error: authMessages.userNotFound || 'User not found' },
        { status: 404 }
      )
    }

    // Verify email matches (extra security)
    if (user.email.toLowerCase() !== payload.userEmail.toLowerCase()) {
      await logSecurityEvent({
        type: 'ADMIN_PASSWORD_RESET_TOKEN_INVALID',
        severity: 'WARNING',
        ipAddress: getClientIpAddress(request),
        details: {
          reason: 'Token email mismatch',
          userId: user.id,
        },
      })
      return NextResponse.json(
        { error: authMessages.invalidResetToken || 'Invalid reset token' },
        { status: 400 }
      )
    }

    // A completed reset ends every reset link issued before it.
    const supersededKey = `password_reset_superseded:${user.id}`
    const supersededAt = Number(await redis.get(supersededKey)) || 0
    if (payload.issuedAt <= supersededAt) {
      await logSecurityEvent({
        type: 'ADMIN_PASSWORD_RESET_TOKEN_INVALID',
        severity: 'WARNING',
        ipAddress: getClientIpAddress(request),
        details: {
          reason: 'Token issued before a completed reset',
          userId: user.id,
        },
      })
      return NextResponse.json(
        { error: authMessages.invalidOrExpiredResetToken || 'Invalid or expired reset token' },
        { status: 400 }
      )
    }

    const hashedPassword = await hashPassword(newPassword)

    await prisma.user.update({
      where: { id: user.id },
      data: { password: hashedPassword },
    })

    // Invalidate all sessions (force re-login everywhere)
    await invalidateAdminSessions(user.id)

    await redis
      .set(supersededKey, Date.now().toString(), 'EX', PASSWORD_RESET_TOKEN_MINUTES * 60)
      .catch((error) => logError('[PASSWORD_RESET] Failed to invalidate older reset links:', error))

    // Log security event (includes email for server-side audit trail)
    await logSecurityEvent({
      type: 'ADMIN_PASSWORD_RESET_COMPLETED',
      severity: 'INFO',
      ipAddress: getClientIpAddress(request),
      details: {
        userId: user.id,
        email: user.email,
      },
    })

    logMessage(`[PASSWORD_RESET] Password reset completed (userId=${user.id})`)

    // Return generic success message (no user-specific information)
    return NextResponse.json({
      success: true,
      message: authMessages.passwordResetCompleted || 'Password has been reset successfully',
    })
  } catch (error) {
    logError('[PASSWORD_RESET] Error:', error)
    return NextResponse.json(
      { error: authMessages.failedToResetPasswordApi || 'Failed to reset password' },
      { status: 500 }
    )
  }
}
