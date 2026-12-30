'use client'

import { useState, useRef, useCallback } from 'react'
import { useTranslations } from 'next-intl'
import { Upload, Loader2, CheckCircle2, AlertCircle, FileIcon, X, RotateCcw, FolderUp } from 'lucide-react'
import { formatFileSize } from '@/lib/utils'
import { Button } from './ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from './ui/dialog'
import * as tus from 'tus-js-client'
import { createTusAfterResponseHandler, createTusShouldRetryHandler, getTusUploadErrorMessage, resetTusAuthRetry } from '@/lib/tus-error'
import { getTusChunkSizeBytes, TUS_RETRY_DELAYS_MS } from '@/lib/transfer-tuning'
import { useS3MultipartUpload } from '@/hooks/useS3MultipartUpload'
import { useStorageProvider } from '@/components/StorageConfigProvider'
import { ALL_ALLOWED_EXTENSIONS, ACCEPTED_FILE_INPUT } from '@/lib/asset-validation'
import { randomId } from '@/lib/random-id'

const ALLOWED_EXTENSIONS = new Set(ALL_ALLOWED_EXTENSIONS)

function getFileExtension(filename: string): string {
  const lastDot = filename.lastIndexOf('.')
  return lastDot === -1 ? '' : filename.slice(lastDot).toLowerCase()
}

interface FileItem {
  id: string
  file: File
  status: 'pending' | 'uploading' | 'completed' | 'error'
  progress: number
  error?: string
}

interface ReverseShareUploadPanelProps {
  shareToken: string
  shareSlug: string
  maxFiles?: number
}

const DEFAULT_MAX_FILES = 10

