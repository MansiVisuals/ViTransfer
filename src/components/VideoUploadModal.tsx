'use client'

import { useState, useRef, useEffect } from 'react'
import { useTranslations } from 'next-intl'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from './ui/dialog'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Upload, Video, X, Plus, Pause, Play, CheckCircle2 } from 'lucide-react'
import { cn, formatFileSize } from '@/lib/utils'
import * as tus from 'tus-js-client'
import { apiPost, apiDelete } from '@/lib/api-client'
import { getAccessToken } from '@/lib/token-store'
import { getTusUploadErrorMessage, createTusAfterResponseHandler, createTusShouldRetryHandler, resetTusAuthRetry } from '@/lib/tus-error'
import { getTusChunkSizeBytes, TUS_RETRY_DELAYS_MS } from '@/lib/transfer-tuning'
import {
  ensureFreshUploadOnContextChange,
  clearFileContext,
  clearTUSFingerprint,
  getUploadMetadata,
  storeUploadMetadata,
  clearUploadMetadata,
  isStaleResumeError,
} from '@/lib/tus-context'
import { checkVideoFileHeader, looksLikeVideoFile } from '@/lib/video-header'
import { useStorageProvider } from '@/components/StorageConfigProvider'
import { useS3MultipartUpload } from '@/hooks/useS3MultipartUpload'

interface PendingUpload {
  id: string
  file: File
  videoName: string
  versionLabel: string
  status: 'pending' | 'queued' | 'uploading' | 'completed' | 'error'
  progress: number
  speed: number
  error?: string
  paused?: boolean
}

// Uploads running at once; the rest of a batch waits as queued. A paused upload keeps its slot.
const MAX_CONCURRENT_UPLOADS = 3

interface VideoUploadModalProps {
  isOpen: boolean
  onClose: () => void
  projectId: string
  /** Called when the video list changed: an upload finished or a cancelled one was removed */
  onUploadComplete: () => void
  /** Files dropped onto the section before the modal opened — queued once per open */
  initialFiles?: File[]
}

