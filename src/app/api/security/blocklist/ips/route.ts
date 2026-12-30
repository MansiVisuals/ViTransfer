import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireApiAdmin } from '@/lib/auth'
import { invalidateBlocklistCache, normalizeIpAddress } from '@/lib/video-access'
import { rateLimit } from '@/lib/rate-limit'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
import { safeParseBody } from '@/lib/validation'

export const runtime = 'nodejs'

export const dynamic = 'force-dynamic'

/**
 * GET /api/security/blocklist/ips
 *
 * Get all blocked IP addresses
 * ADMIN ONLY
 */
export async function GET(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const settingsMessages = messages?.settings || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 60,
    message: settingsMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'blocklist-ips-read', authResult.id)
  if (rateLimitResult) return rateLimitResult

  try {
    const blockedIPs = await prisma.blockedIP.findMany({
      orderBy: { createdAt: 'desc' }
    })

    return NextResponse.json({
      blockedIPs,
      count: blockedIPs.length,
    })
  } catch (error) {
    logError('Error fetching blocked IPs:', error)
    return NextResponse.json(
      { error: settingsMessages.failedToFetchBlockedIps || 'Failed to fetch blocked IPs' },
      { status: 500 }
    )
  }
}

/**
 * POST /api/security/blocklist/ips
 *
 * Add IP address to blocklist
 * ADMIN ONLY
 */
export async function POST(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const settingsMessages = messages?.settings || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 20,
    message: settingsMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'blocklist-ips-create', authResult.id)
  if (rateLimitResult) return rateLimitResult

  try {
    const parsedBody = await safeParseBody(request)
    if (!parsedBody.success) return parsedBody.response
    const body = parsedBody.data
    const { ipAddress: rawIpAddress, reason } = body

    if (!rawIpAddress || typeof rawIpAddress !== 'string') {
      return NextResponse.json(
        { error: settingsMessages.ipAddressRequired || 'IP address is required' },
        { status: 400 }
      )
    }

    // Stored in canonical form so every spelling of one address is the same entry
    const ipAddress = normalizeIpAddress(rawIpAddress)
    if (!ipAddress) {
      return NextResponse.json(
        { error: settingsMessages.invalidIpAddressFormat || 'Invalid IP address format' },
        { status: 400 }
      )
    }

    const existing = await prisma.blockedIP.findUnique({
      where: { ipAddress }
    })

    if (existing) {
      return NextResponse.json(
        { error: settingsMessages.ipAddressAlreadyBlocked || 'IP address already blocked' },
        { status: 409 }
      )
    }

    const blockedIP = await prisma.blockedIP.create({
      data: {
        ipAddress,
        reason: reason || null,
        createdBy: authResult.id,
      }
    })

    await invalidateBlocklistCache()

    return NextResponse.json({
      success: true,
      blockedIP,
    })
  } catch (error) {
    logError('Error blocking IP:', error)
    return NextResponse.json(
      { error: settingsMessages.failedToBlockIP || 'Failed to block IP address' },
      { status: 500 }
    )
  }
}

/**
 * DELETE /api/security/blocklist/ips
 *
 * Remove IP address from blocklist
 * ADMIN ONLY
 */
export async function DELETE(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const settingsMessages = messages?.settings || {}

  const authResult = await requireApiAdmin(request)
  if (authResult instanceof Response) {
    return authResult
  }

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 20,
    message: settingsMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'blocklist-ips-delete', authResult.id)
  if (rateLimitResult) return rateLimitResult

  try {
    const parsedBody = await safeParseBody(request)
    if (!parsedBody.success) return parsedBody.response
    const body = parsedBody.data
    const { id } = body

    if (!id || typeof id !== 'string') {
      return NextResponse.json(
        { error: settingsMessages.idRequired || 'ID is required' },
        { status: 400 }
      )
    }

    await prisma.blockedIP.delete({
      where: { id }
    })

    await invalidateBlocklistCache()

    return NextResponse.json({
      success: true,
      message: settingsMessages.ipAddressUnblockedSuccessfully || 'IP address unblocked successfully',
    })
  } catch (error) {
    logError('Error unblocking IP:', error)
    return NextResponse.json(
      { error: settingsMessages.failedToUnblockIpAddress || 'Failed to unblock IP address' },
      { status: 500 }
    )
  }
}
