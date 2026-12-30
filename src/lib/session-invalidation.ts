import { getRedis } from './redis'
import { prisma } from './db'
import { revokeAllUserTokens } from './token-revocation'
import { logError, logMessage } from '@/lib/logging'

async function scanAndDeleteKeys(
  pattern: string
): Promise<number> {
  const redis = getRedis()
  const stream = redis.scanStream({ match: pattern, count: 100 })
  const keysToDelete: string[] = []

  for await (const keys of stream) {
    keysToDelete.push(...keys)
  }

  if (keysToDelete.length > 0) {
    const pipeline = redis.pipeline()
    keysToDelete.forEach(key => pipeline.del(key))
    await pipeline.exec()
  }

  return keysToDelete.length
}

// Outlives any share token, so a pre-invalidation token cannot resurface.
const SHARE_REVOKED_BEFORE_TTL_SECONDS = 400 * 24 * 60 * 60
const SHARE_REVOKED_BEFORE_ALL_KEY = 'revoked:share_before:all'
const shareRevokedBeforeProjectKey = (projectId: string) => `revoked:share_before:project:${projectId}`
const shareRevokedBeforeRecipientKey = (recipientId: string) => `revoked:share_before:recipient:${recipientId}`

// Older tokens are rejected by issue time alone. Session ids only cover a token issued
// in the same second as the invalidation, so only recently recorded sessions are loaded.
const SHARE_SESSION_ID_LOOKBACK_MS = 10 * 60 * 1000
const recentShareSessionCutoff = () => new Date(Date.now() - SHARE_SESSION_ID_LOOKBACK_MS)

// NONE-mode session ids are derived from project + IP and reused by every later
// visit, so they are invalidated by issue time only, never by id.
const isReusableSessionId = (sessionId: string) => sessionId.startsWith('none:')

/**
 * Clear all rate limit counters (password attempts, etc.)
 *
 * Use when:
 * - Password attempt limit changes
 * - Rate limit configuration changes
 * - Admin wants to reset all lockouts
 *
 * @returns Number of rate limit entries cleared
 */
export async function clearAllRateLimits(): Promise<number> {
  try {
    const clearedCount = await scanAndDeleteKeys('ratelimit:*')

    logMessage(`[SESSION_INVALIDATION] Cleared ${clearedCount} rate limit counters`)
    return clearedCount
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error clearing rate limits:', error)
    throw error
  }
}

/**
 * Invalidate all share token sessions for a specific project
 * by revoking their sessionIds in Redis
 *
 * Use when:
 * - Project auth mode changes
 * - Project password changes
 * - Project security settings change
 *
 * @param projectId - The project ID to invalidate sessions for
 * @returns Number of sessions invalidated
 */
export async function invalidateShareTokensByProject(projectId: string): Promise<number> {
  try {
    await getRedis().setex(
      shareRevokedBeforeProjectKey(projectId),
      SHARE_REVOKED_BEFORE_TTL_SECONDS,
      Date.now().toString()
    )

    const sessions = await prisma.sharePageAccess.findMany({
      where: { projectId, createdAt: { gte: recentShareSessionCutoff() } },
      select: { sessionId: true },
      distinct: ['sessionId']
    })

    const invalidated = await revokeShareSessions(sessions.map((session) => session.sessionId))
    logMessage(`[SESSION_INVALIDATION] Invalidated ${invalidated} share sessions for project ${projectId}`)
    return invalidated
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error invalidating share sessions:', error)
    throw error
  }
}

/**
 * Invalidate all known share sessions globally.
 *
 * Use when:
 * - Session timeout duration changes
 * - Hotlink protection becomes more restrictive
 * - Global security policy changes
 *
 * @returns Number of share sessions invalidated
 */
export async function invalidateAllShareSessions(): Promise<number> {
  try {
    await getRedis().setex(
      SHARE_REVOKED_BEFORE_ALL_KEY,
      SHARE_REVOKED_BEFORE_TTL_SECONDS,
      Date.now().toString()
    )

    const sessions = await prisma.sharePageAccess.findMany({
      where: { createdAt: { gte: recentShareSessionCutoff() } },
      select: { sessionId: true },
      distinct: ['sessionId']
    })

    const invalidated = await revokeShareSessions(sessions.map((session) => session.sessionId))
    logMessage(`[SESSION_INVALIDATION] Invalidated ALL ${invalidated} share sessions globally`)
    return invalidated
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error invalidating all share sessions:', error)
    throw error
  }
}

/**
 * Check if a share session is revoked
 * @param sessionId - The session ID to check
 * @returns true if session is revoked
 */