export function VideoUploadModal({ isOpen, onClose, projectId, onUploadComplete, initialFiles }: VideoUploadModalProps) {
  const t = useTranslations('videos')
  const tc = useTranslations('common')
  const storageProvider = useStorageProvider()
  const { startUpload: startS3Upload, abortUpload: abortS3Upload, pauseUpload: pauseS3Upload, resumeUpload: resumeS3Upload } = useS3MultipartUpload()
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([])
  const [isDragging, setIsDragging] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const uploadRefs = useRef<Map<string, tus.Upload>>(new Map())
  // Tracks the S3 upload key per item ID so we can abort them on remove
  const s3UploadKeys = useRef<Map<string, string>>(new Map())
  // Prevent infinite loops: auto-recover stale resume metadata at most once per item
  const autoRecoveryAttempted = useRef<Set<string>>(new Set())
  // Video record per uploading item, deleted when that item is cancelled
  const videoIds = useRef<Map<string, string>>(new Map())
  // Lets an upload that is still awaiting a request see that its row was removed
  const removedIds = useRef<Set<string>>(new Set())
  // Queued rows already handed to startUpload, so no row is ever started twice
  const launchedIds = useRef<Set<string>>(new Set())

  // Maximum length for video names (fits comfortably in modal)
  const MAX_VIDEO_NAME_LENGTH = 50
  // Maximum display length for file names before truncation
  const MAX_FILENAME_DISPLAY_LENGTH = 38

  // Truncate filename for display
  const truncateFilename = (filename: string, maxLength: number): string => {
    if (filename.length <= maxLength) return filename
    const ext = filename.lastIndexOf('.') > 0 ? filename.slice(filename.lastIndexOf('.')) : ''
    const nameWithoutExt = filename.slice(0, filename.lastIndexOf('.') > 0 ? filename.lastIndexOf('.') : filename.length)
    const availableLength = maxLength - ext.length - 3 // 3 for "..."
    if (availableLength <= 0) return filename.slice(0, maxLength - 3) + '...'
    return nameWithoutExt.slice(0, availableLength) + '...' + ext
  }

  // Extract video name from filename (remove extension, truncate if needed)
  const getVideoNameFromFile = (file: File): string => {
    const name = file.name
    const lastDot = name.lastIndexOf('.')
    const baseName = lastDot > 0 ? name.substring(0, lastDot) : name
    return baseName.substring(0, MAX_VIDEO_NAME_LENGTH)
  }

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(true)
  }

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(false)
  }

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(false)

    const files = Array.from(e.dataTransfer.files).filter(looksLikeVideoFile)
    addFiles(files)
  }

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []).filter(looksLikeVideoFile)
    addFiles(files)
    if (fileInputRef.current) {
      fileInputRef.current.value = ''
    }
  }

  const addFiles = (files: File[]) => {
    if (files.length > 0) {
      const newUploads: PendingUpload[] = files.map(file => ({
        id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
        file,
        videoName: getVideoNameFromFile(file),
        versionLabel: '',
        status: 'pending',
        progress: 0,
        speed: 0,
      }))
      setPendingUploads(prev => [...prev, ...newUploads])
    }
  }

  // Queue files dropped onto the section; the ref guard consumes each drop batch once
  const consumedInitialFiles = useRef<File[] | null>(null)
  useEffect(() => {
    if (isOpen && initialFiles && initialFiles.length > 0 && consumedInitialFiles.current !== initialFiles) {
      consumedInitialFiles.current = initialFiles
      addFiles(initialFiles)
    }
  })

  const handleRemove = async (id: string) => {
    const item = pendingUploads.find(u => u.id === id)
    removedIds.current.add(id)
    setPendingUploads(prev => prev.filter(u => u.id !== id))

    const tusUpload = uploadRefs.current.get(id)
    if (tusUpload) {
      tusUpload.abort(true)
      uploadRefs.current.delete(id)
    }
    const s3Key = s3UploadKeys.current.get(id)
    if (s3Key) {
      s3UploadKeys.current.delete(id)
      await abortS3Upload(s3Key)
    }

    // A failed row keeps its record and resume data so the file can be retried later
    if (!item || item.status !== 'uploading') return

    clearUploadMetadata(item.file)
    clearTUSFingerprint(item.file)
    clearFileContext(item.file)

    const videoId = videoIds.current.get(id)
    if (videoId) {
      videoIds.current.delete(id)
      try { await apiDelete(`/api/videos/${videoId}`) } catch {}
      onUploadComplete()
    }
  }

  const handleUpdateName = (id: string, newName: string) => {
    // Enforce max length
    const truncatedName = newName.substring(0, MAX_VIDEO_NAME_LENGTH)
    setPendingUploads(prev => prev.map(u => u.id === id ? { ...u, videoName: truncatedName } : u))
  }

  const handleUpdateVersionLabel = (id: string, newLabel: string) => {
    setPendingUploads(prev => prev.map(u => u.id === id ? { ...u, versionLabel: newLabel } : u))
  }

  const startUpload = async (uploadItem: PendingUpload) => {
    const { id, file, videoName, versionLabel } = uploadItem
    const wasRemoved = () => removedIds.current.has(id)

    if (wasRemoved()) return

    if (!videoName.trim()) {
      setPendingUploads(prev => prev.map(u =>
        u.id === id ? { ...u, status: 'error', error: t('videoNameRequired') } : u
      ))
      return
    }

    const trimmedVideoName = videoName.trim()
    const trimmedVersionLabel = versionLabel.trim()
    const contextKey = `${projectId}:${trimmedVideoName}:${trimmedVersionLabel || 'auto'}`

    setPendingUploads(prev => prev.map(u =>
      u.id === id ? { ...u, status: 'uploading', progress: 0, error: undefined } : u
    ))

    try {
      const headerCheck = await checkVideoFileHeader(file)
      if (wasRemoved()) return

      if (headerCheck !== 'valid') {
        const headerErrors = {
          empty: t('fileEmpty'),
          tooSmall: t('fileTooSmall'),
          invalid: t('invalidVideoShort'),
          unreadable: t('failedToRead'),
        }
        throw new Error(headerErrors[headerCheck])
      }

      // Check context and create video record
      ensureFreshUploadOnContextChange(file, contextKey)

      const existingMetadata = getUploadMetadata(file)
      const canResumeExisting =
        existingMetadata?.projectId === projectId &&
        !!existingMetadata.videoId &&
        existingMetadata?.targetName === trimmedVideoName &&
        (existingMetadata.versionLabel || '') === (trimmedVersionLabel || '')

      let videoId: string
      let createdVideoRecord = false

      if (canResumeExisting) {
        videoId = existingMetadata!.videoId
        storeUploadMetadata(file, {
          videoId,
          projectId,
          versionLabel: trimmedVersionLabel,
          targetName: trimmedVideoName,
        })
      } else {
        const response = await apiPost('/api/videos', {
          projectId,
          versionLabel: trimmedVersionLabel,
          originalFileName: file.name,
          originalFileSize: file.size,
          mimeType: file.type || undefined,
          name: trimmedVideoName,
        })
        videoId = response.videoId

        if (wasRemoved()) {
          try { await apiDelete(`/api/videos/${videoId}`) } catch {}
          onUploadComplete()
          return
        }

        createdVideoRecord = true

        storeUploadMetadata(file, {
          videoId,
          projectId,
          versionLabel: trimmedVersionLabel,
          targetName: trimmedVideoName,
        })
      }

      videoIds.current.set(id, videoId)

      if (storageProvider === 's3') {
        // ── S3 direct multipart upload ────────────────────────────────────────
        const s3Key = `s3-video-${videoId}`
        s3UploadKeys.current.set(id, s3Key)
        let lastLoaded = 0
        let lastTime = Date.now()

        await startS3Upload(
          file,
          { videoId },
          {
            onProgress: (bytesUploaded, bytesTotal) => {
              const percentage = Math.round((bytesUploaded / bytesTotal) * 100)
              const now = Date.now()
              const timeDiff = (now - lastTime) / 1000
              const bytesDiff = bytesUploaded - lastLoaded
              let speed = 0
              if (timeDiff > 0.5) {
                const speedMBps = (bytesDiff / timeDiff) / (1024 * 1024)
                speed = speedMBps > 0.05 ? Math.round(speedMBps * 10) / 10 : 0
                lastLoaded = bytesUploaded
                lastTime = now
              }
              setPendingUploads(prev => prev.map(u =>
                u.id === id ? { ...u, progress: percentage, speed: speed || u.speed } : u
              ))
            },
            onSuccess: () => {
              clearFileContext(file)
              clearUploadMetadata(file)
              autoRecoveryAttempted.current.delete(id)
              s3UploadKeys.current.delete(id)
              videoIds.current.delete(id)
              setPendingUploads(prev => prev.map(u =>
                u.id === id ? { ...u, status: 'completed', progress: 100, paused: false } : u
              ))
              onUploadComplete()
            },
            onError: async (err) => {
              const hasAutoRecoveryAttempted = autoRecoveryAttempted.current.has(id)
              const staleResumeError = canResumeExisting && isStaleResumeError(null, err.message)

              if (staleResumeError) {
                clearUploadMetadata(file)
                clearTUSFingerprint(file)
                videoIds.current.delete(id)

                if (!hasAutoRecoveryAttempted) {
                  autoRecoveryAttempted.current.add(id)
                  s3UploadKeys.current.delete(id)
                  setPendingUploads(prev => prev.map(u =>
                    u.id === id
                      ? {
                        ...u,
                        status: 'uploading',
                        progress: 0,
                        speed: 0,
                        error: undefined,
                        paused: false,
                      }
                      : u
                  ))
                  // Retry immediately with fresh metadata so a new video record is created.
                  void startUpload(uploadItem)
                  return
                }
              }

              if (createdVideoRecord) {
                try { await apiDelete(`/api/videos/${videoId}`) } catch {}
                clearUploadMetadata(file)
                clearTUSFingerprint(file)
              }
              s3UploadKeys.current.delete(id)
              videoIds.current.delete(id)
              setPendingUploads(prev => prev.map(u =>
                u.id === id
                  ? {
                    ...u,
                    status: 'error',
                    error: staleResumeError ? t('uploadExpired') : err.message,
                    paused: false,
                  }
                  : u
              ))
            },
          },
          s3Key
        )
        return
      }

      // ── TUS resumable upload ─────────────────────────────────────────────────
      let lastLoaded = 0
      let lastTime = Date.now()
      const tusRef: { current: tus.Upload | null } = { current: null }

      const upload = new tus.Upload(file, {
        endpoint: `${window.location.origin}/api/uploads`,
        retryDelays: TUS_RETRY_DELAYS_MS,
        metadata: {
          filename: file.name,
          filetype: file.type || 'video/mp4',
          videoId,
        },
        chunkSize: getTusChunkSizeBytes(file.size),
        storeFingerprintForResuming: true,
        removeFingerprintOnSuccess: true,

        onBeforeRequest: (req) => {
          const xhr = req.getUnderlyingObject()
          const token = getAccessToken()
          if (token) {
            if (xhr?.setRequestHeader) {
              xhr.setRequestHeader('Authorization', `Bearer ${token}`)
            } else {
              req.setHeader('Authorization', `Bearer ${token}`)
            }
          }
        },

        onAfterResponse: createTusAfterResponseHandler(tusRef),
        onShouldRetry: createTusShouldRetryHandler(tusRef),

        onProgress: (bytesUploaded, bytesTotal) => {
          const percentage = Math.round((bytesUploaded / bytesTotal) * 100)
          const now = Date.now()
          const timeDiff = (now - lastTime) / 1000
          const bytesDiff = bytesUploaded - lastLoaded

          let speed = 0
          if (timeDiff > 0.5) {
            const speedMBps = (bytesDiff / timeDiff) / (1024 * 1024)
            speed = speedMBps > 0.05 ? Math.round(speedMBps * 10) / 10 : 0
            lastLoaded = bytesUploaded
            lastTime = now
          }

          setPendingUploads(prev => prev.map(u =>
            u.id === id ? { ...u, progress: percentage, speed: speed || u.speed } : u
          ))
        },

        onSuccess: () => {
          clearFileContext(file)
          clearUploadMetadata(file)
          clearTUSFingerprint(file)
          autoRecoveryAttempted.current.delete(id)
          resetTusAuthRetry(tusRef.current)
          uploadRefs.current.delete(id)
          videoIds.current.delete(id)

          setPendingUploads(prev => prev.map(u =>
            u.id === id ? { ...u, status: 'completed', progress: 100, paused: false } : u
          ))

          // Notify parent that this upload is complete
          onUploadComplete()
        },

        onError: async (error) => {
          let errorMessage = getTusUploadErrorMessage(error)
          const hasAutoRecoveryAttempted = autoRecoveryAttempted.current.has(id)

          const originalResponse = (error as any)?.originalResponse
          const statusCode = originalResponse?.getStatus?.()
          const errorText = `${(error as any)?.message || ''}\n${originalResponse?.getBody?.() || ''}`
          const staleResumeError = canResumeExisting && isStaleResumeError(statusCode, errorText)

          if (staleResumeError) {
            clearUploadMetadata(file)
            clearTUSFingerprint(file)
            videoIds.current.delete(id)

            if (!hasAutoRecoveryAttempted) {
              autoRecoveryAttempted.current.add(id)
              resetTusAuthRetry(tusRef.current)
              uploadRefs.current.delete(id)
              setPendingUploads(prev => prev.map(u =>
                u.id === id
                  ? {
                    ...u,
                    status: 'uploading',
                    progress: 0,
                    speed: 0,
                    error: undefined,
                    paused: false,
                  }
                  : u
              ))
              // Retry immediately with fresh metadata so a new video record is created.
              void startUpload(uploadItem)
              return
            }

            errorMessage = t('uploadExpired')
          } else if (createdVideoRecord && videoId) {
            try {
              await apiDelete(`/api/videos/${videoId}`)
            } catch {}
            clearUploadMetadata(file)
            clearTUSFingerprint(file)
          }

          resetTusAuthRetry(tusRef.current)
          uploadRefs.current.delete(id)
          videoIds.current.delete(id)
          setPendingUploads(prev => prev.map(u =>
            u.id === id ? { ...u, status: 'error', error: errorMessage, paused: false } : u
          ))
        },
      })

      tusRef.current = upload

      const previousUploads = await upload.findPreviousUploads()
      if (previousUploads.length > 0) {
        upload.resumeFromPreviousUpload(previousUploads[0])
      }

      if (wasRemoved()) return

      uploadRefs.current.set(id, upload)
      upload.start()

    } catch (error) {
      videoIds.current.delete(id)
      setPendingUploads(prev => prev.map(u =>
        u.id === id ? { ...u, status: 'error', error: error instanceof Error ? error.message : t('uploadFailed') } : u
      ))
    }
  }

  // Starts queued uploads as slots free up
  useEffect(() => {
    const freeSlots = MAX_CONCURRENT_UPLOADS - pendingUploads.filter(u => u.status === 'uploading').length
    if (freeSlots <= 0) return
    pendingUploads
      .filter(u => u.status === 'queued' && !launchedIds.current.has(u.id))
      .slice(0, freeSlots)
      .forEach(item => {
        launchedIds.current.add(item.id)
        void startUpload(item)
      })
  })

  const handlePauseResume = (id: string) => {
    const item = pendingUploads.find(u => u.id === id)
    if (!item) return

    if (storageProvider === 's3') {
      const s3Key = s3UploadKeys.current.get(id)
      if (!s3Key) return
      if (item.paused) {
        resumeS3Upload(s3Key)
        setPendingUploads(prev => prev.map(u =>
          u.id === id ? { ...u, paused: false } : u
        ))
      } else {
        pauseS3Upload(s3Key)
        setPendingUploads(prev => prev.map(u =>
          u.id === id ? { ...u, paused: true } : u
        ))
      }
    } else {
      const upload = uploadRefs.current.get(id)
      if (!upload) return
      if (item.paused) {
        upload.start()
        setPendingUploads(prev => prev.map(u =>
          u.id === id ? { ...u, paused: false } : u
        ))
      } else {
        upload.abort()
        setPendingUploads(prev => prev.map(u =>
          u.id === id ? { ...u, paused: true } : u
        ))
      }
    }
  }

  const handleStartAll = () => {
    setPendingUploads(prev => prev.map(u =>
      u.status === 'pending' && u.videoName.trim() ? { ...u, status: 'queued' } : u
    ))
  }

  const handleRetry = (id: string) => {
    autoRecoveryAttempted.current.delete(id)
    launchedIds.current.delete(id)
    setPendingUploads(prev => prev.map(u =>
      u.id === id && u.status === 'error' ? { ...u, status: 'queued', error: undefined } : u
    ))
  }

  const hasActiveUploads = pendingUploads.some(u => u.status === 'uploading' || u.status === 'queued')

  const handleClose = () => {
    // Only allow close if no uploads are in progress
    if (hasActiveUploads) return

    // Clean up completed uploads from the list
    setPendingUploads([])
    onClose()
  }

  const hasPendingItems = pendingUploads.some(u => u.status === 'pending' && u.videoName.trim())
  const allCompleted = pendingUploads.length > 0 && pendingUploads.every(u => u.status === 'completed')

  // Warn before closing browser if uploads are active
  useEffect(() => {
    if (hasActiveUploads) {
      const handleBeforeUnload = (e: BeforeUnloadEvent) => {
        e.preventDefault()
        e.returnValue = ''
        return ''
      }
      window.addEventListener('beforeunload', handleBeforeUnload)
      return () => window.removeEventListener('beforeunload', handleBeforeUnload)
    }
  }, [hasActiveUploads])

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && handleClose()}>
      <DialogContent className="sm:max-w-lg overflow-hidden" onPointerDownOutside={(e) => hasActiveUploads && e.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Upload className="w-5 h-5 text-primary" />
            {t('uploadVideos')}
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-4">
          {/* Hidden file input */}
          <input
            ref={fileInputRef}
            type="file"
            accept="video/*"
            multiple
            onChange={handleFileSelect}
            className="hidden"
          />

          {/* Drop zone - only show when no active uploads */}
          {!hasActiveUploads && (
            <div
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              className={cn(
                'border-2 border-dashed rounded-xl p-8 transition-all cursor-pointer text-center',
                isDragging
                  ? 'border-primary bg-primary/5'
                  : 'border-border hover:border-primary/50 hover:bg-accent/30'
              )}
            >
              <Upload className="w-10 h-10 text-muted-foreground mx-auto mb-3" />
              <p className="text-sm text-muted-foreground">
                {isDragging ? t('dropVideosHere') : t('dropVideosOrBrowse')}
              </p>
            </div>
          )}

          {/* Uploads list */}
          {pendingUploads.length > 0 && (
            <div className="space-y-3 max-h-[400px] overflow-y-auto overflow-x-hidden">
              {pendingUploads.map((upload) => (
                <div key={upload.id} className="border rounded-lg p-3 bg-card overflow-hidden">
                  <div className="flex items-start gap-3 min-w-0">
                    <div className="shrink-0 mt-1">
                      {upload.status === 'completed' ? (
                        <CheckCircle2 className="w-5 h-5 text-success" />
                      ) : (
                        <Video className="w-5 h-5 text-muted-foreground" />
                      )}
                    </div>
                    <div className="flex-1 min-w-0 space-y-2">
                      {/* Video name input */}
                      <div className="flex items-center gap-2 min-w-0 overflow-hidden">
                        <Input
                          value={upload.videoName}
                          onChange={(e) => handleUpdateName(upload.id, e.target.value)}
                          placeholder={t('videoName')}
                          className="h-9 flex-1 min-w-0"
                          disabled={upload.status !== 'pending'}
                          maxLength={MAX_VIDEO_NAME_LENGTH}
                        />
                        {(upload.status === 'pending' || upload.status === 'queued') && (
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => handleRemove(upload.id)}
                            className="h-9 w-9 shrink-0"
                          >
                            <X className="w-4 h-4" />
                          </Button>
                        )}
                      </div>

                      {/* Version label input */}
                      {upload.status === 'pending' && (
                        <Input
                          value={upload.versionLabel}
                          onChange={(e) => handleUpdateVersionLabel(upload.id, e.target.value)}
                          placeholder={t('versionLabelPlaceholder')}
                          className="h-8 text-sm w-full min-w-0"
                        />
                      )}

                      {/* File info */}
                      <div className="text-xs text-muted-foreground">
                        <span title={upload.file.name}>{truncateFilename(upload.file.name, MAX_FILENAME_DISPLAY_LENGTH)}</span>
                        <span> ({formatFileSize(upload.file.size)})</span>
                      </div>

                      {upload.status === 'queued' && (
                        <p className="text-xs text-muted-foreground">{t('queued')}</p>
                      )}

                      {/* Progress bar */}
                      {(upload.status === 'uploading' || upload.status === 'completed') && (
                        <div className="space-y-1">
                          <div className="flex justify-between text-xs">
                            <span className="text-muted-foreground">
                              {upload.paused ? t('paused') : upload.status === 'completed' ? t('completed') : t('uploading')}
                            </span>
                            <span className="font-medium">{upload.progress}%</span>
                          </div>
                          <div className="relative h-2 w-full overflow-hidden rounded-full bg-secondary">
                            <div
                              className={cn(
                                "h-full transition-all",
                                upload.status === 'completed' ? 'bg-success' : upload.paused ? 'bg-warning' : 'bg-primary'
                              )}
                              style={{ width: `${upload.progress}%` }}
                            />
                          </div>
                          {upload.speed > 0 && upload.status === 'uploading' && !upload.paused && (
                            <p className="text-xs text-muted-foreground">
                              {t('speed')} {upload.speed} MB/s
                            </p>
                          )}
                        </div>
                      )}

                      {/* Upload controls */}
                      {upload.status === 'uploading' && (
                        <div className="flex gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => handlePauseResume(upload.id)}
                            className="flex-1 h-8"
                          >
                            {upload.paused ? (
                              <>
                                <Play className="w-3 h-3 mr-1" />
                                {t('resume')}
                              </>
                            ) : (
                              <>
                                <Pause className="w-3 h-3 mr-1" />
                                {t('pause')}
                              </>
                            )}
                          </Button>
                          <Button
                            variant="destructive"
                            size="sm"
                            onClick={() => handleRemove(upload.id)}
                            className="h-8"
                          >
                            <X className="w-3 h-3" />
                          </Button>
                        </div>
                      )}

                      {/* Error state */}
                      {upload.status === 'error' && (
                        <div className="space-y-2">
                          <p className="text-xs text-destructive break-words">{upload.error}</p>
                          <div className="flex gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() => handleRetry(upload.id)}
                              className="h-8"
                            >
                              {tc('retry')}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleRemove(upload.id)}
                              className="h-8"
                            >
                              {tc('remove')}
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Add more button */}
          {pendingUploads.length > 0 && !hasActiveUploads && !allCompleted && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              className="w-full"
            >
              <Plus className="w-4 h-4 mr-2" />
              {t('addMoreVideos')}
            </Button>
          )}

          {/* Actions */}
          <div className="flex justify-end gap-2 pt-2">
            <Button
              variant="outline"
              onClick={handleClose}
              disabled={hasActiveUploads}
            >
              {allCompleted ? tc('done') : tc('cancel')}
            </Button>
            {hasPendingItems && !hasActiveUploads && (
              <Button onClick={handleStartAll}>
                <Upload className="w-4 h-4 mr-2" />
                {t('startUpload')}
              </Button>
            )}
          </div>

          {/* Help text */}
          {!hasActiveUploads && !allCompleted && (
            <p className="text-xs text-muted-foreground text-center">
              {t('versionLabelHint')}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
