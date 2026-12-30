import { NextRequest, NextResponse } from 'next/server'
import { requireApiAdmin } from '@/lib/auth'
import { testEmailConnection } from '@/lib/email'
import { emailSchema, safeParseBody } from '@/lib/validation'
import { rateLimit } from '@/lib/rate-limit'
import { prisma } from '@/lib/db'
import { decrypt } from '@/lib/encryption'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
export const runtime = 'nodejs'




export const dynamic = 'force-dynamic'

function normalizeSmtpField(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export async function POST(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const settingsMessages = messages?.settings || {}
  const emailMessages = settingsMessages.email || {}

  try {
    // SECURITY: Require admin authentication
    const authResult = await requireApiAdmin(request)
    if (authResult instanceof Response) {
      return authResult
    }

    // Rate-limit test-email sends to prevent email-bombing a target via repeated triggers.
    const rateLimitResult = await rateLimit(request, {
      windowMs: 60 * 1000,
      maxRequests: 5,
      message: emailMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
    }, 'settings-test-email', authResult.id)
    if (rateLimitResult) return rateLimitResult

    const parsedBody = await safeParseBody(request)
    if (!parsedBody.success) return parsedBody.response
    const { testEmail, smtpConfig } = parsedBody.data

    if (!testEmail) {
      return NextResponse.json(
        { error: emailMessages.testEmailAddressRequired || 'Test email address is required' },
        { status: 400 }
      )
    }

    // Validate email format using Zod schema
    const parsed = emailSchema.safeParse(testEmail)
    if (!parsed.success) {
      return NextResponse.json(
        { error: emailMessages.invalidEmailAddressFormat || 'Invalid email address format' },
        { status: 400 }
      )
    }

    // SECURITY: The masked placeholder stands for the stored password, which is only
    // sent to the server and account it was saved for.
    if (smtpConfig?.smtpPassword === '••••••••') {
      const stored = await prisma.settings.findUnique({
        where: { id: 'default' },
        select: { smtpServer: true, smtpUsername: true, smtpPassword: true },
      })
      const sameServer = normalizeSmtpField(smtpConfig.smtpServer).toLowerCase() === normalizeSmtpField(stored?.smtpServer).toLowerCase()
      const sameUsername = normalizeSmtpField(smtpConfig.smtpUsername) === normalizeSmtpField(stored?.smtpUsername)
      if (!sameServer || !sameUsername) {
        return NextResponse.json(
          { error: emailMessages.reenterSmtpPasswordToTest || 'Re-enter the SMTP password to test a different server or username.' },
          { status: 400 }
        )
      }
      smtpConfig.smtpPassword = stored?.smtpPassword ? decrypt(stored.smtpPassword) : null
    }

    // Test email connection and send test email with provided config or saved config
    const result = await testEmailConnection(testEmail, smtpConfig)

    return NextResponse.json(result)
  } catch (error: any) {
    let errorMessage = 'Failed to send test email'

    // Provide generic error messages without exposing config details
    if (error.message?.includes('SMTP settings are not configured')) {
      errorMessage = emailMessages.smtpSettingsNotConfigured || 'SMTP settings are not configured. Please configure email settings first.'
    } else if (error.code === 'EAUTH') {
      errorMessage = emailMessages.smtpAuthenticationFailed || 'Authentication failed. Please check your SMTP credentials.'
    } else if (error.code === 'ECONNECTION' || error.code === 'ETIMEDOUT') {
      errorMessage = emailMessages.couldNotConnectToSmtpServer || 'Could not connect to SMTP server. Please check your settings.'
    }

    return NextResponse.json(
      { error: errorMessage },
      { status: 500 }
    )
  }
}
