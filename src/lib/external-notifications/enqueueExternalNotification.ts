import { getExternalNotificationQueue, type ExternalNotificationJob } from '@/lib/queue'
import { sendPushNotifications, createNotificationPayload } from '@/lib/push-notifications'
import type { NotificationEventType } from './constants'
import { logError } from '@/lib/logging'

// Extended job interface with push notification data
interface ExtendedNotificationJob extends ExternalNotificationJob {
  // Additional data for push notification formatting
  pushData?: {
    projectTitle?: string
    videoName?: string
    authorName?: string
    content?: string
    ip?: string
    email?: string
    projectId?: string
    url?: string
    title?: string
    body?: string
  }
}

export async function enqueueExternalNotification(job: ExtendedNotificationJob): Promise<void> {
  // Send push notifications in parallel with queue (fire and forget)
  const sendPush = async () => {
    try {
      const eventType = job.eventType as NotificationEventType

      const pushData = job.pushData || {}

      const payload = await createNotificationPayload(eventType, {
        projectTitle: pushData.projectTitle,
        videoName: pushData.videoName,
        authorName: pushData.authorName,
        content: pushData.content,
        ip: pushData.ip,
        email: pushData.email,
        title: pushData.title,
        body: pushData.body,
      })

      // Add project ID and URL to payload data for click handling
      if (pushData.projectId || pushData.url) {
        payload.data = {
          ...payload.data,
          ...(pushData.projectId && { projectId: pushData.projectId }),
          ...(pushData.url && { url: pushData.url }),
        }
      }

      await sendPushNotifications(eventType, payload)
    } catch (error) {
      // Don't fail the main notification if push fails
      logError('[PUSH-NOTIFICATIONS] Failed to send push:', error)
    }
  }

  // Run push notification in background
  void sendPush()

  // Queue external notification (Apprise)
  try {
    const queue = getExternalNotificationQueue()
    await queue.add('send', job)
  } catch (error) {
    logError('[EXTERNAL-NOTIFICATIONS] Failed to enqueue job', error, {
      eventType: job.eventType,
      destinationCount: job.destinationIds?.length || 0,
    })
    throw error
  }
}
