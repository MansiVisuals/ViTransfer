'use client'

import { useState, useRef, useEffect, useId } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { Upload, Pause, Play, X } from 'lucide-react'
import * as tus from 'tus-js-client'
import { formatFileSize } from '@/lib/utils'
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
import { useS3MultipartUpload } from '@/hooks/useS3MultipartUpload'
import { useStorageProvider } from '@/components/StorageConfigProvider'

interface VideoUploadProps {
  projectId: string
  videoName: string // Required video name for multi-video support
  onUploadComplete?: () => void // Called when the video list changed: an upload finished or a cancelled one was removed
  initialFile?: File | null // Pre-selected file from drag & drop
  onActiveChange?: (active: boolean) => void // Reports whether an upload is running or paused
}

export default function VideoUpload({ projectId, videoName, onUploadComplete, initialFile, onActiveChange }: VideoUploadProps) {
  const t = useTranslations('videos')
  const tc = useTranslations('common')
  const fieldId = useId()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const uploadRef = useRef<tus.Upload | null>(null)
  const videoIdRef = useRef<string | null>(null)
  const s3UploadKey = useRef<string | null>(null)
  // Bumped on every start and cancel, so an attempt can tell it was cancelled while awaiting
  const attemptRef = useRef(0)
  const onActiveChangeRef = useRef(onActiveChange)
  const { startUpload: startS3Upload, abortUpload: abortS3Upload, pauseUpload: pauseS3Upload, resumeUpload: resumeS3Upload } = useS3MultipartUpload()
  const storageProvider = useStorageProvider()

  const [file, setFile] = useState<File | null>(initialFile || null)
  const [uploading, setUploading] = useState(false)
  const [paused, setPaused] = useState(false)
  const [progress, setProgress] = useState(0)
  const [uploadSpeed, setUploadSpeed] = useState(0)
  const [versionLabel, setVersionLabel] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [isDragging, setIsDragging] = useState(false)

  useEffect(() => {
    if (initialFile) {
      setFile(initialFile)
    }
  }, [initialFile])

  useEffect(() => {
    onActiveChangeRef.current = onActiveChange
  }, [onActiveChange])

  useEffect(() => {
    if (!uploading) return
    onActiveChangeRef.current?.(true)
    return () => onActiveChangeRef.current?.(false)
  }, [uploading])

  // Warn before leaving page if upload is in progress
  useEffect(() => {
    if (uploading || paused) {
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
  }, [uploading, paused])

  async function handleUpload() {
    if (!file) return

      if (!videoName || !videoName.trim()) {
      setError(t('videoNameRequired'))
      return
    }

    const trimmedVideoName = videoName.trim()
    const trimmedVersionLabel = versionLabel.trim()
    const contextKey = `${projectId}:${trimmedVideoName}:${trimmedVersionLabel || 'auto'}`

    const attempt = ++attemptRef.current
    const wasCancelled = () => attempt !== attemptRef.current

    setUploading(true)
    setPaused(false)
    setProgress(0)
    setError(null)

    try {
      const headerCheck = await checkVideoFileHeader(file)
      if (wasCancelled()) return

      if (headerCheck !== 'valid') {
        const headerErrors = {
          empty: t('fileEmpty'),
          tooSmall: t('fileTooSmall'),
          invalid: t('invalidVideo'),
          unreadable: t('failedToRead'),
        }
        throw new Error(headerErrors[headerCheck])
      }

      ensureFreshUploadOnContextChange(file, contextKey)

      const existingMetadata = getUploadMetadata(file)
      const canResumeExisting =
        existingMetadata?.projectId === projectId &&
        !!existingMetadata.videoId &&
        existingMetadata?.targetName === trimmedVideoName &&
        (existingMetadata.versionLabel || '') === (trimmedVersionLabel || '')
      let createdVideoRecord = false

      if (canResumeExisting) {
        videoIdRef.current = existingMetadata!.videoId
        // Refresh metadata timestamp so it stays valid
        storeUploadMetadata(file, {
          videoId: existingMetadata!.videoId,
          projectId,
          versionLabel: existingMetadata?.versionLabel || trimmedVersionLabel,
          targetName: trimmedVideoName,
        })
      } else {
        const { videoId } = await apiPost('/api/videos', {
          projectId,
          versionLabel: trimmedVersionLabel,
          originalFileName: file.name,
          originalFileSize: file.size,
          mimeType: file.type || undefined,
          name: trimmedVideoName, // Include video name for multi-video support
        })

        if (wasCancelled()) {
          try { await apiDelete(`/api/videos/${videoId}`) } catch {}
          onUploadComplete?.()
          return
        }

        videoIdRef.current = videoId
        createdVideoRecord = true

        storeUploadMetadata(file, {
          videoId,
          projectId,
          versionLabel: trimmedVersionLabel,
          targetName: trimmedVideoName,
        })
      }

      if (storageProvider === 's3') {
        // ── S3 direct multipart upload ────────────────────────────────────────
        const key = `s3-video-${videoIdRef.current}`
        s3UploadKey.current = key
        let lastLoaded = 0
        let lastTime = Date.now()

        await startS3Upload(
          file,
          { videoId: videoIdRef.current! },
          {
            onProgress: (bytesUploaded, bytesTotal) => {
              const percentage = Math.round((bytesUploaded / bytesTotal) * 100)
              setProgress(percentage)

              const now = Date.now()
              const timeDiff = (now - lastTime) / 1000
              const bytesDiff = bytesUploaded - lastLoaded
              if (timeDiff > 0.5) {
                const speedMBps = (bytesDiff / timeDiff) / (1024 * 1024)
                setUploadSpeed(speedMBps > 0.05 ? Math.round(speedMBps * 10) / 10 : 0)
                lastLoaded = bytesUploaded
                lastTime = now
              }
            },
            onSuccess: () => {
              setUploading(false)
              setPaused(false)
              setProgress(100)
              clearFileContext(file)
              clearUploadMetadata(file)
              setFile(null)
              setVersionLabel('')
              s3UploadKey.current = null
              videoIdRef.current = null
              onUploadComplete?.()
            },
            onError: async (err) => {
              let errorMessage = err.message

              if (canResumeExisting && isStaleResumeError(null, err.message)) {
                clearUploadMetadata(file)
                clearTUSFingerprint(file)
                videoIdRef.current = null
                errorMessage = t('uploadExpired')
              } else if (createdVideoRecord && videoIdRef.current) {
                try { await apiDelete(`/api/videos/${videoIdRef.current}`) } catch {}
                videoIdRef.current = null
                clearUploadMetadata(file)
              }
              setError(errorMessage)
              setUploading(false)
              setPaused(false)
              s3UploadKey.current = null
            },
          },
          key
        )
      } else {
        // ── TUS resumable upload ───────────────────────────────────────────────
        const startTime = Date.now()
        let lastLoaded = 0
        let lastTime = startTime

        const upload = new tus.Upload(file, {
          // TUS server endpoint (absolute URL for fingerprint consistency)
          endpoint: `${window.location.origin}/api/uploads`,

          retryDelays: TUS_RETRY_DELAYS_MS,

          metadata: {
            filename: file.name,
            filetype: file.type || 'video/mp4',
            videoId: videoIdRef.current!,
          },

          chunkSize: getTusChunkSizeBytes(file.size),

          // Store upload URL in localStorage for resume after browser close
          storeFingerprintForResuming: true,
          removeFingerprintOnSuccess: true,

          // Ensure auth header is sent for resume/HEAD requests too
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

          // Refresh token on 401/403 so the retry uses a fresh token
          onAfterResponse: createTusAfterResponseHandler(uploadRef),
          onShouldRetry: createTusShouldRetryHandler(uploadRef),

          onProgress: (bytesUploaded, bytesTotal) => {
            const percentage = Math.round((bytesUploaded / bytesTotal) * 100)
            setProgress(percentage)

            const now = Date.now()
            const timeDiff = (now - lastTime) / 1000 // seconds
            const bytesDiff = bytesUploaded - lastLoaded

            if (timeDiff > 0.5) { // Update every 0.5 seconds
              const speedMBps = (bytesDiff / timeDiff) / (1024 * 1024)
              const stableSpeed = speedMBps > 0.05 ? Math.round(speedMBps * 10) / 10 : 0
              setUploadSpeed(stableSpeed)
              lastLoaded = bytesUploaded
              lastTime = now
            }
          },

          onSuccess: () => {
            setUploading(false)
            setPaused(false)
            setProgress(100)

            clearFileContext(file)
            clearUploadMetadata(file)
            clearTUSFingerprint(file)
            resetTusAuthRetry(uploadRef.current)

            setFile(null)
            setVersionLabel('')
            uploadRef.current = null
            videoIdRef.current = null
            onUploadComplete?.()
          },

          onError: async (error) => {
            let errorMessage = getTusUploadErrorMessage(error)

            const originalResponse = (error as any)?.originalResponse
            const statusCode = originalResponse?.getStatus?.()
            const errorText = `${(error as any)?.message || ''}\n${originalResponse?.getBody?.() || ''}`

            // If we tried to resume an old session and it's gone, clear local resume data
            if (canResumeExisting && isStaleResumeError(statusCode, errorText)) {
              clearUploadMetadata(file)
              clearTUSFingerprint(file)
              errorMessage = t('uploadExpired')
            } else if (createdVideoRecord && videoIdRef.current) {
              // Only clean up DB record if we created it in this attempt
              try {
              await apiDelete(`/api/videos/${videoIdRef.current}`)
              videoIdRef.current = null
            } catch {}
            clearUploadMetadata(file)
            clearTUSFingerprint(file)
          }

          setError(errorMessage)
          setUploading(false)
          setPaused(false)
          resetTusAuthRetry(uploadRef.current)
          uploadRef.current = null
        },
      })

      const previousUploads = await upload.findPreviousUploads()
      if (previousUploads.length > 0) {
        upload.resumeFromPreviousUpload(previousUploads[0])
      } else if (!createdVideoRecord && canResumeExisting) {
        // We expected to resume but no session exists; clear stale metadata so next attempt starts fresh
        clearUploadMetadata(file)
        clearTUSFingerprint(file)
      }

      if (wasCancelled()) return

      uploadRef.current = upload

      upload.start()
      } // end TUS else block

    } catch (error) {
      if (wasCancelled()) return
      setError(error instanceof Error ? error.message : 'Upload failed')
      setUploading(false)
    }
  }

  function handlePauseResume() {
    if (storageProvider === 's3') {
      if (!s3UploadKey.current) return

      if (paused) {
        resumeS3Upload(s3UploadKey.current)
        setPaused(false)
      } else {
        pauseS3Upload(s3UploadKey.current)
        setPaused(true)
      }
      return
    }

    if (!uploadRef.current) return

    if (paused) {
      uploadRef.current.start()
      setPaused(false)
    } else {
      uploadRef.current.abort()
      setPaused(true)
    }
  }

  async function handleCancel() {
    attemptRef.current += 1

    if (storageProvider === 's3') {
      if (s3UploadKey.current) {
        await abortS3Upload(s3UploadKey.current)
        s3UploadKey.current = null
      }
    } else {
      if (uploadRef.current) {
        uploadRef.current.abort(true) // true = permanent abort
        uploadRef.current = null
      }
    }

    if (videoIdRef.current) {
      try {
        await apiDelete(`/api/videos/${videoIdRef.current}`)
        videoIdRef.current = null
        onUploadComplete?.()
      } catch {}
    }

    setUploading(false)
    setPaused(false)
    setProgress(0)
    setUploadSpeed(0)
    setError(null)
    if (file) {
      clearUploadMetadata(file)
      clearTUSFingerprint(file)
      clearFileContext(file)
    }
  }

  function handleDragOver(e: React.DragEvent) {
    e.preventDefault()
    e.stopPropagation()
    if (!uploading) {
      setIsDragging(true)
    }
  }

  function handleDragLeave(e: React.DragEvent) {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(false)
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(false)

    if (!uploading && e.dataTransfer.files.length > 0) {
      const droppedFile = e.dataTransfer.files[0]
      if (looksLikeVideoFile(droppedFile)) {
        setFile(droppedFile)
      } else {
        setError(t('dropVideoHere'))
      }
    }
  }

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`
        space-y-4 rounded-lg border-2 border-dashed transition-all
        ${isDragging
          ? 'border-primary bg-primary/5 scale-[1.01] p-4'
          : 'border-transparent'
        }
      `}
    >
      {/* Error Message */}
      {error && (
        <div className="p-3 bg-destructive/10 border border-destructive rounded-md">
          <p className="text-sm text-destructive">{error}</p>
        </div>
      )}

      {/* Version Label */}
      <div className="space-y-2">
        <Label htmlFor={`${fieldId}-versionLabel`}>{t('versionLabel')}</Label>
        <Input
          id={`${fieldId}-versionLabel`}
          value={versionLabel}
          onChange={(e) => setVersionLabel(e.target.value)}
          placeholder={t('versionLabelPlaceholder')}
          disabled={uploading}
        />
      </div>

      {/* File Selection */}
      <div className="space-y-2">
        <Label htmlFor={`${fieldId}-file`}>{t('videoFile')}</Label>
        <div className="flex items-center gap-2">
          <Input
            ref={fileInputRef}
            id={`${fieldId}-file`}
            type="file"
            accept="video/*"
            onChange={(e) => setFile(e.target.files?.[0] || null)}
            disabled={uploading}
            className="hidden"
          />
          <Button
            type="button"
            variant="outline"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading}
            className="w-full"
          >
            <Upload className="w-4 h-4 mr-2" />
            {file ? t('changeFile') : t('dragDropOrClick')}
          </Button>
        </div>
        {file && (
          <p className="text-sm text-muted-foreground">
            {t('selected')} {file.name} ({formatFileSize(file.size)})
          </p>
        )}
      </div>

      {/* Upload Progress */}
      {uploading && (
        <div className="space-y-3">
          <div className="flex justify-between text-sm">
            <span className="text-muted-foreground">
              {paused ? t('paused') : t('uploading')}
            </span>
            <span className="font-medium">{progress}%</span>
          </div>
          <div className="relative h-4 w-full overflow-hidden rounded-full bg-secondary">
            <div
              className={`h-full transition-all ${paused ? 'bg-warning' : 'bg-primary'}`}
              style={{
                width: `${progress}%`,
                backgroundImage: paused ? 'none' : 'repeating-linear-gradient(45deg, transparent, transparent 10px, rgba(255,255,255,0.2) 10px, rgba(255,255,255,0.2) 20px)',
                backgroundSize: '28px 28px',
                animation: paused ? 'none' : 'move-stripes 1s linear infinite'
              }}
            />
          </div>
          {uploadSpeed > 0 && (
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>{t('speed')} {uploadSpeed} MB/s</span>
              <span>
                {progress < 100 && !paused && `${t('estimated')} ${Math.ceil((file!.size / (1024 * 1024)) / uploadSpeed - (file!.size * progress / 100 / (1024 * 1024)) / uploadSpeed)} ${t('seconds')}`}
              </span>
            </div>
          )}
          {/* Pause/Resume and Cancel buttons */}
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handlePauseResume}
              className="flex-1"
            >
              {paused ? (
                <>
                  <Play className="w-4 h-4 mr-2" />
                  {t('resume')}
                </>
              ) : (
                <>
                  <Pause className="w-4 h-4 mr-2" />
                  {t('pause')}
                </>
              )}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={handleCancel}
              className="flex-1"
            >
              <X className="w-4 h-4 mr-2" />
              {tc('cancel')}
            </Button>
          </div>
        </div>
      )}

      {/* Upload Button */}
      <Button
        onClick={handleUpload}
        disabled={!file || uploading}
        className="w-full"
      >
        {uploading ? t('uploading') : t('uploadVideo')}
      </Button>

      <p className="text-xs text-muted-foreground">
        {t('uploadInfo')}
      </p>
    </div>
  )
}
