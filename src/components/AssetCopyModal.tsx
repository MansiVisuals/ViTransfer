'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Copy, Loader2 } from 'lucide-react'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from './ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { apiFetch, apiPost } from '@/lib/api-client'

interface Video {
  id: string
  name: string
  version: number
  versionLabel: string
}

interface AssetCopyModalProps {
  currentVideoId: string
  currentVideoName: string
  currentVersionLabel: string
  projectId: string
  assetIds: string[]
  onClose: () => void
  onComplete: () => void
  isOpen: boolean
}

export function AssetCopyModal({
  currentVideoId,
  currentVideoName,
  currentVersionLabel,
  projectId,
  assetIds,
  onClose,
  onComplete,
  isOpen,
}: AssetCopyModalProps) {
  const t = useTranslations('videos')
  const [videos, setVideos] = useState<Video[]>([])
  const [targetVideoId, setTargetVideoId] = useState<string>('')
  const [loading, setLoading] = useState(true)
  const [copying, setCopying] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const fetchData = useCallback(async () => {
    try {
      setLoading(true)
      setError(null)

      // Fetch all videos in project to choose target
      const videosResponse = await apiFetch(`/api/projects/${projectId}`)
      if (!videosResponse.ok) {
        throw new Error(t('failedToFetchVideos'))
      }
      const videosData = await videosResponse.json()

      // Only show other versions of the SAME video (same name, different id)
      const sameNameVersions = videosData.videos.filter(
        (v: Video) => v.id !== currentVideoId && v.name === currentVideoName
      )
      setVideos(sameNameVersions)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('failedToLoadData'))
    } finally {
      setLoading(false)
    }
  }, [currentVideoId, currentVideoName, projectId, t])

  useEffect(() => {
    if (isOpen) {
      fetchData()
    }
  }, [fetchData, isOpen])

  const handleCopyAssets = async () => {
    if (assetIds.length === 0 || !targetVideoId) return

    setCopying(true)
    setError(null)

    // Copy assets in background without blocking UI
    apiPost(`/api/videos/${currentVideoId}/assets/copy-to-version`, {
      assetIds,
      targetVideoId,
    })
      .then(() => {
        onComplete()
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : t('failedToCopy'))
      })
      .finally(() => {
        setCopying(false)
      })
  }

  if (!isOpen) return null

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-hidden flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Copy className="w-5 h-5 text-primary" />
            {t('copyAssetsTitle')}
          </DialogTitle>
          <DialogDescription>
            {currentVideoName} - {currentVersionLabel}
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto space-y-6 py-4 px-1">
          {loading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <>
              {/* Target version selector */}
              <div className="space-y-3">
                <label htmlFor="target-version" className="font-medium text-sm">
                  {t('selectTargetVersion')}
                </label>
                {videos.length === 0 ? (
                  <div className="p-4 border-2 border-dashed border-border rounded-lg text-center text-sm text-muted-foreground">
                    {t('noOtherVersions')}
                  </div>
                ) : (
                  <Select value={targetVideoId} onValueChange={setTargetVideoId}>
                    <SelectTrigger>
                      <SelectValue placeholder={t('selectVersion')} />
                    </SelectTrigger>
                    <SelectContent>
                      {videos.map((video) => (
                        <SelectItem key={video.id} value={video.id}>
                          {video.name} - {video.versionLabel}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>

              {/* Error message */}
              {error && (
                <div className="p-3 bg-destructive/10 border border-destructive rounded-md text-destructive text-sm">
                  {error}
                </div>
              )}

              <Button
                onClick={handleCopyAssets}
                disabled={copying || assetIds.length === 0 || !targetVideoId || videos.length === 0}
                className="w-full"
              >
                {copying ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin mr-2" />
                    {t('copyingAssets')}
                  </>
                ) : (
                  <>
                    <Copy className="h-4 w-4 mr-2" />
                    {t('copyAssets', { count: assetIds.length })}
                  </>
                )}
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
