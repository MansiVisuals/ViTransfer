import { prisma } from '../lib/db'
import { getEmailSettings, getRecipientLocales, sendEmail } from '../lib/email'
import { generateNotificationSummaryEmail } from '../lib/email-templates'
import { getProjectRecipients } from '../lib/recipients'
import { buildShareUrl, getAppUrl } from '../lib/url'
import { dropQueuedClientNotifications } from '../lib/notifications'
import { buildUnsubscribeUrl, generateRecipientUnsubscribeToken } from '../lib/unsubscribe'
import {
  MAX_ATTEMPTS,
  getDueSendTime,
  getPeriodString,
  normalizeNotificationDataTimecode,
  partitionCancelledNotifications,
  sendNotificationsWithRetry,
} from './notification-helpers'
import { logError, logMessage } from '../lib/logging'

const PENDING_FOR_CLIENTS = {
  sentToClients: false,
  clientFailed: false,
  clientAttempts: { lt: MAX_ATTEMPTS }
}

/**
 * Process client notification summaries
 * Sends notifications to clients for admin replies based on schedule
 */
export async function processClientNotifications() {
  try {
    const emailSettings = await getEmailSettings()
    const companyName = emailSettings.companyName || 'ViTransfer'

    const now = new Date()
    const timeStr = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`
    logMessage(`[CLIENT] Checking for summaries to send (time: ${timeStr})`)

    // Get all projects with pending client notifications. The rows themselves
    // are loaded only for a project whose summary is due.
    const projects = await prisma.project.findMany({
      where: {
        notificationQueue: { some: PENDING_FOR_CLIENTS }
      },
      select: {
        id: true,
        title: true,
        slug: true,
        clientNotificationSchedule: true,
        clientNotificationTime: true,
        clientNotificationDay: true,
        lastClientNotificationSent: true,
        photoOnlyShare: true,
        _count: {
          select: { notificationQueue: { where: PENDING_FOR_CLIENTS } }
        }
      }
    })

    if (projects.length === 0) {
      logMessage('[CLIENT] No projects with pending notifications')
      return
    }

    logMessage(`[CLIENT] Found ${projects.length} project(s) with unsent notifications`)

    let baseUrl: string | undefined

    for (const project of projects) {
      const pending = project._count.notificationQueue
      logMessage(`[CLIENT] "${project.title}": ${project.clientNotificationSchedule} at ${project.clientNotificationTime || 'N/A'} (${pending} pending)`)

      if (project.photoOnlyShare) {
        const queued = await prisma.notificationQueue.findMany({
          where: { projectId: project.id, ...PENDING_FOR_CLIENTS },
          select: { id: true }
        })
        await dropQueuedClientNotifications(queued)
        logMessage('[CLIENT]   Skip - photo-only delivery, pending video notifications dropped')
        continue
      }

      if (project.clientNotificationSchedule === 'IMMEDIATE') {
        logMessage('[CLIENT]   Skip - IMMEDIATE notifications sent instantly')
        continue
      }

      // Check if it's time to send based on project schedule
      const sendTime = getDueSendTime(
        project.clientNotificationSchedule,
        project.clientNotificationTime,
        project.clientNotificationDay,
        project.lastClientNotificationSent,
        now
      )

      if (!sendTime) {
        const lastSentStr = project.lastClientNotificationSent
          ? new Date(project.lastClientNotificationSent).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
          : 'never'
        logMessage(`[CLIENT]   Wait - last sent ${lastSentStr}`)
        continue
      }

      const pendingNotifications = await prisma.notificationQueue.findMany({
        where: {
          projectId: project.id,
          ...PENDING_FOR_CLIENTS,
          createdAt: { lte: sendTime }
        },
        orderBy: { createdAt: 'asc' }
      })

      if (pendingNotifications.length === 0) {
        logMessage('[CLIENT]   Wait - nothing was queued before the last scheduled time')
        continue
      }

      logMessage(`[CLIENT]   Sending summary now...`)

      // Get recipients with notifications enabled
      const allRecipients = await getProjectRecipients(project.id)
      const recipients = allRecipients.filter(r => r.receiveNotifications && r.email)

      if (recipients.length === 0) {
        logMessage(`[CLIENT]   No recipients with notifications enabled, skipping`)
        continue
      }

      const period = getPeriodString(project.clientNotificationSchedule)
      baseUrl ??= await getAppUrl()
      const shareUrl = buildShareUrl(baseUrl, project.slug)

      // Filter out cancelled notifications
      const { validNotifications, cancelledIds: cancelledNotificationIds } =
        await partitionCancelledNotifications(pendingNotifications)

      // Clean up cancelled notifications from queue
      if (cancelledNotificationIds.length > 0) {
        await prisma.notificationQueue.deleteMany({
          where: { id: { in: cancelledNotificationIds } }
        })
        logMessage(`[CLIENT]   Removed ${cancelledNotificationIds.length} cancelled notification(s)`)
      }

      if (validNotifications.length === 0) {
        logMessage(`[CLIENT]   No valid notifications to send (all cancelled)`)
        continue
      }

      const notificationIds = validNotifications.map(n => n.id)

      logMessage(`[CLIENT]   Sending ${validNotifications.length} notification(s)`)

      // Send summary to each recipient
      const result = await sendNotificationsWithRetry({
        notificationIds,
        isClientNotification: true,
        logPrefix: '[CLIENT]  ',
        send: async () => {
          const notifications = validNotifications.map(n =>
            normalizeNotificationDataTimecode(n.data as any)
          )
          let delivered = 0
          let lastFailure: string | undefined
          const recipientLocales = await getRecipientLocales(recipients.map(r => r.email!))

          for (const recipient of recipients) {
            let unsubscribeUrl: string | undefined
            try {
              const token = generateRecipientUnsubscribeToken({
                recipientId: recipient.id!,
                projectId: project.id,
                recipientEmail: recipient.email!,
              })
              unsubscribeUrl = buildUnsubscribeUrl(new URL(shareUrl).origin, token)
            } catch {
              unsubscribeUrl = undefined
            }

            const summaryEmail = await generateNotificationSummaryEmail({
              companyName,
              accentColor: emailSettings.accentColor || undefined,
              projectTitle: project.title,
              shareUrl,
              recipientName: recipient.name || recipient.email!,
              recipientEmail: recipient.email!,
              period,
              notifications,
              unsubscribeUrl,
              locale: recipientLocales.get(recipient.email!),
            })

            const result = await sendEmail({
              to: recipient.email!,
              subject: summaryEmail.subject,
              html: summaryEmail.html,
            })

            if (result.success) {
              delivered++
              logMessage(`[CLIENT]     Sent to ${recipient.name || recipient.email}`)
            } else {
              lastFailure = `Failed to send to ${recipient.email}: ${result.error}`
              logError(`[CLIENT]     ${lastFailure}`)
            }
          }

          // Retrying the batch resends to everyone, so it only fails when nobody received it.
          if (delivered === 0 && lastFailure) throw new Error(lastFailure)
        }
      })

      // Update project last sent timestamp on success
      if (result.success) {
        await prisma.project.update({
          where: { id: project.id },
          data: { lastClientNotificationSent: now }
        })
        logMessage(`[CLIENT]   Summary sent (${validNotifications.length} items to ${recipients.length} recipient(s))`)
      }
    }

    logMessage('[CLIENT] Check completed')
  } catch (error) {
    logError('[CLIENT] Error processing notifications:', error)
  }
}
