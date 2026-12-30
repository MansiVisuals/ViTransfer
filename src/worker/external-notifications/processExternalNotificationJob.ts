import { UnrecoverableError, type Job } from 'bullmq'
import { prisma } from '@/lib/db'
import { decrypt } from '@/lib/encryption'
import { formatErrorForLog, logError as baseLogError, logMessage as baseLogMessage, sanitizeLogValue } from '@/lib/logging'
import type { ExternalNotificationJob } from '@/lib/queue'
import { sendAppriseNotification, type AppriseNotificationResult } from '@/worker/external-notifications/sendAppriseNotification'

type Provider = 'GOTIFY' | 'NTFY' | 'PUSHOVER' | 'TELEGRAM'

const VERBOSE = process.env.DEBUG_WORKER === 'true' || process.env.DEBUG_EXTERNAL_NOTIFICATIONS === 'true'

function redactUrlSecrets(message: string): string {
  return message.replace(/\b(gotify|gotifys|ntfy|ntfys|tgram|pover):\/\/\S+/g, (_m, scheme) => `${scheme}://<redacted>`)
}

function log(message: string, extra?: Record<string, unknown>) {
  if (extra && VERBOSE) {
    baseLogMessage('[EXTERNAL-NOTIFICATIONS]', message, extra)
    return
  }
  baseLogMessage('[EXTERNAL-NOTIFICATIONS]', message)
}

function logError(message: string, extra?: Record<string, unknown>) {
  const sanitizedMessage = sanitizeLogValue(message)

  if (extra && VERBOSE) {
    baseLogError(`[EXTERNAL-NOTIFICATIONS] ${sanitizedMessage}`, sanitizeLogValue(JSON.stringify(extra)))
    return
  }
  if (extra?.error !== undefined) {
    const errorValue = typeof extra.error === 'string'
      ? redactUrlSecrets(extra.error)
      : formatErrorForLog(extra.error)
    baseLogError(`[EXTERNAL-NOTIFICATIONS] ${sanitizedMessage}`, sanitizeLogValue(errorValue))
    return
  }

  baseLogError(`[EXTERNAL-NOTIFICATIONS] ${sanitizedMessage}`)
}

function safeTextPreview(text: string, maxLen: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxLen) return normalized
  return `${normalized.slice(0, maxLen)}...`
}

function clampText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  if (maxLen <= 3) return text.slice(0, maxLen)
  return `${text.slice(0, maxLen - 3)}...`
}

function normalizeTelegramText(text: string): string {
  // Telegram providers frequently use HTML/Markdown parse modes; raw `<`/`>` can break sends.
  const normalized = text.replace(/\r\n/g, '\n').replace(/[<>]/g, '')
  return clampText(normalized, 3500)
}

function buildGotifyUrl(baseUrl: string, appToken: string): string {
  const parsed = new URL(baseUrl)
  const schema = parsed.protocol === 'https:' ? 'gotifys' : 'gotify'
  const host = parsed.hostname
  const port = parsed.port ? `:${parsed.port}` : ''
  let path = parsed.pathname || '/'
  if (!path.endsWith('/')) path += '/'
  return `${schema}://${host}${port}${path}${encodeURIComponent(appToken)}`
}

function buildNtfyUrl(serverUrl: string | undefined, topic: string, accessToken?: string): string {
  if (!serverUrl) {
    return `ntfys://${encodeURIComponent(topic)}`
  }

  const parsed = new URL(serverUrl)
  const schema = parsed.protocol === 'https:' ? 'ntfys' : 'ntfy'
  const host = parsed.hostname
  const port = parsed.port ? `:${parsed.port}` : ''
  const auth = accessToken ? `${encodeURIComponent(accessToken)}@` : ''
  return `${schema}://${auth}${host}${port}/${encodeURIComponent(topic)}`
}

function buildPushoverUrl(userKey: string, apiToken: string): string {
  return `pover://${encodeURIComponent(userKey)}@${encodeURIComponent(apiToken)}`
}

function buildTelegramUrl(botToken: string, chatId: string): string {
  return `tgram://${encodeURIComponent(botToken)}/${encodeURIComponent(chatId)}`
}