export async function isShareSessionRevoked(sessionId: string): Promise<boolean> {
  if (isReusableSessionId(sessionId)) return false

  try {
    const redis = getRedis()
    const exists = await redis.exists(`revoked:share_session:${sessionId}`)
    return exists === 1
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error checking session revocation:', error)
    return true // Fail closed: deny access if Redis is unavailable
  }
}

/**
 * Check if share access was invalidated, for the project, the recipient or
 * globally, after a token was issued. Does not depend on the session having
 * been recorded.
 * @param projectId - The project the token belongs to
 * @param issuedAtMs - When the token was issued (epoch ms)
 * @param recipientId - The recipient the token was issued to, if any
 * @returns true if the token predates an invalidation
 */
export async function isShareAccessRevokedSince(
  projectId: string,
  issuedAtMs: number,
  recipientId?: string
): Promise<boolean> {
  try {
    const keys = [shareRevokedBeforeProjectKey(projectId), SHARE_REVOKED_BEFORE_ALL_KEY]
    if (recipientId) keys.push(shareRevokedBeforeRecipientKey(recipientId))

    const cutoffs = await getRedis().mget(...keys)
    const cutoff = Math.max(...cutoffs.map((value) => Number(value) || 0))
    return issuedAtMs < cutoff
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error checking share invalidation time:', error)
    return true // Fail closed: deny access if Redis is unavailable
  }
}

/**
 * Invalidate all admin sessions for a specific user
 *
 * Use when:
 * - Admin user is deleted
 * - Admin passkey is deleted (security measure)
 * - Admin account is compromised
 * - Security-sensitive changes to admin account
 *
 * @param userId - The admin user ID to invalidate sessions for
 */
export async function invalidateAdminSessions(userId: string): Promise<void> {
  try {
    await revokeAllUserTokens(userId)
    logMessage(`[SESSION_INVALIDATION] Invalidated all admin sessions for user ${userId}`)
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error invalidating admin sessions:', error)
    throw error
  }
}

/**
 * Invalidate share tokens already issued to a project recipient.
 *
 * Use when:
 * - The recipient is removed from the project
 * - The recipient's email changes
 *
 * @param recipientId - The project recipient whose tokens should stop working
 */
export async function invalidateShareTokensByRecipient(recipientId: string): Promise<void> {
  try {
    await getRedis().setex(
      shareRevokedBeforeRecipientKey(recipientId),
      SHARE_REVOKED_BEFORE_TTL_SECONDS,
      Date.now().toString()
    )
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error invalidating recipient share tokens:', error)
    throw error
  }
}

/**
 * Invalidate recorded share sessions for a specific email across all projects.
 * Only sessions recorded by share analytics are found; pair with
 * invalidateShareTokensByRecipient when a recipient loses access.
 *
 * @param email - The email address whose sessions should be invalidated
 * @returns Number of sessions invalidated
 */
export async function invalidateSessionsByEmail(email: string): Promise<number> {
  try {
    const sessions = await prisma.sharePageAccess.findMany({
      where: {
        email: {
          equals: email,
          mode: 'insensitive'
        }
      },
      select: { sessionId: true },
      distinct: ['sessionId']
    })

    const invalidated = await revokeShareSessions(sessions.map((session) => session.sessionId))
    logMessage(`[SESSION_INVALIDATION] Invalidated ${invalidated} sessions for email ${email}`)
    return invalidated
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error invalidating sessions by email:', error)
    throw error
  }
}

async function revokeShareSessions(allSessionIds: string[]): Promise<number> {
  const sessionIds = allSessionIds.filter((sessionId) => !isReusableSessionId(sessionId))
  if (sessionIds.length === 0) return 0

  const redis = getRedis()
  const ttl = 7 * 24 * 60 * 60 // 7 days in seconds
  const pipeline = redis.pipeline()

  for (const sessionId of sessionIds) {
    pipeline.setex(`revoked:share_session:${sessionId}`, ttl, '1')
  }

  await pipeline.exec()
  return sessionIds.length
}

/**
 * Clear pending passkey challenges for a user
 *
 * Use when:
 * - User's passkey is deleted (prevent pending registrations)
 * - Security concern with user's passkeys
 *
 * @param userId - The user ID whose challenges should be cleared
 */
export async function clearPasskeyChallenges(userId: string): Promise<void> {
  try {
    const redis = getRedis()
    const pipeline = redis.pipeline()

    // Clear both registration and authentication challenges
    pipeline.del(`passkey:challenge:register:${userId}`)
    pipeline.del(`passkey:challenge:auth:${userId}`)

    await pipeline.exec()

    logMessage(`[SESSION_INVALIDATION] Cleared passkey challenges for user ${userId}`)
  } catch (error) {
    logError('[SESSION_INVALIDATION] Error clearing passkey challenges:', error)
    throw error
  }
}
