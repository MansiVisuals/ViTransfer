import { NextRequest, NextResponse } from 'next/server'
import crypto from 'crypto'
import { getClientIpAddress } from './utils'
import { getRedis } from './redis'
import { getMaxAuthAttempts } from './settings'
import { logError, logWarn } from '@/lib/logging'

interface RateLimitEntry {
  count: number
  firstAttempt: number
  lastAttempt: number
  lockoutUntil?: number
}

function getIdentifier(request: NextRequest, prefix: string = '', customKey?: string): string {
  // If a custom key is provided (e.g., username/email), use that instead of IP+UA
  // This prevents bypass via browser rotation for sensitive operations like login
  if (customKey) {
    const hash = crypto
      .createHash('sha256')
      .update(customKey.toLowerCase().trim())
      .digest('hex')
      .slice(0, 16)
    return `ratelimit:${prefix}:${hash}`
  }
  
  // Use IP + User Agent for general rate limiting
  const ip = getClientIpAddress(request)
  
  const userAgent = request.headers.get('user-agent') || 'unknown'
  
  const hash = crypto
    .createHash('sha256')
    .update(`${ip}:${userAgent}`)
    .digest('hex')
    .slice(0, 16)
  
  return `ratelimit:${prefix}:${hash}`
}

async function getRateLimitEntry(identifier: string): Promise<RateLimitEntry | null> {
  const redis = getRedis()
  const data = await redis.get(identifier)
  if (!data) return null

  try {
    return JSON.parse(data) as RateLimitEntry
  } catch (error) {
    logError('Failed to parse rate limit data:', error)
    return null
  }
}

// Atomic counter update (avoids the GET/SET race). ARGV: now, windowMs, lockThreshold, ttl, checkLockout ('1'/'0'). Returns [limited, retryAfter, count].
const RATE_LIMIT_SCRIPT = `
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local lockThreshold = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])
local checkLockout = ARGV[5]

local data = redis.call('GET', KEYS[1])
local entry = nil
if data then
  local ok, decoded = pcall(cjson.decode, data)
  if ok then entry = decoded end
end

if checkLockout == '1' and entry and entry.lockoutUntil and entry.lockoutUntil > now then
  return {1, math.ceil((entry.lockoutUntil - now) / 1000), entry.count}
end

if (not entry) or (now - entry.firstAttempt > windowMs) then
  redis.call('SETEX', KEYS[1], ttl, cjson.encode({count = 1, firstAttempt = now, lastAttempt = now}))
  return {0, 0, 1}
end

local newCount = entry.count + 1
local updated = {count = newCount, firstAttempt = entry.firstAttempt, lastAttempt = now}
if newCount >= lockThreshold then
  updated.lockoutUntil = now + windowMs
  redis.call('SETEX', KEYS[1], ttl, cjson.encode(updated))
  return {1, math.ceil(windowMs / 1000), newCount}
end
redis.call('SETEX', KEYS[1], ttl, cjson.encode(updated))
return {0, 0, newCount}
`

async function deleteRateLimitEntry(identifier: string): Promise<void> {
  const redis = getRedis()
  await redis.del(identifier)
}

/**
 * General-purpose rate limiter
 * Returns NextResponse with 429 status if rate limit exceeded, null otherwise
 * Returns 503 if Redis is unavailable (fail closed)
 */
export async function rateLimit(
  request: NextRequest,
  options: {
    windowMs: number
    maxRequests: number
    message?: string
  },
  identifier: string = 'general',
  customKey?: string
): Promise<NextResponse | null> {
  try {
    const redis = getRedis()
    const key = getIdentifier(request, identifier, customKey)
    const now = Date.now()
    const ttlSeconds = Math.ceil(options.windowMs / 1000)

    const [limited, retryAfter] = (await redis.eval(
      RATE_LIMIT_SCRIPT,
      1,
      key,
      String(now),
      String(options.windowMs),
      String(options.maxRequests + 1),
      String(ttlSeconds),
      '1',
    )) as [number, number, number]

    if (limited === 1) {
      return NextResponse.json(
        { error: options.message || 'Too many requests', retryAfter },
        {
          status: 429,
          headers: {
            'Retry-After': String(retryAfter),
            'X-RateLimit-Limit': String(options.maxRequests),
            'X-RateLimit-Remaining': '0',
          }
        }
      )
    }

    return null
  } catch (error) {
    logError('Rate limiting error:', error)
    // Fail closed: return 503 Service Unavailable if Redis is down
    return NextResponse.json(
      { error: 'Rate limiting service unavailable. Please try again later.' },
      { status: 503 }
    )
  }
}

