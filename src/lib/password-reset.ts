import { decrypt, encrypt } from './encryption'

export const PASSWORD_RESET_TOKEN_MINUTES = 30

type PasswordResetPayloadV1 = {
  v: 1
  t: 'password_reset'
  uid: string
  em: string
  exp: number
  iat?: number
}

/** Generate a secure password reset token */
export function generatePasswordResetToken(input: {
  userId: string
  userEmail: string
  expiresInMinutes?: number
}): string {
  const expiresInMinutes = input.expiresInMinutes ?? PASSWORD_RESET_TOKEN_MINUTES
  const iat = Date.now()
  const exp = iat + expiresInMinutes * 60 * 1000

  const payload: PasswordResetPayloadV1 = {
    v: 1,
    t: 'password_reset',
    uid: input.userId,
    em: input.userEmail.toLowerCase().trim(),
    exp,
    iat,
  }

  return encrypt(JSON.stringify(payload))
}

/**
 * Verify a password reset token and return the failure reason.
 * Used by the reset-password route to distinguish expired vs invalid tokens.
 */
export function verifyPasswordResetTokenWithReason(token: string): {
  valid: true
  payload: { userId: string; userEmail: string; issuedAt: number }
} | {
  valid: false
  reason: 'invalid' | 'expired'
} {
  try {
    const decoded = decrypt(token)
    const payload = JSON.parse(decoded) as Partial<PasswordResetPayloadV1>

    // Validate structure
    if (payload.v !== 1 || payload.t !== 'password_reset') return { valid: false, reason: 'invalid' }
    if (typeof payload.uid !== 'string' || payload.uid.length === 0) return { valid: false, reason: 'invalid' }
    if (typeof payload.em !== 'string' || payload.em.length === 0) return { valid: false, reason: 'invalid' }
    if (typeof payload.exp !== 'number') return { valid: false, reason: 'invalid' }

    // Check expiration
    if (Date.now() > payload.exp) return { valid: false, reason: 'expired' }

    return {
      valid: true,
      payload: {
        userId: payload.uid,
        userEmail: payload.em,
        // A token without iat was issued with the default lifetime.
        issuedAt: typeof payload.iat === 'number'
          ? payload.iat
          : payload.exp - PASSWORD_RESET_TOKEN_MINUTES * 60 * 1000,
      },
    }
  } catch {
    return { valid: false, reason: 'invalid' }
  }
}

/** Build password reset URL */
export function buildPasswordResetUrl(appUrl: string, token: string): string {
  const base = appUrl.replace(/\/$/, '')
  return `${base}/reset-password#token=${encodeURIComponent(token)}`
}
