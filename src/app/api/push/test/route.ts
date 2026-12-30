import { NextRequest, NextResponse } from 'next/server'
import { requireApiAdmin } from '@/lib/auth'
import { sendTestNotification } from '@/lib/push-notifications'
import { rateLimit } from '@/lib/rate-limit'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
import { safeParseBody } from '@/lib/validation'


export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/push/test
 * Send a test push notification to a specific subscription
 */
export async function POST(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const webPushMessages = messages?.settings?.webPush || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  // Rate limit: 10 test notifications per minute per admin
  const rateLimitResult = await rateLimit(
    request,
    { windowMs: 60 * 1000, maxRequests: 10, message: webPushMessages.tooManyTestNotifications || 'Too many test notifications. Please wait.' },
    'push-test',
    authResult.id
  )
  if (rateLimitResult) return rateLimitResult

  try {
    const parsedBody = await safeParseBody(request)
    if (!parsedBody.success) return parsedBody.response
    const body = parsedBody.data
    const { subscriptionId } = body ?? {}

    if (!subscriptionId || typeof subscriptionId !== 'string') {
      return NextResponse.json(
        { error: webPushMessages.missingSubscriptionId || 'Missing subscriptionId' },
        { status: 400 }
      )
    }

    const result = await sendTestNotification(subscriptionId, authResult.id)

    if (result.success) {
      return NextResponse.json({ success: true })
    } else {
      return NextResponse.json(
        { error: result.error || webPushMessages.failedToSendTestNotification || 'Failed to send test notification' },
        { status: result.notFound ? 404 : 500 }
      )
    }
  } catch (error) {
    logError('[API] Failed to send test notification:', error)
    return NextResponse.json(
      { error: webPushMessages.failedToSendTestNotification || 'Failed to send test notification' },
      { status: 500 }
    )
  }
}
