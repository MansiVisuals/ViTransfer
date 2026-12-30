import { prisma } from '../lib/db'
import { getRedis } from '../lib/redis'
import { secondsToTimecode, parseTimecodeInput, isValidTimecode } from '../lib/timecode'
import { logError, logMessage } from '../lib/logging'

export const MAX_ATTEMPTS = 3

/** Get period description string for email template */
export function getPeriodString(schedule: string): string {
  switch (schedule) {
    case 'HOURLY':
      return 'in the last hour'
    case 'DAILY':
      return 'today'
    case 'WEEKLY':
      return 'this week'
    default:
      return 'recently'
  }
}

/**
 * Scheduled send time a summary is due for (CRON-like scheduling), or null when
 * none is due. A summary covers what was queued up to that time; later entries
 * wait for the next one.
 * TZ Note: All Date operations use container's TZ (set via TZ env var in docker-compose).
 */
export function getDueSendTime(
  schedule: string,
  time: string | null,
  day: number | null,
  lastSent: Date | null,
  now: Date
): Date | null {
  const getTargetTime = (): Date | null => {
    switch (schedule) {
      case 'HOURLY':
        const hourTarget = new Date(now)
        hourTarget.setMinutes(0, 0, 0)
        return hourTarget

      case 'DAILY':
        if (!time) return null
        const [dailyHour, dailyMin] = time.split(':').map(Number)
        const dailyTarget = new Date(now)
        dailyTarget.setHours(dailyHour, dailyMin, 0, 0)
        return dailyTarget

      case 'WEEKLY':
        if (!time || day === null) return null
        const [weeklyHour, weeklyMin] = time.split(':').map(Number)
        const weeklyTarget = new Date(now)
        weeklyTarget.setHours(weeklyHour, weeklyMin, 0, 0)
        // Calculate most recent occurrence of the configured day
        const currentDay = now.getDay()
        let daysBack = currentDay - day
        if (daysBack < 0) daysBack += 7
        if (daysBack === 0 && now < weeklyTarget) daysBack = 7
        weeklyTarget.setDate(weeklyTarget.getDate() - daysBack)
        return weeklyTarget

      default:
        return null
    }
  }

  const target = getTargetTime()
  if (!target) return null

  // Not past target time yet
  if (now < target) return null

  // Already sent after this target
  if (lastSent && lastSent >= target) return null

  return target
}

/** Split queued notifications into those to send and the ids whose comment was cancelled. */
export async function partitionCancelledNotifications<T extends { id: string; data: unknown }>(
  notifications: T[]
): Promise<{ validNotifications: T[]; cancelledIds: string[] }> {
  const commentIdOf = (notification: T): string | undefined => (notification.data as any).commentId || undefined
  const commentIds = Array.from(new Set(notifications.map(commentIdOf).filter((id): id is string => !!id)))

  const cancelledComments = new Set<string>()
  if (commentIds.length > 0) {
    const flags = await getRedis().mget(commentIds.map(id => `comment_cancelled:${id}`))
    flags.forEach((flag, index) => {
      if (flag) cancelledComments.add(commentIds[index])
    })
  }

  const validNotifications: T[] = []
  const cancelledIds: string[] = []
  for (const notification of notifications) {
    const commentId = commentIdOf(notification)
    if (commentId && cancelledComments.has(commentId)) {
      cancelledIds.push(notification.id)
    } else {
      validNotifications.push(notification)
    }
  }

  return { validNotifications, cancelledIds }
}

/**
 * Normalize queued notification payloads to include HH:MM:SS:FF timecode format.
 * Older queue entries stored a numeric timestamp; convert those on the fly.
 */
export function normalizeNotificationDataTimecode(data: any) {
  if (!data) return data

  const normalized = { ...data }

  const normalizeValue = (value: any) => {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (isValidTimecode(trimmed)) return trimmed
      if (!Number.isNaN(Number(trimmed)) && !trimmed.includes(':')) {
        return secondsToTimecode(parseFloat(trimmed), 24)
      }
      try {
        return parseTimecodeInput(trimmed, 24)
      } catch {
        return trimmed
      }
    }
    if (typeof value === 'number') {
      return secondsToTimecode(value, 24)
    }
    return value
  }

  if (!normalized.timecode && normalized.timestamp !== undefined) {
    normalized.timecode = normalizeValue(normalized.timestamp)
  } else if (normalized.timecode) {
    normalized.timecode = normalizeValue(normalized.timecode)
  }

  if (normalized.parentComment) {
    const parent = normalized.parentComment as any
    if (!parent.timecode && parent.timestamp !== undefined) {
      normalized.parentComment = {
        ...parent,
        timecode: normalizeValue(parent.timestamp),
      }
    } else if (parent.timecode) {
      normalized.parentComment = {
        ...parent,
        timecode: normalizeValue(parent.timecode),
      }
    }
  }

  return normalized
}

/**
 * Send one batch of queued notifications and record the outcome on its rows.
 * DRY helper used by both admin and client notification processing.
 * A failed batch stays queued until each row has used MAX_ATTEMPTS attempts.
 */
export async function sendNotificationsWithRetry(config: {
  notificationIds: string[]
  isClientNotification: boolean
  send: () => Promise<void>
  logPrefix: string
}): Promise<{ success: boolean; lastError?: string }> {
  const { notificationIds, isClientNotification, send, logPrefix } = config
  const attemptsField = isClientNotification ? 'clientAttempts' : 'adminAttempts'
  const batch = { id: { in: notificationIds } }

  // Counted before sending, so an attempt cut short still uses one up
  await prisma.notificationQueue.updateMany({
    where: batch,
    data: { [attemptsField]: { increment: 1 } }
  })

  let sendSuccess = false
  let lastError: string | undefined

  try {
    await send()
    sendSuccess = true
  } catch (error) {
    lastError = error instanceof Error ? error.message : 'Unknown error'
    logError(`${logPrefix} Send failed:`, error)
  }

  if (sendSuccess) {
    await prisma.notificationQueue.updateMany({
      where: batch,
      data: {
        [isClientNotification ? 'sentToClients' : 'sentToAdmins']: true,
        [isClientNotification ? 'clientSentAt' : 'adminSentAt']: new Date(),
        lastError: null
      }
    })
    logMessage(`${logPrefix} Successfully sent`)
    return { success: true }
  }

  // Rows of one batch can be on different attempts, so each goes by its own count
  const exhausted = await prisma.notificationQueue.updateMany({
    where: { ...batch, [attemptsField]: { gte: MAX_ATTEMPTS } },
    data: {
      [isClientNotification ? 'clientFailed' : 'adminFailed']: true,
      lastError: lastError || `Failed after ${MAX_ATTEMPTS} attempts`
    }
  })
  const retrying = await prisma.notificationQueue.updateMany({
    where: { ...batch, [attemptsField]: { lt: MAX_ATTEMPTS } },
    data: { lastError: lastError || 'Send failed' }
  })

  if (exhausted.count > 0) {
    logError(`${logPrefix} ${exhausted.count} notification(s) permanently failed after ${MAX_ATTEMPTS} attempts`)
  }
  if (retrying.count > 0) {
    logMessage(`${logPrefix} ${retrying.count} notification(s) will be retried`)
  }

  return { success: false, lastError }
}