/**
 * Login-specific rate limiter
 * Only increments on failed attempts, clears on success
 * Reports the request as limited if Redis is unavailable (fail closed)
 */
export async function checkRateLimit(
  request: NextRequest,
  type: 'login' = 'login',
  customKey?: string
): Promise<{ limited: boolean; retryAfter?: number }> {
  try {
    const identifier = getIdentifier(request, type, customKey)
    const entry = await getRateLimitEntry(identifier)
    
    if (!entry) return { limited: false }

    const now = Date.now()

    if (entry.lockoutUntil && now >= entry.lockoutUntil) {
      await deleteRateLimitEntry(identifier)
      return { limited: false }
    }

    if (entry.lockoutUntil) {
      const retryAfter = Math.ceil((entry.lockoutUntil - now) / 1000)
      return { limited: true, retryAfter }
    }

    return { limited: false }
  } catch (error) {
    logError('Rate limit check error:', error)
    // Fail closed: treat as rate limited if Redis is unavailable
    return { limited: true, retryAfter: 900 }
  }
}

export async function incrementRateLimit(
  request: NextRequest,
  type: 'login' = 'login',
  customKey?: string
): Promise<{ lockedOut: boolean; exceeded: boolean }> {
  try {
    const identifier = getIdentifier(request, type, customKey)
    const now = Date.now()
    const windowMs = 15 * 60 * 1000 // 15 minutes
    const ttlSeconds = Math.ceil(windowMs / 1000)

    const maxAttempts = await getMaxAuthAttempts()

    const redis = getRedis()
    const [limited, , count] = (await redis.eval(
      RATE_LIMIT_SCRIPT,
      1,
      identifier,
      String(now),
      String(windowMs),
      String(maxAttempts),
      String(ttlSeconds),
      '0',
    )) as [number, number, number]

    // exceeded: this attempt is past the limit, which a caller that counts before
    // checking the secret must refuse.
    return { lockedOut: limited === 1, exceeded: count > maxAttempts }
  } catch (error) {
    logError('Rate limit increment error:', error)
    // Fail closed for security-sensitive flows (e.g. login/password verification).
    // If the limiter backend is degraded, deny attempts instead of allowing brute-force gaps.
    return { lockedOut: true, exceeded: true }
  }
}

export async function clearRateLimit(
  request: NextRequest,
  type: 'login' = 'login',
  customKey?: string
): Promise<void> {
  try {
    const identifier = getIdentifier(request, type, customKey)
    await deleteRateLimitEntry(identifier)
  } catch (error) {
    logError('Rate limit clear error:', error)
    // Continue on error - don't block successful login
  }
}

/**
 * Get all currently rate-limited IPs
 * Note: Since IPs are hashed in keys, we can only return lockout info
 *
 * @returns Array of rate limit lockout information
 */
export async function getRateLimitedEntries(): Promise<Array<{
  key: string
  lockoutUntil: number
  count: number
  type: string
}>> {
  try {
    const redis = getRedis()

    // Use SCAN instead of KEYS to avoid blocking Redis on large datasets
    const lockedEntries: Array<{
      key: string
      lockoutUntil: number
      count: number
      type: string
    }> = []

    const now = Date.now()
    let cursor = '0'

    do {
      const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', 'ratelimit:*', 'COUNT', 100)
      cursor = nextCursor

      if (keys.length === 0) continue
      const values = await redis.mget(keys)

      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]
        const data = values[i]
        if (!data) continue

        try {
          const entry = JSON.parse(data) as RateLimitEntry
          if (entry.lockoutUntil && entry.lockoutUntil > now) {
            // Extract type from key (ratelimit:TYPE:hash)
            const keyParts = key.split(':')
            const type = keyParts[1] || 'unknown'

            lockedEntries.push({
              key,
              lockoutUntil: entry.lockoutUntil,
              count: entry.count,
              type,
            })
          }
        } catch (parseError) {
          continue
        }
      }
    } while (cursor !== '0')

    return lockedEntries
  } catch (error) {
    logError('Get rate limited entries error:', error)
    return []
  }
}

/**
 * Clear a specific rate limit entry by key
 *
 * @param key - Redis key to clear
 * @returns Number of keys deleted (0 if key not found, 1 if deleted)
 */
export async function clearRateLimitByKey(key: string): Promise<number> {
  if (!key.startsWith('ratelimit:')) return 0

  try {
    const redis = getRedis()
    const deleted = await redis.del(key)
    if (deleted === 0) {
      logWarn(`Rate limit key not found in Redis: ${key}`)
    }
    return deleted
  } catch (error) {
    logError('Clear rate limit by key error:', error)
    return -1
  }
}

