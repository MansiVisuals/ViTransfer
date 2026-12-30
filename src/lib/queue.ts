import { Queue } from 'bullmq'
import { getRedisForQueue } from './redis'

export interface VideoProcessingJob {
  videoId: string
  originalStoragePath: string
  projectId: string
}

export interface AssetProcessingJob {
  assetId: string
  storagePath: string
  expectedCategory?: string
}

export interface ProjectUploadProcessingJob {
  uploadId: string
  storagePath: string
  projectId: string
}

export interface PhotoProcessingJob {
  photoId: string
  storagePath: string
}

export interface ExternalNotificationJob {
  // When set, worker sends only to these destinations (used for tests).
  destinationIds?: string[]

  // Set by the worker before a retry: the destinations that have not received the
  // notification yet, so one that already has it is not sent it again.
  retryDestinationIds?: string[]

  // Used for subscription matching and logging.
  eventType: string

  title: string
  body: string
  notifyType?: 'info' | 'success' | 'warning' | 'failure'
}

export interface CleanPreviewJob {
  videoId: string
  projectId: string
  originalStoragePath: string
  resolution: string // "720p", "1080p", or "2160p"
}

// Queues are created on first use so that nothing connects to Redis during the build
const queues = new Map<string, Queue>()

function getQueue<T>(name: string, attempts: number = 3): Queue<T> {
  // Don't create queue during build phase
  if (process.env.NEXT_PHASE === 'phase-production-build') {
    throw new Error('Queue not available during build phase')
  }

  let queue = queues.get(name)
  if (!queue) {
    queue = new Queue(name, {
      connection: getRedisForQueue(),
      defaultJobOptions: {
        attempts,
        backoff: {
          type: 'exponential',
          delay: 2000,
        },
        removeOnComplete: {
          age: 3600, // keep completed jobs for 1 hour
        },
        removeOnFail: {
          age: 86400, // keep failed jobs for 24 hours
        },
      },
    })
    queues.set(name, queue)
  }
  return queue as Queue<T>
}

export function getVideoQueue(): Queue<VideoProcessingJob> {
  return getQueue<VideoProcessingJob>('video-processing')
}

export function getAssetQueue(): Queue<AssetProcessingJob> {
  return getQueue<AssetProcessingJob>('asset-processing')
}

export function getProjectUploadQueue(): Queue<ProjectUploadProcessingJob> {
  return getQueue<ProjectUploadProcessingJob>('project-upload-processing')
}

export function getPhotoQueue(): Queue<PhotoProcessingJob> {
  return getQueue<PhotoProcessingJob>('photo-processing')
}

export function getExternalNotificationQueue(): Queue<ExternalNotificationJob> {
  return getQueue<ExternalNotificationJob>('external-notifications', 5)
}

export function getCleanPreviewQueue(): Queue<CleanPreviewJob> {
  return getQueue<CleanPreviewJob>('clean-preview-processing')
}

/**
 * Queue the preview without watermark that an approved video is played from.
 * Only needed when approved playback uses previews and those carry a watermark.
 * Throws if the job cannot be queued; an approval must not fail on that.
 */
export async function queueCleanPreview(
  project: { id: string; usePreviewForApprovedPlayback: boolean; watermarkEnabled: boolean; previewResolution: string },
  video: { id: string; originalStoragePath: string }
): Promise<boolean> {
  if (!project.usePreviewForApprovedPlayback || !project.watermarkEnabled) return false

  await getCleanPreviewQueue().add('generate-clean-preview', {
    videoId: video.id,
    projectId: project.id,
    originalStoragePath: video.originalStoragePath,
    resolution: project.previewResolution,
  })
  return true
}

// Export for backward compatibility, but use getter in new code
export const videoQueue = new Proxy({} as Queue<VideoProcessingJob>, {
  get(_target, prop) {
    return getVideoQueue()[prop as keyof Queue<VideoProcessingJob>]
  }
})
