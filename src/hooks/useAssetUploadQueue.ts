import { useState, useRef, useCallback, useEffect } from 'react'
import * as tus from 'tus-js-client'
import { apiPost, apiDelete } from '@/lib/api-client'
import { getAccessToken } from '@/lib/token-store'
import { getTusUploadErrorMessage, createTusAfterResponseHandler, createTusShouldRetryHandler, resetTusAuthRetry } from '@/lib/tus-error'
import { getTusChunkSizeBytes, TUS_RETRY_DELAYS_MS } from '@/lib/transfer-tuning'
import {
  ensureFreshUploadOnContextChange,
  clearFileContext,
  getUploadMetadata,
  storeUploadMetadata,
  clearUploadMetadata,
  clearTUSFingerprint,
  isStaleResumeError,
} from '@/lib/tus-context'
import { useS3MultipartUpload } from '@/hooks/useS3MultipartUpload'
import { useStorageProvider } from '@/components/StorageConfigProvider'
import { randomId } from '@/lib/random-id'

export interface QueuedUpload {
  id: string
  file: File
  category: string
  assetId: string | null
  videoId: string

  status: 'queued' | 'uploading' | 'paused' | 'completed' | 'error'
  progress: number
  uploadSpeed: number
  error: string | null
}

interface UseAssetUploadQueueOptions {
  videoId: string
  maxConcurrent?: number
  onUploadComplete?: () => void
}

