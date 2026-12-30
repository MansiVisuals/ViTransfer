import crypto from 'crypto'
import { isIP } from 'net'
import { NextRequest } from 'next/server'
import { prisma } from './db'
import { logError, logMessage } from './logging'
import { getClientIpAddress } from './utils'
import { getClientSessionTimeoutSeconds, getDownloadLinkSettings } from './settings'
import { getRedis } from './redis'
import { isShareAccessRevokedSince } from './session-invalidation'

type CachedValue<T> = { value: T; expiresAt: number }
type SecuritySettingsResult = {
  hotlinkProtection: string
  ipRateLimit: number
  sessionRateLimit: number
  shareSessionRateLimit: number
  trackSecurityLogs: boolean
  trackAnalytics: boolean
}

const SECURITY_SETTINGS_CACHE_TTL_MS = 90_000
const securitySettingsCache: CachedValue<SecuritySettingsResult> = {
  value: {
    hotlinkProtection: 'LOG_ONLY',
    ipRateLimit: 1000,
    sessionRateLimit: 600,
    shareSessionRateLimit: 300,
    trackSecurityLogs: true,
    trackAnalytics: true
  },
  expiresAt: 0
}

interface VideoAccessToken {
  videoId: string
  projectId: string
  quality: string
  sessionId: string
  ipAddress: string
  createdAt: number
  isAdmin: boolean
  /** Absent on tokens minted before the field existed; those keep their download ability. */
  canDownload?: boolean
}

/**
 * Generate a time-limited video access token.
 * Tokens are cached per session to prevent token proliferation
 */
export async function generateVideoAccessToken(
  videoId: string,
  projectId: string,
  quality: string,
  request: NextRequest,
  sessionId: string,
  /** Download links need to outlive the client session — see getDownloadLinkSettings */
  purpose: 'stream' | 'download' = 'stream',
  /** Whether the token may be redeemed with ?download=true */
  canDownload: boolean = true
): Promise<string> {
  const redis = getRedis()
  const isAdmin = sessionId.startsWith('admin:')

  const ttlSeconds = purpose === 'download'
    ? (await getDownloadLinkSettings()).ttlSeconds
    : await getClientSessionTimeoutSeconds()

  const cacheKey = `video_token_cache:${sessionId}:${videoId}:${quality}:${purpose}${canDownload ? '' : ':view'}`
  const cachedToken = await redis.get(cacheKey)

  if (cachedToken) {
    const [cachedRaw, remainingSeconds] = await Promise.all([
      redis.get(`video_access:${cachedToken}`),
      redis.ttl(`video_access:${cachedToken}`),
    ])
    const cachedData = parseTokenData(cachedRaw)
    // Reused only in the first half of its life, so a player that starts now is not cut off soon after.
    // A token from before a share invalidation would be refused at redemption.
    if (
      cachedData &&
      remainingSeconds > ttlSeconds / 2 &&
      (isAdmin || !(await isShareAccessRevokedSince(projectId, cachedData.createdAt)))
    ) {
      return cachedToken
    }
  }

  const token = crypto.randomBytes(16).toString('base64url')
  const ipAddress = getClientIpAddress(request)

  const tokenData: VideoAccessToken = {
    videoId,
    projectId,
    quality,
    sessionId,
    ipAddress,
    createdAt: Date.now(),
    isAdmin,
    canDownload,
  }

  await redis.setex(
    `video_access:${token}`,
    ttlSeconds,
    JSON.stringify(tokenData)
  )

  await redis.setex(cacheKey, ttlSeconds, token)

  return token
}

function parseTokenData(data: string | null): VideoAccessToken | null {
  if (!data) return null

  try {
    const tokenData = JSON.parse(data) as VideoAccessToken
    if (!tokenData.videoId || !tokenData.projectId || !tokenData.sessionId) return null
    return tokenData
  } catch {
    return null
  }
}

/**
 * Load a video access token. The token is a bearer capability: it is not bound
 * to the caller's session or IP, so revocation is checked by the caller.
 */
export async function verifyVideoAccessToken(token: string): Promise<VideoAccessToken | null> {
  const data = await getRedis().get(`video_access:${token}`)
  if (!data) return null

  const tokenData = parseTokenData(data)
  if (!tokenData) {
    logMessage(`[SECURITY] Invalid video access token data (tokenPrefix=${token.substring(0, 10)})`)
  }
  return tokenData
}

function isSameOrSubdomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

/**
 * Canonical text form of an IP address, or null when the value is not one.
 * IPv6 is lower-cased and zero-compressed; an IPv4-mapped address becomes plain IPv4.
 */
