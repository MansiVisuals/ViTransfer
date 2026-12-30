import crypto from 'crypto'
import { prisma } from './db'
import { renderUnsubscribeSection, sendEmail, getEmailSettings, renderEmailShell, getEmailBrand, processTemplateContent } from './email'
import { getRedis } from './redis'
import { loadLocaleMessages } from '@/i18n/locale'
import { getEmailTemplate, replacePlaceholders } from './email-template-system'
import { logError } from './logging'
import { getMaxAuthAttempts } from './settings'

const OTP_LENGTH = 6
const OTP_EXPIRY_MINUTES = 10
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000 // 15 minutes

/**
 * Hash email for Redis key (no PII exposure in keys)
 */
function hashEmail(email: string): string {
  return crypto
    .createHash('sha256')
    .update(email.toLowerCase().trim())
    .digest('hex')
    .slice(0, 16)
}

// Wrong guesses per stored code, kept outside the code's JSON so each attempt is one INCR.
function otpAttemptsKey(projectId: string, emailHash: string): string {
  return `otp:attempts:${projectId}:${emailHash}`
}

/**
 * Generate a secure 6-digit OTP code
 */
export function generateOTP(): string {
  // Use crypto.randomInt for cryptographically secure random numbers
  const min = Math.pow(10, OTP_LENGTH - 1)
  const max = Math.pow(10, OTP_LENGTH) - 1
  return crypto.randomInt(min, max + 1).toString()
}

/**
 * Verify that email belongs to project recipients
 */
export async function verifyRecipientEmail(
  email: string,
  projectId: string
): Promise<boolean> {
  const normalizedEmail = email.toLowerCase().trim()

  const recipient = await prisma.projectRecipient.findFirst({
    where: {
      projectId,
      email: {
        equals: normalizedEmail,
        mode: 'insensitive',
      },
    },
  })

  return !!recipient
}

// Fixed-window counter for code requests, taken in one step so concurrent requests
// cannot share a slot. ARGV: now, windowMs, maxRequests, ttl. Returns [limited, retryAfter].
const OTP_REQUEST_SLOT_SCRIPT = `
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local maxRequests = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])

local data = redis.call('GET', KEYS[1])
local entry = nil
if data then
  local ok, decoded = pcall(cjson.decode, data)
  if ok and type(decoded) == 'table' then entry = decoded end
end

if entry and type(entry.firstAttempt) == 'number' and now - entry.firstAttempt <= windowMs then
  local count = tonumber(entry.count) or 0
  if count >= maxRequests then
    return {1, math.ceil((entry.firstAttempt + windowMs - now) / 1000)}
  end
  redis.call('SETEX', KEYS[1], ttl, cjson.encode({count = count + 1, firstAttempt = entry.firstAttempt}))
  return {0, 0}
end

redis.call('SETEX', KEYS[1], ttl, cjson.encode({count = 1, firstAttempt = now}))
return {0, 0}
`

/**
 * Count one OTP request for this email and project and report whether it is over the limit.
 * Called for every request, whether or not the email is a recipient, so the limit
 * cannot be used to tell the two apart.
 * Uses global SecuritySettings.passwordAttempts for max requests
 */
export async function consumeOTPRequestSlot(
  email: string,
  projectId: string
): Promise<{ limited: boolean; retryAfter?: number }> {
  const redis = getRedis()
  const emailHash = hashEmail(email)
  const rateLimitKey = `otp:ratelimit:${projectId}:${emailHash}`

  const maxOtpRequests = await getMaxAuthAttempts()

  const [limited, retryAfter] = (await redis.eval(
    OTP_REQUEST_SLOT_SCRIPT,
    1,
    rateLimitKey,
    String(Date.now()),
    String(RATE_LIMIT_WINDOW_MS),
    String(maxOtpRequests),
    String(Math.ceil(RATE_LIMIT_WINDOW_MS / 1000)),
  )) as [number, number]

  return limited === 1 ? { limited: true, retryAfter } : { limited: false }
}

/**
 * Store OTP in Redis
 */
export async function storeOTP(
  email: string,
  projectId: string,
  code: string
): Promise<void> {
  const redis = getRedis()
  const emailHash = hashEmail(email)
  const otpKey = `otp:${projectId}:${emailHash}`

  const otpData = {
    code,
    email: email.toLowerCase().trim(),
    attempts: 0,
    createdAt: Date.now(),
  }

  const ttlSeconds = OTP_EXPIRY_MINUTES * 60
  await redis.setex(otpKey, ttlSeconds, JSON.stringify(otpData))
  await redis.del(otpAttemptsKey(projectId, emailHash))
}

/**
 * Send OTP email to recipient
 */
