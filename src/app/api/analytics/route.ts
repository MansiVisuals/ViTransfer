import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { rateLimit } from '@/lib/rate-limit'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
export const runtime = 'nodejs'

export const dynamic = 'force-dynamic'

// GET /api/analytics - Get analytics for all projects
export async function GET(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const analyticsMessages = messages?.analytics || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  // Rate limiting: 100 requests per minute
  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 100,
    message: analyticsMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'admin-analytics-list')

  if (rateLimitResult) {
    return rateLimitResult
  }

  try {
    // Counted in the database: a project can hold many thousands of access and download rows
    const [projects, accessCounts, visitorGroups] = await Promise.all([
      prisma.project.findMany({
        select: {
          id: true,
          title: true,
          companyName: true,
          status: true,
          updatedAt: true,
          recipients: {
            where: { isPrimary: true },
            take: 1,
            select: { name: true, email: true },
          },
          _count: {
            select: {
              videos: { where: { status: 'READY' } },
              sharePageAccesses: true,
              analytics: { where: { eventType: 'DOWNLOAD_COMPLETE' } },
            },
          },
        },
        orderBy: {
          updatedAt: 'desc',
        },
      }),
      prisma.sharePageAccess.groupBy({
        by: ['projectId', 'accessMethod'],
        _count: { _all: true },
      }),
      // One group per distinct address per project
      // (sessionId changes on every re-authentication, so IP is the stable identifier)
      prisma.sharePageAccess.groupBy({
        by: ['projectId', 'ipAddress'],
        where: { ipAddress: { not: null } },
      }),
    ])

    const accessByProject = new Map<string, Record<string, number>>()
    for (const group of accessCounts) {
      const methods = accessByProject.get(group.projectId) || {}
      methods[group.accessMethod] = group._count._all
      accessByProject.set(group.projectId, methods)
    }

    const visitorsByProject = new Map<string, number>()
    for (const group of visitorGroups) {
      if (!group.ipAddress) continue
      visitorsByProject.set(group.projectId, (visitorsByProject.get(group.projectId) || 0) + 1)
    }

    const projectsWithAnalytics = projects.map(project => {
      const displayName = project.companyName || project.recipients[0]?.name || project.recipients[0]?.email || 'Client'
      const methods = accessByProject.get(project.id) || {}

      return {
        id: project.id,
        title: project.title,
        recipientName: displayName,
        recipientEmail: project.companyName ? null : project.recipients[0]?.email || null,
        status: project.status,
        videoCount: project._count.videos,
        totalVisits: project._count.sharePageAccesses,
        uniqueVisits: visitorsByProject.get(project.id) || 0,
        accessByMethod: {
          OTP: methods.OTP || 0,
          PASSWORD: methods.PASSWORD || 0,
          GUEST: methods.GUEST || 0,
          NONE: methods.NONE || 0,
        },
        totalDownloads: project._count.analytics,
        updatedAt: project.updatedAt,
      }
    })

    return NextResponse.json({ projects: projectsWithAnalytics })
  } catch (error) {
    logError('Error loading analytics:', error)
    return NextResponse.json(
      { error: analyticsMessages.unableToProcessRequest || 'Unable to process request' },
      { status: 500 }
    )
  }
}