// Lockout counter with the same entry shape as RATE_LIMIT_SCRIPT, for callers that
// build their own key. The attempt that reaches maxAttempts is still granted and sets
// the lockout, so a caller counts before it checks a secret and concurrent requests
// cannot share a slot. ARGV: now, windowMs, maxAttempts, ttl. Returns [granted, retryAfter, count].
const ATTEMPT_SLOT_SCRIPT = `
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local maxAttempts = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])

local data = redis.call('GET', KEYS[1])
local entry = nil
if data then
  local ok, decoded = pcall(cjson.decode, data)
  if ok and type(decoded) == 'table' then entry = decoded end
end

local previousCount = 0
if entry then previousCount = tonumber(entry.count) or 0 end

if entry and type(entry.lockoutUntil) == 'number' and entry.lockoutUntil > now then
  return {0, math.ceil((entry.lockoutUntil - now) / 1000), previousCount}
end

local count = 1
local firstAttempt = now
if entry and type(entry.firstAttempt) == 'number' and now - entry.firstAttempt <= windowMs then
  count = previousCount + 1
  firstAttempt = entry.firstAttempt
end

local updated = {count = count, firstAttempt = firstAttempt, lastAttempt = now}
if count >= maxAttempts then
  updated.lockoutUntil = now + windowMs
end
redis.call('SETEX', KEYS[1], ttl, cjson.encode(updated))
return {1, 0, count}
`

// Returns a slot taken by an attempt that succeeded. ARGV: maxAttempts, ttl.
const ATTEMPT_RELEASE_SCRIPT = `
local data = redis.call('GET', KEYS[1])
if not data then return 0 end
local ok, entry = pcall(cjson.decode, data)
if not ok or type(entry) ~= 'table' then return 0 end

local count = (tonumber(entry.count) or 1) - 1
if count <= 0 then
  redis.call('DEL', KEYS[1])
  return 0
end

entry.count = count
if count < tonumber(ARGV[1]) then entry.lockoutUntil = nil end
local ttl = redis.call('TTL', KEYS[1])
if ttl <= 0 then ttl = tonumber(ARGV[2]) end
redis.call('SETEX', KEYS[1], ttl, cjson.encode(entry))
return count
`

/**
 * Atomically take one attempt from a lockout counter before checking a secret.
 * Throws if Redis is unavailable, so callers fail closed.
 */
export async function consumeAttemptSlot(
  key: string,
  maxAttempts: number,
  windowMs: number
): Promise<{ granted: boolean; retryAfter: number; count: number }> {
  const [granted, retryAfter, count] = (await getRedis().eval(
    ATTEMPT_SLOT_SCRIPT,
    1,
    key,
    String(Date.now()),
    String(windowMs),
    String(maxAttempts),
    String(Math.ceil(windowMs / 1000)),
  )) as [number, number, number]

  return { granted: granted === 1, retryAfter, count }
}

/**
 * Give back a slot from consumeAttemptSlot when the attempt succeeded and the
 * counter is shared with other callers, so only failures count against it.
 */
export async function releaseAttemptSlot(
  key: string,
  maxAttempts: number,
  windowMs: number
): Promise<void> {
  try {
    await getRedis().eval(
      ATTEMPT_RELEASE_SCRIPT,
      1,
      key,
      String(maxAttempts),
      String(Math.ceil(windowMs / 1000)),
    )
  } catch (error) {
    logError('Rate limit release error:', error)
  }
}

// Loopback, private and link-local ranges: a reverse proxy that does not forward
// the client address, or a LAN peer.
function isNonPublicAddress(ip: string): boolean {
  const address = ip.toLowerCase().replace(/^::ffff:/, '')
  return (
    /^(10|127)\./.test(address) ||
    /^192\.168\./.test(address) ||
    /^169\.254\./.test(address) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(address) ||
    address === '::1' ||
    /^f[cd][0-9a-f]{2}:/.test(address) ||
    /^fe[89ab][0-9a-f]:/.test(address)
  )
}

/**
 * rateLimit() keyed on the client address alone. For endpoints reachable without
 * an admin session, where a new User-Agent must not open a fresh bucket.
 */
export async function rateLimitByIp(
  request: NextRequest,
  options: {
    windowMs: number
    maxRequests: number
    message?: string
  },
  identifier: string
): Promise<NextResponse | null> {
  const ip = getClientIpAddress(request)
  // An address that is unknown or not the client's own would put every visitor in
  // one bucket, so those keep the address + User-Agent key.
  const isClientAddress = ip !== 'unknown' && !isNonPublicAddress(ip)
  return rateLimit(request, options, identifier, isClientAddress ? ip : undefined)
}