function parseSecrets(secretsEncrypted: string | null): Record<string, any> | null {
  if (!secretsEncrypted) return null
  try {
    const decrypted = decrypt(secretsEncrypted)
    const parsed = JSON.parse(decrypted)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function buildAppriseUrl(provider: Provider, config: any, secrets: Record<string, any>): string {
  if (provider === 'GOTIFY') {
    return buildGotifyUrl(String(config?.baseUrl || ''), String(secrets.appToken || ''))
  }

  if (provider === 'NTFY') {
    const serverUrl = config?.serverUrl ? String(config.serverUrl) : undefined
    const topic = String(config?.topic || '')
    const accessToken = secrets.accessToken ? String(secrets.accessToken) : undefined
    return buildNtfyUrl(serverUrl, topic, accessToken)
  }

  if (provider === 'PUSHOVER') {
    return buildPushoverUrl(String(secrets.userKey || ''), String(secrets.apiToken || ''))
  }

  if (provider === 'TELEGRAM') {
    return buildTelegramUrl(String(secrets.botToken || ''), String(config?.chatId || ''))
  }

  throw new Error(`Unsupported provider: ${provider}`)
}

function normalizeNotifyType(type?: string): 'info' | 'success' | 'warning' | 'failure' {
  if (type === 'success' || type === 'warning' || type === 'failure') return type
  return 'info'
}

function safeErrorMessage(result: { error?: string } | null): string | null {
  const msg = result?.error
  if (!msg) return null
  return msg.slice(0, 500)
}

async function recordDelivery(destinationId: string, eventType: string, success: boolean, error: string | null) {
  await prisma.notificationDeliveryLog
    .create({
      data: {
        destinationId,
        eventType,
        success,
        error,
      },
    })
    .catch(() => {
      // Avoid failing the job on log errors.
    })
}

/**
 * Send one notification job to its destinations.
 *
 * A destination that fails to deliver is retried by failing the job, after the
 * job has been narrowed to the destinations still outstanding. Jobs addressed to
 * explicit destinations (tests) report their result at once and are not retried.
 */
export async function processExternalNotificationJob(job: Job<ExternalNotificationJob>): Promise<void> {
  const data = job.data
  const jobId = String(job.id ?? '?')
  const startedAt = Date.now()
  const notifyType = normalizeNotifyType(data.notifyType)
  const explicitDestinations = !!data.destinationIds?.length
  const canRetry = !explicitDestinations && job.attemptsMade + 1 < (job.opts.attempts ?? 1)

  log(`Job ${jobId} started`, {
    eventType: data.eventType,
    notifyType,
    destinationIds: explicitDestinations ? data.destinationIds!.length : undefined,
    retrying: data.retryDestinationIds?.length,
    title: data.title,
    bodyPreview: data.body ? safeTextPreview(data.body, 140) : undefined,
  })

  const subscribed = {
    enabled: true,
    subscriptions: {
      some: {
        eventType: data.eventType,
        enabled: true,
      },
    },
  }

  const destinations = await prisma.notificationDestination.findMany({
    where: explicitDestinations
      ? { id: { in: data.destinationIds } }
      : data.retryDestinationIds
        ? { ...subscribed, id: { in: data.retryDestinationIds } }
        : subscribed,
  })

  if (destinations.length === 0) {
    log(`Job ${jobId} skipped (no matching destinations)`, {
      eventType: data.eventType,
    })
    return
  }

  log(`Job ${jobId} sending`, {
    eventType: data.eventType,
    destinations: destinations.length,
  })

  let sentCount = 0
  let failedCount = 0
  const undelivered: Array<{ id: string; error: string }> = []

  for (const dest of destinations) {
    const destStartedAt = Date.now()
    let url: string
    let title: string
    let body: string

    try {
      const provider = dest.provider as Provider
      const secrets = parseSecrets(dest.secretsEncrypted)
      if (provider !== 'NTFY' && !secrets) {
        throw new Error('Missing notification secrets')
      }

      url = buildAppriseUrl(provider, dest.config, secrets || {})
      title = provider === 'TELEGRAM' ? normalizeTelegramText(data.title) : data.title
      body = provider === 'TELEGRAM' ? normalizeTelegramText(data.body) : data.body
    } catch (err) {
      // A destination that cannot be addressed stays broken on a retry
      const error = err instanceof Error ? redactUrlSecrets(err.message) : 'Notification failed'
      failedCount += 1
      logError(`Failed → ${dest.name}`, {
        provider: dest.provider,
        destinationId: dest.id,
        elapsedMs: Date.now() - destStartedAt,
        error,
      })
      await recordDelivery(dest.id, data.eventType, false, error)
      continue
    }

    // Must not throw: an error escaping here would retry the whole job, including
    // the destinations that already received it.
    const result: AppriseNotificationResult = await sendAppriseNotification({
      urls: [url],
      title,
      body,
      notifyType,
      timeoutMs: 10_000,
    }).catch((err) => ({
      success: false,
      error: err instanceof Error ? redactUrlSecrets(err.message) : 'Notification failed',
    }))

    if (result.success) {
      sentCount += 1
      log(`Sent → ${dest.name}`, {
        provider: dest.provider,
        destinationId: dest.id,
        elapsedMs: Date.now() - destStartedAt,
        destinations: result.destinations,
      })
      await recordDelivery(dest.id, data.eventType, true, safeErrorMessage(result))
      continue
    }

    const error = safeErrorMessage(result) || 'Notification failed'
    failedCount += 1
    logError(`Failed → ${dest.name}`, {
      provider: dest.provider,
      destinationId: dest.id,
      elapsedMs: Date.now() - destStartedAt,
      error,
      stderr: result.stderr ? safeTextPreview(result.stderr, 300) : undefined,
    })

    if (canRetry) {
      undelivered.push({ id: dest.id, error })
    } else {
      await recordDelivery(dest.id, data.eventType, false, error)
    }
  }

  log(`Job ${jobId} done`, {
    eventType: data.eventType,
    sent: sentCount,
    failed: failedCount,
    elapsedMs: Date.now() - startedAt,
  })

  if (undelivered.length === 0) return

  try {
    await job.updateData({ ...data, retryDestinationIds: undelivered.map((entry) => entry.id) })
  } catch (err) {
    // Retrying with the job as it was would resend to the destinations that already succeeded
    for (const entry of undelivered) {
      await recordDelivery(entry.id, data.eventType, false, entry.error)
    }
    throw new UnrecoverableError(
      `${undelivered.length} destination(s) failed and the retry could not be scheduled: ${formatErrorForLog(err)}`
    )
  }

  throw new Error(`${undelivered.length} of ${destinations.length} destination(s) failed, retrying`)
}