export async function sendOTPEmail(
  email: string,
  projectTitle: string,
  code: string,
  unsubscribeUrl?: string,
  locale: string = 'en'
): Promise<void> {
  const settings = await getEmailSettings()
  const companyName = settings.companyName || 'ViTransfer'
  const brand = getEmailBrand(settings.accentColor)
  const messages = await loadLocaleMessages(locale)
  const otpMessages = messages?.shareOtpEmail || {}

  const template = await getEmailTemplate('OTP_VERIFICATION', locale)
  const unsubscribeSection = unsubscribeUrl ? renderUnsubscribeSection(unsubscribeUrl, brand, messages?.email) : ''

  const placeholderValues: Record<string, string> = {
    '{{RECIPIENT_NAME}}': 'there',
    '{{PROJECT_TITLE}}': projectTitle,
    '{{OTP_CODE}}': code,
    '{{EXPIRY_MINUTES}}': String(OTP_EXPIRY_MINUTES),
    '{{UNSUBSCRIBE_SECTION}}': unsubscribeSection,
    '{{COMPANY_NAME}}': companyName,
  }

  const subject = replacePlaceholders(template.subject, placeholderValues)
  const bodyContent = processTemplateContent(template.bodyContent, placeholderValues, brand)

  const title = otpMessages.title || 'Verification Code'
  const preheader = (otpMessages.preheader || 'Your verification code for {projectTitle}')
    .replace('{projectTitle}', projectTitle)
  const expiry = (otpMessages.expiry || 'This code will expire in {minutes} minutes.')
    .replace('{minutes}', String(OTP_EXPIRY_MINUTES))
  const textSubject = (otpMessages.subject || 'Your verification code for {projectTitle}')
    .replace('{projectTitle}', projectTitle)
  const textIgnoreNotice = otpMessages.textIgnoreNotice || "If you didn't request this code, you can safely ignore this email."
  const textIntro = (otpMessages.textIntro || 'Your verification code for {projectTitle} is:')
    .replace('{projectTitle}', projectTitle)

  const html = renderEmailShell({
    companyName,
    title,
    preheader,
    brand,
    bodyContent,
  })

  const text = `
${textSubject}

${textIntro}

${code}

${expiry}

${textIgnoreNotice}
  `.trim()

  await sendEmail({
    to: email,
    subject,
    html,
    text,
  })
}

/**
 * Verify OTP code
 * Returns { success: true } or { success: false, error: string, attemptsLeft?: number }
 * Uses global SecuritySettings.passwordAttempts for max attempts
 */
export async function verifyOTP(
  email: string,
  projectId: string,
  code: string
): Promise<{
  success: boolean
  error?: string
  attemptsLeft?: number
}> {
  const redis = getRedis()
  const emailHash = hashEmail(email)
  const otpKey = `otp:${projectId}:${emailHash}`

  // Get max attempts from security settings
  const maxAttempts = await getMaxAuthAttempts()
  const data = await redis.get(otpKey)

  if (!data) {
    return {
      success: false,
      error: 'Invalid or expired code',
    }
  }

  let otpData
  try {
    otpData = JSON.parse(data)
  } catch (error) {
    logError('Failed to parse OTP data:', error)
    await redis.del(otpKey)
    return {
      success: false,
      error: 'Invalid or expired code',
    }
  }

  if (otpData.email.toLowerCase() !== email.toLowerCase().trim()) {
    return {
      success: false,
      error: 'Invalid or expired code',
    }
  }

  // Each attempt is counted before the code is compared, so concurrent guesses
  // cannot all be checked against one remaining attempt.
  const attemptsKey = otpAttemptsKey(projectId, emailHash)
  const counted = await redis.incr(attemptsKey)
  if (counted === 1) {
    await redis.expire(attemptsKey, OTP_EXPIRY_MINUTES * 60)
  }
  const attempt = (Number(otpData.attempts) || 0) + counted

  if (attempt > maxAttempts) {
    await redis.del(otpKey, attemptsKey)
    return {
      success: false,
      error: 'Too many incorrect attempts. Please request a new code.',
    }
  }

  const isValid = constantTimeCompare(code.trim(), otpData.code)

  if (!isValid) {
    const attemptsLeft = maxAttempts - attempt

    if (attemptsLeft > 0) {
      return {
        success: false,
        error: 'Incorrect code',
        attemptsLeft,
      }
    }

    await redis.del(otpKey, attemptsKey)
    return {
      success: false,
      error: 'Too many incorrect attempts. Please request a new code.',
    }
  }

  // Success - delete OTP (one-time use)
  await redis.del(otpKey, attemptsKey)

  return { success: true }
}

/**
 * Constant-time string comparison to prevent timing attacks
 */
function constantTimeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')

  // If lengths differ, still compare dummy buffers to maintain constant time
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(Buffer.alloc(32), Buffer.alloc(32))
    return false
  }

  return crypto.timingSafeEqual(bufA, bufB)
}