export function normalizeIpAddress(value: string): string | null {
  const address = value.trim().replace(/%.*$/, '')
  const version = isIP(address)
  if (version === 4) return address
  if (version !== 6) return null

  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1)
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical)
  if (!mapped) return canonical

  const high = parseInt(mapped[1], 16)
  const low = parseInt(mapped[2], 16)
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`
}

/**
 * Detect potential hotlinking attempts using referer analysis and request frequency
 */
export async function detectHotlinking(
  request: NextRequest,
  sessionId: string,
  videoId: string,
  projectId: string
): Promise<{ isHotlinking: boolean; reason?: string; severity?: string }> {
  const redis = getRedis()
  
  const referer = request.headers.get('referer') || request.headers.get('origin')
  const host = request.headers.get('host')

  let refererHost: string | null = null
  let requestHost: string | null = null
  if (referer && host) {
    try {
      refererHost = new URL(referer).hostname.toLowerCase()
      requestHost = new URL(`http://${host}`).hostname.toLowerCase()
    } catch {
      // A referer that does not parse is treated as absent
    }
  }

  if (
    refererHost &&
    requestHost &&
    !isSameOrSubdomain(refererHost, requestHost) &&
    !isSameOrSubdomain(requestHost, refererHost)
  ) {
    const externalHost = refererHost
    const blockedDomains = await getBlockedDomains().catch((error) => {
      logError('[BLOCKLIST] Failed to load blocked domains:', error)
      return [] as string[]
    })
    const isBlockedDomain = blockedDomains.some(domain => isSameOrSubdomain(externalHost, domain.toLowerCase()))

    await logSecurityEvent({
      type: 'HOTLINK_DETECTED',
      severity: isBlockedDomain ? 'CRITICAL' : 'WARNING',
      projectId,
      videoId,
      sessionId,
      ipAddress: getClientIpAddress(request),
      referer: referer || undefined,
      details: isBlockedDomain ? { refererHost: externalHost, blockedDomain: true } : { refererHost: externalHost }
    })

    return {
      isHotlinking: true,
      reason: `${isBlockedDomain ? 'Blocked domain' : 'External referer'}: ${externalHost}`,
      severity: isBlockedDomain ? 'CRITICAL' : 'WARNING'
    }
  }

  const freqKey = `video_freq:${sessionId}:${videoId}`
  const count = await redis.incr(freqKey)
  if (count === 1) {
    await redis.expire(freqKey, 300)
  }

  if (count > 3000) {
    if (count % 500 === 0) {
      await logSecurityEvent({
        type: 'SUSPICIOUS_ACTIVITY',
        severity: 'WARNING',
        projectId,
        videoId,
        sessionId,
        ipAddress: getClientIpAddress(request),
        details: { requestCount: count, window: '5min' }
      })
    }

    return {
      isHotlinking: true,
      reason: `High frequency: ${count} requests in 5 min`,
      severity: 'WARNING'
    }
  }

  const ipAddress = getClientIpAddress(request)
  const comparableIp = normalizeIpAddress(ipAddress) ?? ipAddress

  const blockedIPs = await getBlockedIPs()
  if (blockedIPs.some(entry => (normalizeIpAddress(entry) ?? entry) === comparableIp)) {
    await logSecurityEvent({
      type: 'BLOCKED_IP_ATTEMPT',
      severity: 'CRITICAL',
      projectId,
      videoId,
      sessionId,
      ipAddress,
      details: { reason: 'IP in blocklist' }
    })

    return {
      isHotlinking: true,
      reason: `Blocked IP: ${ipAddress}`,
      severity: 'CRITICAL'
    }
  }

  return { isHotlinking: false }
}

export async function trackVideoAccess(params: {
  videoId: string
  projectId: string
  eventType: 'DOWNLOAD_COMPLETE'
  assetId?: string // Single asset download
  assetIds?: string[] // Multiple assets downloaded as ZIP
  isAdmin?: boolean
}) {
  const { videoId, projectId, eventType, assetId, assetIds, isAdmin } = params

  const settings = await getSecuritySettings()
  if (!settings.trackAnalytics) {
    return
  }

  // Avoid inflating metrics with admin activity
  if (isAdmin) {
    return
  }

  await prisma.videoAnalytics.create({
    data: {
      videoId,
      projectId,
      eventType,
      assetId,
      assetIds: assetIds ? JSON.stringify(assetIds) : undefined,
    }
  })
}

