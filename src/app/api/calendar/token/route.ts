import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
import crypto from 'crypto'
export const runtime = 'nodejs'

export async function GET(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const calendarMessages = messages?.calendar || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) return authResult

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 30,
    message: calendarMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'calendar-token')
  if (rateLimitResult) return rateLimitResult

  try {
    const userId = authResult.id

    // userId is unique on CalendarToken — upsert closes the race window where two
    // concurrent requests both pass findUnique and both try to create.
    const calendarToken = await prisma.calendarToken.upsert({
      where: { userId },
      create: {
        userId,
        token: crypto.randomBytes(32).toString('hex'),
      },
      update: {},
    })

    const settings = await prisma.settings.findUnique({
      where: { id: 'default' },
      select: { appDomain: true },
    })

    const domain = settings?.appDomain || ''
    const feedUrl = `${domain}/api/calendar/feed?token=${calendarToken.token}`

    return NextResponse.json({ token: calendarToken.token, feedUrl })
  } catch (error) {
    logError('[CALENDAR] Failed to load feed token:', error)
    return NextResponse.json({ error: calendarMessages.operationFailed || 'Operation failed' }, { status: 500 })
  }
}

export async function DELETE(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const calendarMessages = messages?.calendar || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) return authResult

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 10,
    message: calendarMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'calendar-token-regenerate')
  if (rateLimitResult) return rateLimitResult

  try {
    const userId = authResult.id

    await prisma.calendarToken.deleteMany({ where: { userId } })

    const newToken = await prisma.calendarToken.create({
      data: {
        userId,
        token: crypto.randomBytes(32).toString('hex'),
      },
    })

    const settings = await prisma.settings.findUnique({
      where: { id: 'default' },
      select: { appDomain: true },
    })

    const domain = settings?.appDomain || ''
    const feedUrl = `${domain}/api/calendar/feed?token=${newToken.token}`

    return NextResponse.json({ token: newToken.token, feedUrl })
  } catch (error) {
    logError('[CALENDAR] Failed to regenerate feed token:', error)
    return NextResponse.json({ error: calendarMessages.operationFailed || 'Operation failed' }, { status: 500 })
  }
}
