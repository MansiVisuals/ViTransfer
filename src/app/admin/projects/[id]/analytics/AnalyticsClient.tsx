'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import Link from 'next/link'
import { BarChart3, Video, Eye, Download, ArrowLeft, Mail, Lock, UserCircle, Users, Globe, ChevronDown, ChevronRight, Images, FolderUp } from 'lucide-react'
import { formatDateTime } from '@/lib/utils'
import { apiFetch } from '@/lib/api-client'

interface VideoStats {
  videoName: string
  totalDownloads: number
  versions: Array<{
    id: string
    versionLabel: string
    downloads: number
  }>
}

interface AuthActivity {
  id: string
  type: 'AUTH'
  accessMethod: 'OTP' | 'PASSWORD' | 'GUEST' | 'NONE'
  email: string | null
  createdAt: Date
}

interface DownloadActivity {
  id: string
  type: 'DOWNLOAD'
  videoName: string
  versionLabel: string
  assetId?: string | null
  assetIds?: string[]
  assetFileName?: string
  assetFileNames?: string[]
  createdAt: Date
}

interface PhotoDownloadActivity {
  id: string
  type: 'PHOTO_DOWNLOAD'
  albumName: string | null
  photoCount: number
  photoFileNames: string[]
  createdAt: Date
}

interface ClientUploadActivity {
  id: string
  type: 'CLIENT_UPLOAD'
  fileName: string
  uploaderName: string | null
  uploaderEmail: string | null
  createdAt: Date
}

type Activity = AuthActivity | DownloadActivity | PhotoDownloadActivity | ClientUploadActivity

interface AnalyticsData {
  project: {
    id: string
    title: string
    recipientName: string
    recipientEmail: string | null
    status: string
  }
  stats: {
    totalVisits: number
    uniqueVisits: number
    accessByMethod: {
      OTP: number
      PASSWORD: number
      GUEST: number
      NONE: number
    }
    totalDownloads: number
    videoCount: number
    photoCount: number
    photoDownloads: number
    clientUploads: number
  }
  videoStats: VideoStats[]
  activity: Activity[]
}

const ACTIVITY_PER_PAGE = 10