export default function ReverseShareUploadPanel({
  shareToken,
  shareSlug,
  maxFiles: maxFilesProp,
}: ReverseShareUploadPanelProps) {
  const t = useTranslations('share')
  const tc = useTranslations('common')
  const MAX_FILES = maxFilesProp ?? DEFAULT_MAX_FILES

  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<FileItem[]>([])
  const [isUploading, setIsUploading] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [allDone, setAllDone] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const { startUpload: startS3Upload } = useS3MultipartUpload()
  const storageProvider = useStorageProvider()

  const atLimit = items.length >= MAX_FILES
  const hasFiles = items.length > 0
  const hasPending = items.some((i) => i.status === 'pending')

  const addFiles = useCallback((files: FileList | File[]) => {
    setAllDone(false)
    setItems((prev) => {
      const remaining = MAX_FILES - prev.length
      if (remaining <= 0) return prev
      return [
        ...prev,
        ...Array.from(files).slice(0, remaining).map((file) => {
          const ext = getFileExtension(file.name)
          const error = !ext || !ALLOWED_EXTENSIONS.has(ext) ? `Unsupported file type (${ext || 'no extension'})` : null
          return {
            id: randomId(),
            file,
            status: error ? 'error' as const : 'pending' as const,
            progress: 0,
            error: error || undefined,
          }
        }),
      ]
    })
  }, [MAX_FILES])

  const removeFile = useCallback((id: string) => {
    setItems((prev) => prev.filter((i) => i.id !== id))
  }, [])

  const retryFile = useCallback((id: string) => {
    setAllDone(false)
    setItems((prev) =>
      prev.map((i) => (i.id === id ? { ...i, status: 'pending', error: undefined, progress: 0 } : i))
    )
  }, [])

  const uploadFile = async (item: FileItem): Promise<boolean> => {
    let uploadId: string

    try {
      const response = await fetch(`/api/share/${shareSlug}/project-uploads`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${shareToken}`,
        },
        body: JSON.stringify({ fileName: item.file.name, fileSize: item.file.size }),
      })

      if (!response.ok) {
        const err = await response.json().catch(() => ({}))
        throw new Error(err.error || 'Failed to create upload record')
      }

      const data = await response.json()
      uploadId = data.uploadId
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to create upload record'
      setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, status: 'error', error: message } : i)))
      return false
    }

    return new Promise<boolean>((resolve) => {
      if (storageProvider === 's3') {
        // ── S3 direct multipart upload ──────────────────────────────────────
        startS3Upload(
          item.file,
          { projectUploadId: uploadId, bearerToken: shareToken },
          {
            onProgress: (bytesUploaded, bytesTotal) => {
              const pct = Math.round((bytesUploaded / bytesTotal) * 100)
              setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, progress: pct } : i)))
            },
            onSuccess: () => {
              setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, status: 'completed', progress: 100 } : i)))
              resolve(true)
            },
            onError: (err) => {
              setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, status: 'error', error: err.message } : i)))
              fetch(`/api/share/${shareSlug}/project-uploads?uploadId=${uploadId}`, {
                method: 'DELETE',
                headers: { 'Authorization': `Bearer ${shareToken}` },
              }).catch(() => {})
              resolve(false)
            },
          },
          `s3-rev-share-${item.id}`
        )
      } else {
        // ── TUS upload ───────────────────────────────────────────────────────
      const uploadRef = { current: null as tus.Upload | null }

      const tusUpload = new tus.Upload(item.file, {
        endpoint: `${window.location.origin}/api/uploads`,
        retryDelays: TUS_RETRY_DELAYS_MS,
        metadata: {
          filename: item.file.name,
          filetype: item.file.type || 'application/octet-stream',
          projectUploadId: uploadId,
        },
        chunkSize: getTusChunkSizeBytes(item.file.size),
        // Every attempt gets a new upload record, so a stored session can never belong to it
        storeFingerprintForResuming: false,
        onAfterResponse: createTusAfterResponseHandler(uploadRef),
        onShouldRetry: createTusShouldRetryHandler(uploadRef),

        onProgress: (bytesUploaded, bytesTotal) => {
          const percentage = Math.round((bytesUploaded / bytesTotal) * 100)
          setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, progress: percentage } : i)))
        },

        onSuccess: () => {
          setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, status: 'completed', progress: 100 } : i)))
          resetTusAuthRetry(uploadRef.current)
          resolve(true)
        },

        onError: (error) => {
          const errorMessage = getTusUploadErrorMessage(error)
          setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, status: 'error', error: errorMessage } : i)))
          resetTusAuthRetry(uploadRef.current)
          fetch(`/api/share/${shareSlug}/project-uploads?uploadId=${uploadId}`, {
            method: 'DELETE',
            headers: { 'Authorization': `Bearer ${shareToken}` },
          }).catch(() => {})
          resolve(false)
        },

        onBeforeRequest: (req) => {
          const xhr = req.getUnderlyingObject()
          xhr.withCredentials = true
          xhr.setRequestHeader('Authorization', `Bearer ${shareToken}`)
        },
      })

      uploadRef.current = tusUpload
      tusUpload.start()
      } // end TUS else block
    })
  }

  const startUpload = async () => {
    const pending = items.filter((i) => i.status === 'pending')
    if (pending.length === 0) return
    setIsUploading(true)
    let anyFailed = false
    for (const item of pending) {
      setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, status: 'uploading' } : i)))
      if (!(await uploadFile(item))) anyFailed = true
    }
    setIsUploading(false)
    // The list cannot change during a run, so the rows that were not uploaded just now still hold these statuses
    setAllDone(!anyFailed && !items.some((i) => i.status === 'error'))
  }

  const handleDone = () => {
    setOpen(false)
    setItems([])
    setAllDone(false)
  }

  const handleOpenChange = (next: boolean) => {
    if (!next && isUploading) return
    setOpen(next)
    if (!next) {
      setItems([])
      setAllDone(false)
    }
  }

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (!atLimit && !isUploading) setIsDragging(true)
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
    if (!atLimit && !isUploading && e.dataTransfer.files.length > 0) addFiles(e.dataTransfer.files)
  }

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) addFiles(e.target.files)
    e.target.value = ''
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="p-2 rounded-lg border border-border bg-background hover:bg-accent hover:text-accent-foreground transition-colors shadow-sm flex items-center gap-1.5"
      >
        <FolderUp className="h-5 w-5 text-foreground" />
        <span className="hidden sm:inline text-sm font-medium text-foreground">{t('submitFiles')}</span>
      </button>

      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('submitFilesTitle')}</DialogTitle>
            <DialogDescription className="sr-only">{t('submitFilesDesc')}</DialogDescription>
          </DialogHeader>

          {/* Drop zone */}
          {!isUploading && !allDone && (
            <div
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              onClick={atLimit ? undefined : () => fileInputRef.current?.click()}
              className={`
                flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed p-6 transition-all cursor-pointer
                ${atLimit
                  ? 'border-muted bg-muted/30 cursor-not-allowed opacity-50'
                  : isDragging
                    ? 'border-primary bg-primary/5 scale-[1.01]'
                    : 'border-muted-foreground/25 hover:border-primary/50'
                }
              `}
            >
              <Upload className="w-8 h-8 text-muted-foreground" />
              <p className="text-sm text-muted-foreground text-center">
                {atLimit ? t('maxFilesReached') : t('dragDropFiles')}
              </p>
              <p className="text-xs text-muted-foreground/60 text-center">{t('supportedFileTypes')}</p>
              <input ref={fileInputRef} type="file" className="hidden" accept={ACCEPTED_FILE_INPUT} multiple onChange={handleFileChange} />
            </div>
          )}

          {isUploading && (
            <p className="text-sm text-muted-foreground flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" />
              {tc('uploading')}
            </p>
          )}

          {allDone && (
            <p className="text-sm text-green-600 dark:text-green-400 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4" />
              {t('allFilesUploaded')}
            </p>
          )}

          {/* File list */}
          {hasFiles && (
            <div className="max-h-60 overflow-y-auto space-y-1">
              {items.map((item) => (
                <div key={item.id} className="flex flex-col rounded-md px-2 py-1.5 text-sm bg-muted/50">
                  <div className="flex items-center gap-2">
                    {item.status === 'pending' && <FileIcon className="w-4 h-4 shrink-0 text-muted-foreground" />}
                    {item.status === 'uploading' && <Loader2 className="w-4 h-4 shrink-0 animate-spin text-primary" />}
                    {item.status === 'completed' && <CheckCircle2 className="w-4 h-4 shrink-0 text-green-600 dark:text-green-400" />}
                    {item.status === 'error' && <AlertCircle className="w-4 h-4 shrink-0 text-destructive" />}

                    <div className="flex-1 min-w-0">
                      <p className="truncate">{item.file.name}</p>
                      {item.status === 'error' && item.error && (
                        <p className="text-xs text-destructive truncate">{item.error}</p>
                      )}
                    </div>

                    {item.status === 'uploading' && (
                      <span className="text-xs text-primary shrink-0 font-medium">{item.progress}%</span>
                    )}
                    {item.status !== 'uploading' && (
                      <span className="text-xs text-muted-foreground shrink-0">{formatFileSize(item.file.size)}</span>
                    )}

                    {!isUploading && item.status === 'error' && (
                      <button type="button" onClick={() => retryFile(item.id)} className="shrink-0 p-0.5 rounded hover:bg-accent hover:text-accent-foreground text-muted-foreground" title={tc('retry')}>
                        <RotateCcw className="w-3.5 h-3.5" />
                      </button>
                    )}
                    {!isUploading && (item.status === 'pending' || item.status === 'error') && (
                      <button type="button" onClick={() => removeFile(item.id)} className="shrink-0 p-0.5 rounded hover:bg-accent hover:text-accent-foreground text-muted-foreground">
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  {item.status === 'uploading' && (
                    <div className="mt-1.5 h-1 w-full rounded-full bg-muted overflow-hidden">
                      <div className="h-full rounded-full bg-primary transition-all duration-300" style={{ width: `${item.progress}%` }} />
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          <DialogFooter className="flex items-center justify-between sm:justify-between gap-2">
            <span className="text-sm text-muted-foreground">{items.length}/{MAX_FILES}</span>
            {allDone ? (
              <Button onClick={handleDone}>{tc('done')}</Button>
            ) : (
              <Button
                onClick={startUpload}
                disabled={!hasFiles || isUploading || !hasPending}
              >
                {isUploading ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                    {tc('uploading')}
                  </>
                ) : (
                  t('submitFiles')
                )}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
