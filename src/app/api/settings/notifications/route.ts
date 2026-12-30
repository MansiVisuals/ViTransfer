import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { encrypt } from '@/lib/encryption'
import { NOTIFICATION_EVENT_TYPES } from '@/lib/external-notifications/constants'
import { createNotificationDestinationSchema, safeParseBodyTolerant } from '@/lib/validation'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'


export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function buildSubscriptions(input?: Record<string, boolean> | null) {
  const enabledByEvent = new Map<string, boolean>()

  for (const eventType of NOTIFICATION_EVENT_TYPES) {
    enabledByEvent.set(eventType, true)
  }

  if (input) {
    for (const [eventType, enabled] of Object.entries(input)) {
      if (NOTIFICATION_EVENT_TYPES.includes(eventType as any)) {
        enabledByEvent.set(eventType, !!enabled)
      }
    }
  }

  return Array.from(enabledByEvent.entries()).map(([eventType, enabled]) => ({
    eventType,
    enabled,
  }))
}

export async function GET(request: NextRequest) {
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
      maxRequests: 120,
      message: notificationsMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.',
    },
    'settings-notifications-read',
    authResult.id
  )
  if (rateLimitResult) return rateLimitResult

  try {
    const destinations = await prisma.notificationDestination.findMany({
      orderBy: { createdAt: 'asc' },
      include: {
        subscriptions: true,
      },
    })

    return NextResponse.json(
      destinations.map((dest) => ({
        id: dest.id,
        name: dest.name,
        enabled: dest.enabled,
        provider: dest.provider,
        config: dest.config,
        hasSecrets: !!dest.secretsEncrypted,
        subscriptions: dest.subscriptions.reduce<Record<string, boolean>>((acc, sub) => {
          acc[sub.eventType] = sub.enabled
          return acc
        }, {}),
        createdAt: dest.createdAt,
        updatedAt: dest.updatedAt,
      }))
    )
  } catch (error) {
    logError('Error fetching notification destinations:', error)
    return NextResponse.json({ error: notificationsMessages.failedToFetchNotificationDestinations || 'Failed to fetch notification destinations' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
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
    'settings-notifications-create',
    authResult.id
  )
  if (rateLimitResult) return rateLimitResult

  try {
    const parsedBody = await safeParseBodyTolerant(request)
    if (!parsedBody.success) return parsedBody.response
    const json = parsedBody.data
    const validation = createNotificationDestinationSchema.safeParse(json)
    if (!validation.success) {
      return NextResponse.json({ error: validation.error.issues[0].message }, { status: 400 })
    }
    const parsed = validation.data

    const secretsEncrypted =
      parsed.provider === 'NTFY' && !parsed.secrets.accessToken
        ? null
        : encrypt(JSON.stringify(parsed.secrets))
    const subscriptionRows = buildSubscriptions(parsed.subscriptions ?? null)

    const created = await prisma.notificationDestination.create({
      data: {
        name: parsed.name,
        enabled: parsed.enabled ?? true,
        provider: parsed.provider,
        config: parsed.config,
        secretsEncrypted: secretsEncrypted ?? undefined,
        subscriptions: {
          createMany: {
            data: subscriptionRows,
          },
        },
      },
      include: {
        subscriptions: true,
      },
    })

    return NextResponse.json(
      {
        id: created.id,
        name: created.name,
        enabled: created.enabled,
        provider: created.provider,
        config: created.config,
        hasSecrets: !!created.secretsEncrypted,
        subscriptions: created.subscriptions.reduce<Record<string, boolean>>((acc, sub) => {
          acc[sub.eventType] = sub.enabled
          return acc
        }, {}),
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      },
      { status: 201 }
    )
  } catch (error) {
    logError('Error creating notification destination:', error)
    return NextResponse.json({ error: notificationsMessages.failedToCreateNotificationDestination || 'Failed to create notification destination' }, { status: 500 })
  }
}
