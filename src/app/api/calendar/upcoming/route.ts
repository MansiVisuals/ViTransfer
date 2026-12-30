import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
export const runtime = 'nodejs'

export async function GET(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const calendarMessages = messages?.calendar || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) return authResult

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 60,
    message: calendarMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'calendar-upcoming')
  if (rateLimitResult) return rateLimitResult

  try {
    const thirtyDaysFromNow = new Date()
    thirtyDaysFromNow.setDate(thirtyDaysFromNow.getDate() + 30)

    // No lower bound: overdue projects are included.
    const projects = await prisma.project.findMany({
      where: {
        dueDate: { not: null, lte: thirtyDaysFromNow },
        status: { not: 'ARCHIVED' },
      },
      select: {
        id: true,
        title: true,
        slug: true,
        status: true,
        dueDate: true,
      },
      orderBy: { dueDate: 'asc' },
    })

    return NextResponse.json({ projects })
  } catch (error) {
    logError('[CALENDAR] Failed to list upcoming projects:', error)
    return NextResponse.json({ error: calendarMessages.operationFailed || 'Operation failed' }, { status: 500 })
  }
}