export async function logSecurityEvent(params: {
  type: string
  severity: string
  projectId?: string
  videoId?: string
  sessionId?: string
  ipAddress?: string
  referer?: string
  details?: any
  wasBlocked?: boolean
}) {
  try {
    const settings = await getSecuritySettings()

    if (!settings.trackSecurityLogs) {
      return
    }

    await prisma.securityEvent.create({
      data: {
        type: params.type,
        severity: params.severity,
        projectId: params.projectId,
        videoId: params.videoId,
        sessionId: params.sessionId,
        ipAddress: params.ipAddress,
        referer: params.referer,
        details: params.details,
        wasBlocked: params.wasBlocked || false,
      }
    })
  } catch (error) {
    logError('[SECURITY_EVENT] Failed to log:', error)
  }
}

export async function getSecuritySettings() {
  const now = Date.now()

  if (securitySettingsCache.expiresAt > now) {
    return securitySettingsCache.value
  }

  const redis = getRedis()
  const REDIS_KEY = 'app:security_settings'
  const cached = await redis.get(REDIS_KEY)

  if (cached) {
    const parsed = JSON.parse(cached)
    securitySettingsCache.value = parsed
    securitySettingsCache.expiresAt = now + SECURITY_SETTINGS_CACHE_TTL_MS
    return parsed
  }

  const settings = await prisma.securitySettings.findUnique({
    where: { id: 'default' },
    select: {
      hotlinkProtection: true,
      ipRateLimit: true,
      sessionRateLimit: true,
      shareSessionRateLimit: true,
      trackSecurityLogs: true,
      trackAnalytics: true
    }
  })

  const value: SecuritySettingsResult = {
    hotlinkProtection: settings?.hotlinkProtection || 'LOG_ONLY',
    ipRateLimit: settings?.ipRateLimit || 1000,
    sessionRateLimit: settings?.sessionRateLimit || 600,
    shareSessionRateLimit: settings?.shareSessionRateLimit || 300,
    trackSecurityLogs: settings?.trackSecurityLogs ?? true,
    trackAnalytics: settings?.trackAnalytics ?? true
  }

  securitySettingsCache.value = value
  securitySettingsCache.expiresAt = now + SECURITY_SETTINGS_CACHE_TTL_MS

  await redis.setex(REDIS_KEY, 300, JSON.stringify(value))

  return value
}

export async function invalidateSecuritySettingsCache(): Promise<void> {
  securitySettingsCache.expiresAt = 0

  const redis = getRedis()
  await redis.del('app:security_settings')
}

const BLOCKLIST_CACHE_TTL = 300 // 5 minutes
const BLOCKLIST_CACHE_KEY_IPS = 'security:blocklist:ips'
const BLOCKLIST_CACHE_KEY_DOMAINS = 'security:blocklist:domains'

/**
 * Get blocked IPs with Redis caching
 */
async function getBlockedIPs(): Promise<string[]> {
  const redis = getRedis()

  const cached = await redis.get(BLOCKLIST_CACHE_KEY_IPS)
  if (cached) {
    try {
      return JSON.parse(cached)
    } catch (error) {
      logError('[BLOCKLIST] Failed to parse cached IPs:', error)
    }
  }

  const blockedIPs = await prisma.blockedIP.findMany({
    select: { ipAddress: true }
  })

  const ipList = blockedIPs.map(entry => entry.ipAddress)

  await redis.setex(BLOCKLIST_CACHE_KEY_IPS, BLOCKLIST_CACHE_TTL, JSON.stringify(ipList))

  return ipList
}

/**
 * Get blocked domains with Redis caching
 */
async function getBlockedDomains(): Promise<string[]> {
  const redis = getRedis()

  const cached = await redis.get(BLOCKLIST_CACHE_KEY_DOMAINS)
  if (cached) {
    try {
      return JSON.parse(cached)
    } catch (error) {
      logError('[BLOCKLIST] Failed to parse cached domains:', error)
    }
  }

  const blockedDomains = await prisma.blockedDomain.findMany({
    select: { domain: true }
  })

  const domainList = blockedDomains.map(entry => entry.domain)

  await redis.setex(BLOCKLIST_CACHE_KEY_DOMAINS, BLOCKLIST_CACHE_TTL, JSON.stringify(domainList))

  return domainList
}

/**
 * Invalidate blocklist caches
 * Call this after adding/removing blocked IPs or domains
 */
export async function invalidateBlocklistCache(): Promise<void> {
  const redis = getRedis()
  await redis.del(BLOCKLIST_CACHE_KEY_IPS, BLOCKLIST_CACHE_KEY_DOMAINS)
}