export function useAssetUploadQueue({
  videoId,
  maxConcurrent = 3,
  onUploadComplete
}: UseAssetUploadQueueOptions) {
  const [queue, setQueue] = useState<QueuedUpload[]>([])
  const uploadRefsMap = useRef<Map<string, tus.Upload>>(new Map())
  const assetIdsMap = useRef<Map<string, string>>(new Map())
  const s3AbortKeysMap = useRef<Map<string, string>>(new Map())
  const cancelledIds = useRef<Set<string>>(new Set())
  const queueRef = useRef(queue)
  const { startUpload: startS3Upload, abortUpload: abortS3Upload, pauseUpload: pauseS3Upload, resumeUpload: resumeS3Upload } = useS3MultipartUpload()
  const storageProvider = useStorageProvider()

  useEffect(() => {
    queueRef.current = queue
  }, [queue])

  const addToQueue = useCallback((file: File, category: string): string => {
    const uploadId = `upload-${randomId()}`

    const newUpload: QueuedUpload = {
      id: uploadId,
      file,
      category,
      assetId: null,
      videoId,
      status: 'queued',
      progress: 0,
      uploadSpeed: 0,
      error: null,
    }

    setQueue(prev => [...prev, newUpload])

    return uploadId
  }, [videoId])

  const hasActiveUploads = queue.some(u =>
    u.status === 'uploading' || u.status === 'queued' || u.status === 'paused'
  )

  useEffect(() => {
    if (hasActiveUploads) {
      const handleBeforeUnload = (e: BeforeUnloadEvent) => {
        e.preventDefault()
        e.returnValue = '' // Chrome requires returnValue to be set
        return '' // Some browsers use the return value
      }

      window.addEventListener('beforeunload', handleBeforeUnload)

      return () => {
        window.removeEventListener('beforeunload', handleBeforeUnload)
      }
    }
  }, [hasActiveUploads])

  const startUpload = useCallback(async (uploadId: string) => {
    const upload = queueRef.current.find(u => u.id === uploadId)
    if (!upload || upload.status === 'uploading') return

    try {
      ensureFreshUploadOnContextChange(upload.file, `${videoId}:${upload.category || 'default'}`)

      const existingMetadata = getUploadMetadata(upload.file)
      const canResumeExisting =
        existingMetadata?.videoId === videoId &&
        !!existingMetadata.assetId &&
        (existingMetadata.category || null) === (upload.category || null)
      let createdAssetRecord = false

      setQueue(prev => prev.map(u =>
        u.id === uploadId
          ? { ...u, status: 'uploading' as const, error: null }
          : u
      ))

      let assetId: string
      if (canResumeExisting) {
        assetId = existingMetadata!.assetId!
        assetIdsMap.current.set(uploadId, assetId)
        storeUploadMetadata(upload.file, {
          videoId,
          assetId,
          category: upload.category,
        })
      } else {
        const response = await apiPost(`/api/videos/${videoId}/assets`, {
          fileName: upload.file.name,
          fileSize: upload.file.size,
          category: upload.category || null,
        })

        assetId = response.assetId

        if (cancelledIds.current.has(uploadId)) {
          try { await apiDelete(`/api/videos/${videoId}/assets/${assetId}`) } catch {}
          return
        }

        assetIdsMap.current.set(uploadId, assetId)
        createdAssetRecord = true

        storeUploadMetadata(upload.file, {
          videoId,
          assetId,
          category: upload.category,
        })
      }

      let lastLoaded = 0
      let lastTime = Date.now()
      const handleProgress = (bytesUploaded: number, bytesTotal: number) => {
        const percentage = Math.round((bytesUploaded / bytesTotal) * 100)

        const now = Date.now()
        const timeDiff = (now - lastTime) / 1000
        let speedMBps = 0
        if (timeDiff > 0.5) {
          speedMBps = ((bytesUploaded - lastLoaded) / timeDiff) / (1024 * 1024)
          lastLoaded = bytesUploaded
          lastTime = now
        }

        setQueue(prev => {
          const current = prev.find(u => u.id === uploadId)
          if (!current) return prev
          // Keep last stable speed to avoid flicker between 0 and a value
          const uploadSpeed = speedMBps > 0.05 ? Math.round(speedMBps * 10) / 10 : current.uploadSpeed
          if (current.progress === percentage && current.uploadSpeed === uploadSpeed) return prev
          return prev.map(u => u.id === uploadId ? { ...u, progress: percentage, uploadSpeed } : u)
        })
      }

      // Start upload — S3 direct or TUS
      if (storageProvider === 's3') {
        // ── S3 direct multipart upload ──────────────────────────────────────
        const s3Key = `s3-asset-${uploadId}`
        s3AbortKeysMap.current.set(uploadId, s3Key)

        await startS3Upload(
          upload.file,
          { assetId },
          {
            onProgress: handleProgress,
            onSuccess: () => {
              setQueue(prev => prev.map(u =>
                u.id === uploadId
                  ? { ...u, status: 'completed' as const, progress: 100 }
                  : u
              ))
              s3AbortKeysMap.current.delete(uploadId)
              assetIdsMap.current.delete(uploadId)
              clearFileContext(upload.file)
              clearUploadMetadata(upload.file)
              onUploadComplete?.()
            },
            onError: async (err) => {
              let errorMessage = err.message
              const currentAssetId = assetIdsMap.current.get(uploadId)
              if (canResumeExisting && isStaleResumeError(null, err.message)) {
                clearUploadMetadata(upload.file)
                clearTUSFingerprint(upload.file)
                errorMessage = 'Upload session expired. Please restart the upload.'
              } else if (currentAssetId && createdAssetRecord) {
                try { await apiDelete(`/api/videos/${videoId}/assets/${currentAssetId}`) } catch {}
                clearUploadMetadata(upload.file)
              }
              setQueue(prev => prev.map(u =>
                u.id === uploadId ? { ...u, status: 'error' as const, error: errorMessage } : u
              ))
              s3AbortKeysMap.current.delete(uploadId)
              assetIdsMap.current.delete(uploadId)
            },
          },
          s3Key
        )
      } else {
        // ── TUS resumable upload ─────────────────────────────────────────────
        const tusRef: { current: tus.Upload | null } = { current: null }

      const tusUpload = new tus.Upload(upload.file, {
        endpoint: `${window.location.origin}/api/uploads`,
        retryDelays: TUS_RETRY_DELAYS_MS,
        metadata: {
          filename: upload.file.name,
          filetype: upload.file.type || 'application/octet-stream',
          assetId: assetId,
        },
        chunkSize: getTusChunkSizeBytes(upload.file.size),
        storeFingerprintForResuming: true,
        removeFingerprintOnSuccess: true,

        onAfterResponse: createTusAfterResponseHandler(tusRef),
        onShouldRetry: createTusShouldRetryHandler(tusRef),

        onProgress: handleProgress,

        onSuccess: () => {
          resetTusAuthRetry(tusRef.current)

          setQueue(prev => prev.map(u =>
            u.id === uploadId
              ? { ...u, status: 'completed' as const, progress: 100 }
              : u
          ))

          uploadRefsMap.current.delete(uploadId)
          assetIdsMap.current.delete(uploadId)

          // Clear file context since upload completed
          clearFileContext(upload.file)
          clearUploadMetadata(upload.file)
          clearTUSFingerprint(upload.file)

          if (onUploadComplete) {
            onUploadComplete()
          }

          // useEffect will auto-start next queued upload
        },

        onError: async (error) => {
          let errorMessage = getTusUploadErrorMessage(error)

          const originalResponse = (error as any)?.originalResponse
          const statusCode = originalResponse?.getStatus?.()
          const errorText = `${(error as any)?.message || ''}\n${originalResponse?.getBody?.() || ''}`

          const currentAssetId = assetIdsMap.current.get(uploadId)
          if (currentAssetId) {
            // If resume session is gone, clear local resume data and keep the DB record (user can retry fresh)
            if (canResumeExisting && isStaleResumeError(statusCode, errorText)) {
              clearUploadMetadata(upload.file)
              clearTUSFingerprint(upload.file)
              errorMessage = 'Upload session expired. Please restart the upload.'
            } else if (createdAssetRecord) {
              try {
                await apiDelete(`/api/videos/${videoId}/assets/${currentAssetId}`)
              } catch {}
              clearUploadMetadata(upload.file)
              clearTUSFingerprint(upload.file)
            }
            assetIdsMap.current.delete(uploadId)
          }

          setQueue(prev => prev.map(u =>
            u.id === uploadId
              ? { ...u, status: 'error' as const, error: errorMessage }
              : u
          ))

          resetTusAuthRetry(tusRef.current)
          uploadRefsMap.current.delete(uploadId)
        },

        onBeforeRequest: (req) => {
          const xhr = req.getUnderlyingObject()
          xhr.withCredentials = true

          const token = getAccessToken()
          if (token) {
            xhr.setRequestHeader('Authorization', `Bearer ${token}`)
          }
        },
      })

      tusRef.current = tusUpload

      const previousUploads = await tusUpload.findPreviousUploads()
      if (previousUploads.length > 0) {
        tusUpload.resumeFromPreviousUpload(previousUploads[0])
      } else if (!createdAssetRecord && canResumeExisting) {
        // We expected to resume but no session exists; clear stale metadata so next attempt starts fresh
        clearUploadMetadata(upload.file)
        clearTUSFingerprint(upload.file)
      }

      if (cancelledIds.current.has(uploadId)) return

      uploadRefsMap.current.set(uploadId, tusUpload)
      tusUpload.start()
      } // end TUS else block
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Upload failed'
      setQueue(prev => prev.map(u =>
        u.id === uploadId
          ? { ...u, status: 'error' as const, error: errorMessage }
          : u
      ))
    }
  }, [videoId, onUploadComplete, storageProvider, startS3Upload])

  useEffect(() => {
    // A paused upload keeps its slot, so resuming it never exceeds the limit
    const slotsInUse = queue.filter(u => u.status === 'uploading' || u.status === 'paused').length
    const queuedUploads = queue.filter(u => u.status === 'queued')

    if (slotsInUse < maxConcurrent && queuedUploads.length > 0) {
      const slotsAvailable = maxConcurrent - slotsInUse
      const uploadsToStart = queuedUploads.slice(0, slotsAvailable)

      uploadsToStart.forEach(upload => {
        startUpload(upload.id)
      })
    }
  }, [queue, maxConcurrent, startUpload])

  const pauseUpload = useCallback((uploadId: string) => {
    if (storageProvider === 's3') {
      const s3Key = s3AbortKeysMap.current.get(uploadId)
      if (s3Key) {
        pauseS3Upload(s3Key)
        setQueue(prev => prev.map(u =>
          u.id === uploadId ? { ...u, status: 'paused' as const } : u
        ))
      }
    } else {
      const tusUpload = uploadRefsMap.current.get(uploadId)
      if (tusUpload) {
        tusUpload.abort()
        setQueue(prev => prev.map(u =>
          u.id === uploadId ? { ...u, status: 'paused' as const } : u
        ))
      }
    }
  }, [storageProvider, pauseS3Upload])

  const resumeUpload = useCallback((uploadId: string) => {
    if (storageProvider === 's3') {
      const s3Key = s3AbortKeysMap.current.get(uploadId)
      if (s3Key) {
        resumeS3Upload(s3Key)
        setQueue(prev => prev.map(u =>
          u.id === uploadId ? { ...u, status: 'uploading' as const } : u
        ))
      }
    } else {
      const tusUpload = uploadRefsMap.current.get(uploadId)
      if (tusUpload) {
        tusUpload.start()
        setQueue(prev => prev.map(u =>
          u.id === uploadId ? { ...u, status: 'uploading' as const } : u
        ))
      }
    }
  }, [storageProvider, resumeS3Upload])

  const cancelUpload = useCallback(async (uploadId: string) => {
    cancelledIds.current.add(uploadId)

    if (storageProvider === 's3') {
      const s3Key = s3AbortKeysMap.current.get(uploadId)
      if (s3Key) {
        await abortS3Upload(s3Key)
        s3AbortKeysMap.current.delete(uploadId)
      }
    } else {
      const tusUpload = uploadRefsMap.current.get(uploadId)
      if (tusUpload) {
        tusUpload.abort(true)
      }
      uploadRefsMap.current.delete(uploadId)
    }

    const assetId = assetIdsMap.current.get(uploadId)
    if (assetId) {
      try {
        await apiDelete(`/api/videos/${videoId}/assets/${assetId}`)
      } catch {}
    }

    assetIdsMap.current.delete(uploadId)

    setQueue(prev => prev.filter(u => u.id !== uploadId))

    const upload = queueRef.current.find(u => u.id === uploadId)
    if (upload) {
      clearUploadMetadata(upload.file)
      clearTUSFingerprint(upload.file)
      clearFileContext(upload.file)
    }

    // useEffect will auto-start next queued upload
  }, [videoId, abortS3Upload, storageProvider])

  const removeCompleted = useCallback((uploadId: string) => {
    setQueue(prev => prev.filter(u => u.id !== uploadId))
  }, [])

  const clearCompleted = useCallback(() => {
    setQueue(prev => prev.filter(u => u.status !== 'completed'))
  }, [])

  // Retry failed upload — sets status to 'queued' so the auto-start useEffect picks it up
  const retryUpload = useCallback((uploadId: string) => {
    setQueue(prev => prev.map(u =>
      u.id === uploadId
        ? { ...u, status: 'queued' as const, error: null, progress: 0, uploadSpeed: 0 }
        : u
    ))
  }, [])

  const stats = {
    total: queue.length,
    queued: queue.filter(u => u.status === 'queued').length,
    uploading: queue.filter(u => u.status === 'uploading').length,
    paused: queue.filter(u => u.status === 'paused').length,
    completed: queue.filter(u => u.status === 'completed').length,
    error: queue.filter(u => u.status === 'error').length,
  }

  return {
    queue,
    stats,
    hasActiveUploads,
    addToQueue,
    pauseUpload,
    resumeUpload,
    cancelUpload,
    removeCompleted,
    clearCompleted,
    retryUpload,
  }
}
