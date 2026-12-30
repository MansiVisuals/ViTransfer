import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { getShareContext } from '@/lib/auth'
import { rateLimitByIp } from '@/lib/rate-limit'
import { getClientIpAddress } from '@/lib/utils'
import { logError } from '@/lib/logging'
import { safeParseBody } from '@/lib/validation'

export const runtime = 'nodejs'

/**
 * POST /api/share/[token]/consent
 *
 * Records the client's GDPR analytics consent choice.
 * - Accept (analyticsConsent: true): retroactively enriches the session's latest
 *   SharePageAccess record with full IP and user agent.
 * - Decline (analyticsConsent: false): nothing to update; records written
 *   without consent are already anonymized.
 *
 * The choice itself travels with later requests in the X-Analytics-Consent header.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  await params

  const rateLimitResult = await rateLimitByIp(request, {
    windowMs: 60 * 1000,
    maxRequests: 10,
    message: 'Too many requests.'
  }, 'share-consent')
  if (rateLimitResult) return rateLimitResult

  const shareContext = await getShareContext(request)
  if (!shareContext) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const parsedBody = await safeParseBody(request)
    if (!parsedBody.success) return parsedBody.response
    const body = parsedBody.data
    const analyticsConsent = body.analyticsConsent === true

    // If accepted, retroactively update the access record with PII
    if (analyticsConsent) {
      const ipAddress = getClientIpAddress(request)
      const userAgent = request.headers.get('user-agent') || null

      // Only this visit's record: a session id can be shared by several visits,
      // and by several visitors when the link needs no authentication.
      const latestAccess = await prisma.sharePageAccess.findFirst({
        where: { projectId: shareContext.projectId, sessionId: shareContext.sessionId },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      })

      if (latestAccess) {
        await prisma.sharePageAccess.update({
          where: { id: latestAccess.id },
          data: {
            ipAddress,
            userAgent,
          }
        })
      }
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    logError('[CONSENT] Failed to process consent:', error)
    return NextResponse.json({ error: 'Failed to process consent' }, { status: 500 })
  }
}