export default function AnalyticsClient({ id }: { id: string }) {
  const t = useTranslations('analytics')
  const tc = useTranslations('common')
  const tp = useTranslations('projects')
  const tph = useTranslations('photos')
  const [data, setData] = useState<AnalyticsData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [expandedItems, setExpandedItems] = useState<Set<string>>(new Set())
  const [expandedVideos, setExpandedVideos] = useState<Set<string>>(new Set())
  const [activityPage, setActivityPage] = useState(1)
  const activityPerPage = ACTIVITY_PER_PAGE

  const toggleExpand = (itemId: string) => {
    setExpandedItems(prev => {
      const next = new Set(prev)
      if (next.has(itemId)) {
        next.delete(itemId)
      } else {
        next.add(itemId)
      }
      return next
    })
  }

  const toggleVideoExpand = (videoName: string) => {
    setExpandedVideos(prev => {
      const next = new Set(prev)
      if (next.has(videoName)) {
        next.delete(videoName)
      } else {
        next.add(videoName)
      }
      return next
    })
  }

  useEffect(() => {
    const loadAnalytics = async () => {
      try {
        const response = await apiFetch(`/api/analytics/${id}`)
        if (!response.ok) {
          if (response.status === 404) {
            setError(true)
          }
          throw new Error('Failed to load analytics')
        }
        const analyticsData = await response.json()
        setData(analyticsData)
      } catch (error) {
        setError(true)
      } finally {
        setLoading(false)
      }
    }
    loadAnalytics()
  }, [id])

  if (loading) {
    return (
      <div className="flex-1 min-h-0 bg-background flex items-center justify-center">
        <p className="text-muted-foreground">{t('loadingAnalytics')}</p>
      </div>
    )
  }

  if (error || !data) {
    return (
      <div className="flex-1 min-h-0 bg-background flex items-center justify-center">
        <div className="text-center">
          <p className="text-muted-foreground mb-4">{tc('noResults')}</p>
          <Link href={`/admin/projects/${id}`}>
            <Button>{t('backToProject')}</Button>
          </Link>
        </div>
      </div>
    )
  }

  const { project, stats, videoStats, activity } = data

  return (
    <div className="flex-1 min-h-0 bg-background">
      <div className="max-w-screen-2xl mx-auto px-3 sm:px-4 lg:px-6 py-3 sm:py-6">
        <div className="mb-6 flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
          <div>
            <Link href={`/admin/projects/${id}`}>
              <Button variant="outline" size="default" className="justify-start px-3 mb-2">
                <ArrowLeft className="w-4 h-4 mr-2" />
                <span className="hidden sm:inline">{t('backToProject')}</span>
                <span className="sm:hidden">{tc('back')}</span>
              </Button>
            </Link>
            <h1 className="text-2xl sm:text-3xl font-bold flex items-center gap-2">
              <BarChart3 className="w-7 h-7 sm:w-8 sm:h-8" />
              {project.title}
            </h1>
            {project.recipientName && (
              <p className="text-muted-foreground mt-1">{project.recipientName}</p>
            )}
          </div>
        </div>

        {/* Compact Stats Bar */}
        <Card className="p-3 mb-4">
          <div className="flex flex-wrap items-center gap-4 sm:gap-6">
            <div className="flex items-center gap-2">
              <div className="rounded-md p-1.5 flex-shrink-0 bg-foreground/5 dark:bg-foreground/10">
                <Eye className="w-4 h-4 text-primary" />
              </div>
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{tp('visits')}</p>
                <p className="text-base font-semibold tabular-nums">{stats.totalVisits.toLocaleString()}</p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <div className="rounded-md p-1.5 flex-shrink-0 bg-foreground/5 dark:bg-foreground/10">
                <Users className="w-4 h-4 text-primary" />
              </div>
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{t('unique')}</p>
                <p className="text-base font-semibold tabular-nums">{stats.uniqueVisits.toLocaleString()}</p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <div className="rounded-md p-1.5 flex-shrink-0 bg-foreground/5 dark:bg-foreground/10">
                <Download className="w-4 h-4 text-primary" />
              </div>
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{tp('downloads')}</p>
                <p className="text-base font-semibold tabular-nums">{stats.totalDownloads.toLocaleString()}</p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <div className="rounded-md p-1.5 flex-shrink-0 bg-foreground/5 dark:bg-foreground/10">
                <Video className="w-4 h-4 text-primary" />
              </div>
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{tp('videos')}</p>
                <p className="text-base font-semibold tabular-nums">{stats.videoCount}</p>
              </div>
            </div>
            {stats.photoCount > 0 && (
              <div className="flex items-center gap-2">
                <div className="rounded-md p-1.5 flex-shrink-0 bg-foreground/5 dark:bg-foreground/10">
                  <Images className="w-4 h-4 text-primary" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs text-muted-foreground">{t('photoDownloads')}</p>
                  <p className="text-base font-semibold tabular-nums">{stats.photoDownloads.toLocaleString()}</p>
                </div>
              </div>
            )}
            {stats.clientUploads > 0 && (
              <div className="flex items-center gap-2">
                <div className="rounded-md p-1.5 flex-shrink-0 bg-foreground/5 dark:bg-foreground/10">
                  <FolderUp className="w-4 h-4 text-primary" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs text-muted-foreground">{tp('clientUploads')}</p>
                  <p className="text-base font-semibold tabular-nums">{stats.clientUploads.toLocaleString()}</p>
                </div>
              </div>
            )}
          </div>
        </Card>

        <div className="grid gap-4 lg:grid-cols-2 overflow-hidden">
          <Card className="overflow-hidden">
            <div className="flex items-center justify-between px-3 py-2 border-b bg-muted/30">
              <span className="text-sm font-medium">{t('videosInProject')}</span>
              <span className="text-xs text-muted-foreground">{t('videoCount', { count: videoStats.length })}</span>
            </div>
            <div className="overflow-x-hidden">
              {videoStats.length === 0 ? (
                <p className="text-center text-muted-foreground py-4 text-sm">{t('noVideosAvailable')}</p>
              ) : (
                <div className="divide-y">
                  {/* Table Header */}
                  <div className="flex items-center gap-3 px-3 py-1.5 text-xs text-muted-foreground bg-muted/20">
                    <span className="w-4 flex-shrink-0"></span>
                    <span className="flex-1 min-w-0">{tc('name')}</span>
                    <span className="w-16 text-right">{t('versions')}</span>
                    <span className="w-20 text-right">{tp('downloads')}</span>
                    <span className="w-4 flex-shrink-0"></span>
                  </div>
                  {videoStats.map((video) => {
                    const isExpanded = expandedVideos.has(video.videoName)
                    return (
                      <div
                        key={video.videoName}
                        className="text-sm hover:bg-accent/30 transition-colors cursor-pointer"
                        onClick={() => toggleVideoExpand(video.videoName)}
                      >
                        <div className="flex items-center gap-3 px-3 py-2">
                          <Video className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                          <span className="flex-1 min-w-0 truncate font-medium">{video.videoName}</span>
                          <span className="w-16 text-right text-xs text-muted-foreground tabular-nums">
                            {video.versions.length}
                          </span>
                          <span className="w-20 text-right text-xs font-medium tabular-nums">
                            {video.totalDownloads}
                          </span>
                          {isExpanded ? (
                            <ChevronDown className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                          ) : (
                            <ChevronRight className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                          )}
                        </div>
                        {isExpanded && video.versions.length > 0 && (
                          <div className="px-3 pb-2 bg-muted/20">
                            <div className="pl-7 space-y-0.5">
                              {video.versions.map((version) => (
                                <div key={version.id} className="flex items-center justify-between gap-2 text-xs py-0.5">
                                  <span className="text-muted-foreground truncate">{version.versionLabel}</span>
                                  <span className="font-medium tabular-nums">{version.downloads} {tp('downloads').toLowerCase()}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </Card>

          <Card className="overflow-hidden">
            <div className="flex items-center justify-between px-3 py-2 border-b bg-muted/30">
              <span className="text-sm font-medium">{t('projectActivity')}</span>
              <span className="text-xs text-muted-foreground">{t('eventCount', { count: activity.length })}</span>
            </div>
            {/* Table Header */}
            <div className="hidden sm:flex items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground bg-muted/20 border-b">
              <span className="w-24 flex-shrink-0">{tc('type')}</span>
              <span className="flex-1 min-w-0">{tc('details')}</span>
              <span className="w-32 hidden md:block">{tc('date')}</span>
              <span className="w-4"></span>
            </div>
            <div className="overflow-x-hidden">
              {activity.length === 0 ? (
                <p className="text-center text-muted-foreground py-4 text-sm">{t('noActivity')}</p>
              ) : (
                <div className="divide-y">
                  {activity.slice((activityPage - 1) * activityPerPage, activityPage * activityPerPage).map((event) => {
                    const isExpanded = expandedItems.has(event.id)
                    const ActivityIcon = event.type === 'AUTH'
                      ? (event.accessMethod === 'OTP' ? Mail : event.accessMethod === 'PASSWORD' ? Lock : event.accessMethod === 'GUEST' ? UserCircle : Globe)
                      : event.type === 'PHOTO_DOWNLOAD' ? Images
                      : event.type === 'CLIENT_UPLOAD' ? FolderUp
                      : Download
                    const iconColor = event.type === 'AUTH' ? 'text-primary' : event.type === 'CLIENT_UPLOAD' ? 'text-info' : 'text-success'

                    return (
                      <div
                        key={event.id}
                        className="text-sm hover:bg-accent/30 transition-colors cursor-pointer"
                        onClick={() => toggleExpand(event.id)}
                      >
                        {/* Table Row */}
                        <div className="flex items-center gap-2 px-3 py-2">
                          {/* Type */}
                          <div className="w-24 flex-shrink-0 flex items-center gap-1.5">
                            <ActivityIcon className={`w-4 h-4 flex-shrink-0 ${iconColor}`} />
                            <span className="text-xs font-medium hidden sm:inline">
                              {event.type === 'AUTH' ? (
                                event.accessMethod === 'OTP' ? t('otp') :
                                event.accessMethod === 'PASSWORD' ? t('password') :
                                event.accessMethod === 'GUEST' ? t('guest') : t('public')
                              ) : event.type === 'PHOTO_DOWNLOAD' ? (
                                tp('photos')
                              ) : event.type === 'CLIENT_UPLOAD' ? (
                                t('upload')
                              ) : (
                                event.assetIds ? t('zip') : event.assetId ? t('asset') : tc('download')
                              )}
                            </span>
                          </div>
                          {/* Details */}
                          <span className="flex-1 min-w-0 text-muted-foreground truncate">
                            {event.type === 'AUTH' ? (
                              event.email || (event.accessMethod === 'GUEST' ? t('guestVisitor') : t('publicVisitor'))
                            ) : event.type === 'PHOTO_DOWNLOAD' ? (
                              event.albumName || t('allAlbums')
                            ) : event.type === 'CLIENT_UPLOAD' ? (
                              event.fileName
                            ) : (
                              event.videoName
                            )}
                          </span>
                          {/* Date */}
                          <span className="w-32 text-xs text-muted-foreground whitespace-nowrap hidden md:block">
                            {formatDateTime(event.createdAt)}
                          </span>
                          {/* Chevron */}
                          {isExpanded ? (
                            <ChevronDown className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                          ) : (
                            <ChevronRight className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                          )}
                        </div>

                        {isExpanded && (
                          <div className="px-3 pb-2 bg-muted/20">
                            <div className="pl-6 text-xs space-y-1">
                              {/* Date - shown on mobile only */}
                              <div className="flex gap-2 md:hidden">
                                <span className="text-muted-foreground">{tc('date')}:</span>
                                <span>{formatDateTime(event.createdAt)}</span>
                              </div>
                              {event.type === 'AUTH' ? (
                                <>
                                  <div className="flex gap-2">
                                    <span className="text-muted-foreground">{tc('actions')}:</span>
                                    <span>{t('accessedProject')}</span>
                                  </div>
                                  {event.email && (
                                    <div className="flex gap-2">
                                      <span className="text-muted-foreground">{tc('email')}:</span>
                                      <span className="break-all">{event.email}</span>
                                    </div>
                                  )}
                                </>
                              ) : event.type === 'PHOTO_DOWNLOAD' ? (
                                <>
                                  <div className="flex gap-2">
                                    <span className="text-muted-foreground">{t('album')}:</span>
                                    <span>{event.albumName || t('allAlbums')}</span>
                                  </div>
                                  <div className="flex gap-2">
                                    <span className="text-muted-foreground">{t('content')}:</span>
                                    <span>{tph('photoCount', { count: event.photoCount })}</span>
                                  </div>
                                  {event.photoFileNames.length > 0 && (
                                    <div className="pl-3 mt-1 border-l-2 border-border space-y-0.5">
                                      {event.photoFileNames.map((fileName, idx) => (
                                        <div key={idx} className="text-muted-foreground font-mono break-all">
                                          {fileName}
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </>
                              ) : event.type === 'CLIENT_UPLOAD' ? (
                                <>
                                  <div className="flex gap-2">
                                    <span className="text-muted-foreground">{tc('name')}:</span>
                                    <span className="break-all">{event.fileName}</span>
                                  </div>
                                  {(event.uploaderName || event.uploaderEmail) && (
                                    <div className="flex gap-2">
                                      <span className="text-muted-foreground">{tp('uploadedBy')}:</span>
                                      <span className="break-all">{event.uploaderName || event.uploaderEmail}</span>
                                    </div>
                                  )}
                                </>
                              ) : (
                                <>
                                  <div className="flex gap-2">
                                    <span className="text-muted-foreground">{tp('video')}:</span>
                                    <span>{event.videoName}</span>
                                  </div>
                                  <div className="flex gap-2">
                                    <span className="text-muted-foreground">{tc('version')}:</span>
                                    <span>{event.versionLabel}</span>
                                  </div>
                                  <div className="flex gap-2">
                                    <span className="text-muted-foreground">{t('content')}:</span>
                                    <span>
                                      {event.assetFileNames && event.assetFileNames.length > 0
                                        ? t('zipAssets', { count: event.assetFileNames.length })
                                        : event.assetFileName
                                        ? event.assetFileName
                                        : t('fullVideoFile')}
                                    </span>
                                  </div>
                                  {event.assetFileNames && event.assetFileNames.length > 0 && (
                                    <div className="pl-3 mt-1 border-l-2 border-border space-y-0.5">
                                      {event.assetFileNames.map((fileName, idx) => (
                                        <div key={idx} className="text-muted-foreground font-mono break-all">
                                          {fileName}
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}

              {/* Pagination Controls */}
              {activity.length > activityPerPage && (
                <div className="flex items-center justify-between px-3 py-2 border-t">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={(e) => { e.stopPropagation(); setActivityPage(p => Math.max(1, p - 1)) }}
                    disabled={activityPage === 1}
                  >
                    {tc('previous')}
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    {tc('pageOf', { page: activityPage, pages: Math.ceil(activity.length / activityPerPage) })}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={(e) => { e.stopPropagation(); setActivityPage(p => Math.min(Math.ceil(activity.length / activityPerPage), p + 1)) }}
                    disabled={activityPage >= Math.ceil(activity.length / activityPerPage)}
                  >
                    {tc('next')}
                  </Button>
                </div>
              )}
            </div>
          </Card>
        </div>
      </div>
    </div>
  )
}
