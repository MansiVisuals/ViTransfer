import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { enqueueExternalNotification } from '@/lib/external-notifications/enqueueExternalNotification'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { safeParseBodyTolerant } from '@/lib/validation'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const settingsMessages = messages?.settings || {}
  const notificationsMessages = settingsMessages.notifications || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) return authResult

  const rateLimitResult = await rateLimit(
    request,
    {
      windowMs: 60 * 1000,
      maxRequests: 20,
      message: notificationsMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.',
    },
    'settings-notifications-test',
    authResult.id
  )
  if (rateLimitResult) return rateLimitResult

  const { id } = await context.params

  try {
    const destination = await prisma.notificationDestination.findUnique({
      where: { id },
      select: { id: true },
    })
    if (!destination) {
      return NextResponse.json({ error: notificationsMessages.notificationDestinationNotFound || 'Notification destination not found' }, { status: 404 })
    }

    const parsedBody = await safeParseBodyTolerant(request)
    if (!parsedBody.success) return parsedBody.response
    const body = parsedBody.data

  const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : (notificationsMessages.testNotificationTitle || 'ViTransfer Test Notification')
    const message =
      typeof body.message === 'string' && body.message.trim()
        ? body.message.trim()
  : (notificationsMessages.testNotificationBody || 'If you received this, your external notification destination is configured correctly.')

    await enqueueExternalNotification({
      destinationIds: [id],
      eventType: 'TEST',
      title,
      body: message,
      notifyType: 'info',
    })

    return NextResponse.json({ queued: true })
  } catch (error) {
    return NextResponse.json({ error: notificationsMessages.failedToQueueTestNotification || 'Failed to queue test notification' }, { status: 500 })
  }
}

