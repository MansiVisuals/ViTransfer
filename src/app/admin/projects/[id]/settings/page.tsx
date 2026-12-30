'use client'

import { useState, useEffect } from 'react'
import { useParams } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { PasswordInput } from '@/components/ui/password-input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { CollapsibleSection } from '@/components/ui/collapsible-section'
import { ReprocessModal } from '@/components/ReprocessModal'
import { RecipientManager } from '@/components/RecipientManager'
import { ScheduleSelector } from '@/components/ScheduleSelector'
import { SharePasswordRequirements } from '@/components/SharePasswordRequirements'
import { CompanyNameInput } from '@/components/CompanyNameInput'
import { apiFetch } from '@/lib/api-client'
import { sanitizeSlug, generateRandomSlug, generateSecurePassword } from '@/lib/password-utils'
import { apiPatch, apiPost } from '@/lib/api-client'
import { copyToClipboard } from '@/lib/clipboard'
import { logError } from '@/lib/logging'
import Link from 'next/link'
import { ArrowLeft, Save, RefreshCw, Copy, Check, Calendar, FileText, Users, Share2, Video, Shield } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useTranslations } from 'next-intl'

interface Project {
  id: string
  title: string
  slug: string
  description: string | null
  companyName: string | null
  clientCompanyId: string | null
  enableRevisions: boolean
  maxRevisions: number
  restrictCommentsToLatestVersion: boolean
  hideFeedback: boolean
  timestampDisplay: string
  sharePassword: string | null
  authMode: string
  guestMode: boolean
  guestLatestOnly: boolean
  guestShowPhotos: boolean
  previewResolution: string
  watermarkEnabled: boolean
  watermarkText: string | null
  skipTranscoding: boolean
  watermarkPositions: string
  watermarkOpacity: number
  watermarkFontSize: string
  applyPreviewLut: boolean
  allowAssetDownload: boolean
  allowPhotoDownload: boolean
  allowClientAssetUpload: boolean
  allowReverseShare: boolean
  photoOnlyShare: boolean
  clientCanApprove: boolean
  usePreviewForApprovedPlayback: boolean
  showClientTutorial: boolean
  clientNotificationSchedule: string
  clientNotificationTime: string | null
  clientNotificationDay: number | null
  dueDate: string | null
  dueReminder: string | null
}

export default function ProjectSettingsPage() {
  const params = useParams()
  const t = useTranslations('projects')
  const tc = useTranslations('common')
  const projectId = params?.id as string

  const [project, setProject] = useState<Project | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState(false)
  const [copiedPassword, setCopiedPassword] = useState(false)

  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [companyName, setCompanyName] = useState('')
  const [clientCompanyId, setClientCompanyId] = useState<string | null>(null)
  const [enableRevisions, setEnableRevisions] = useState(false)
  const [maxRevisions, setMaxRevisions] = useState<number | ''>('')
  const [restrictCommentsToLatestVersion, setRestrictCommentsToLatestVersion] = useState(false)
  const [hideFeedback, setHideFeedback] = useState(false)
  const [timestampDisplay, setTimestampDisplay] = useState<'AUTO' | 'TIMECODE'>('TIMECODE')
  const [sharePassword, setSharePassword] = useState('')
  const [authMode, setAuthMode] = useState('PASSWORD')
  const [guestMode, setGuestMode] = useState(false)
  const [guestLatestOnly, setGuestLatestOnly] = useState(true)
  const [guestShowPhotos, setGuestShowPhotos] = useState(false)
  const [useCustomSlug, setUseCustomSlug] = useState(false)
  const [customSlugValue, setCustomSlugValue] = useState('')
  const [previewResolution, setPreviewResolution] = useState('720p')
  const [skipTranscoding, setSkipTranscoding] = useState(false)
  const [watermarkEnabled, setWatermarkEnabled] = useState(true)
  const [watermarkText, setWatermarkText] = useState('')
  const [useCustomWatermark, setUseCustomWatermark] = useState(false)
  const [watermarkPositions, setWatermarkPositions] = useState('center')
  const [watermarkOpacity, setWatermarkOpacity] = useState(30)
  const [watermarkFontSize, setWatermarkFontSize] = useState('medium')
  const [applyPreviewLut, setApplyPreviewLut] = useState(true)
  const [allowAssetDownload, setAllowAssetDownload] = useState(true)
  const [allowPhotoDownload, setAllowPhotoDownload] = useState(true)
  const [allowClientAssetUpload, setAllowClientAssetUpload] = useState(false)
  const [allowReverseShare, setAllowReverseShare] = useState(false)
  const [photoOnlyShare, setPhotoOnlyShare] = useState(false)
  const [clientCanApprove, setClientCanApprove] = useState(true)
  const [usePreviewForApprovedPlayback, setUsePreviewForApprovedPlayback] = useState(false)
  const [showClientTutorial, setShowClientTutorial] = useState(true)

  const [clientNotificationSchedule, setClientNotificationSchedule] = useState('HOURLY')
  const [clientNotificationTime, setClientNotificationTime] = useState('09:00')
  const [clientNotificationDay, setClientNotificationDay] = useState(1)

  const [dueDate, setDueDate] = useState('')
  const [dueReminder, setDueReminder] = useState<'NONE' | 'DAY_BEFORE' | 'WEEK_BEFORE'>('NONE')

  const [smtpConfigured, setSmtpConfigured] = useState(true)
  const [recipients, setRecipients] = useState<any[]>([])
  const hasRecipientWithEmail = recipients?.some((r: any) => r.email && r.email.trim() !== '') || false

  const [showProjectDetails, setShowProjectDetails] = useState(false)
  const [showClientInfo, setShowClientInfo] = useState(false)
  const [showClientSharePage, setShowClientSharePage] = useState(false)
  const [showVideoProcessing, setShowVideoProcessing] = useState(false)
  const [showSecurity, setShowSecurity] = useState(false)

  const [activeSection, setActiveSection] = useState('project-details')

  const [originalSettings, setOriginalSettings] = useState({
    title: '',
    previewResolution: '720p',
    skipTranscoding: false,
    watermarkEnabled: true,
    watermarkText: null as string | null,
    watermarkPositions: 'center',
    watermarkOpacity: 30,
    watermarkFontSize: 'medium',
    applyPreviewLut: true,
  })

  const [showReprocessModal, setShowReprocessModal] = useState(false)
  const [pendingUpdates, setPendingUpdates] = useState<any>(null)
  const [reprocessing, setReprocessing] = useState(false)

  const autoGeneratedSlug = sanitizeSlug(title)
  const slug = useCustomSlug ? customSlugValue : autoGeneratedSlug
  const sanitizedSlug = sanitizeSlug(slug)

  const copyPassword = async () => {
    if (sharePassword && (await copyToClipboard(sharePassword))) {
      setCopiedPassword(true)
      setTimeout(() => setCopiedPassword(false), 2000)
    }
  }

  useEffect(() => {
    async function loadProject() {
      try {
        const response = await apiFetch(`/api/projects/${projectId}`)
        if (!response.ok) {
          throw new Error(t('failedToLoad'))
        }
        const data = await response.json()
        setProject(data)

        setSmtpConfigured(data.smtpConfigured !== false)
        setRecipients(data.recipients || [])

        setTitle(data.title)
        setDescription(data.description || '')
        setCompanyName(data.companyName || '')
        setClientCompanyId(data.clientCompanyId || null)
        setEnableRevisions(data.enableRevisions)
        setMaxRevisions(data.maxRevisions)
        setRestrictCommentsToLatestVersion(data.restrictCommentsToLatestVersion)
        setHideFeedback(data.hideFeedback || false)
        setTimestampDisplay(data.timestampDisplay || 'TIMECODE')
        setPreviewResolution(data.previewResolution)
        setSkipTranscoding(data.skipTranscoding ?? false)
        setWatermarkEnabled(data.watermarkEnabled ?? true)
        setWatermarkText(data.watermarkText || '')
        setUseCustomWatermark(!!data.watermarkText)
        setWatermarkPositions(data.watermarkPositions || 'center')
        setWatermarkOpacity(data.watermarkOpacity ?? 30)
        setWatermarkFontSize(data.watermarkFontSize || 'medium')
        setApplyPreviewLut(data.applyPreviewLut ?? true)
        setAllowAssetDownload(data.allowAssetDownload ?? true)
        setAllowPhotoDownload(data.allowPhotoDownload ?? true)
        setAllowClientAssetUpload(data.allowClientAssetUpload ?? false)
        setAllowReverseShare(data.allowReverseShare ?? false)
        setPhotoOnlyShare(data.photoOnlyShare ?? false)
        setClientCanApprove(data.clientCanApprove ?? true)
        setUsePreviewForApprovedPlayback(data.usePreviewForApprovedPlayback ?? false)
        setShowClientTutorial(data.showClientTutorial ?? true)
        setAuthMode(data.authMode || 'PASSWORD')
        setGuestMode(data.guestMode || false)
        setGuestLatestOnly(data.guestLatestOnly ?? true)
        setGuestShowPhotos(data.guestShowPhotos ?? false)
        setSharePassword(data.sharePassword || '')

        setOriginalSettings({
          title: data.title,
          previewResolution: data.previewResolution,
          skipTranscoding: data.skipTranscoding ?? false,
          watermarkEnabled: data.watermarkEnabled ?? true,
          watermarkText: data.watermarkText,
          watermarkPositions: data.watermarkPositions || 'center',
          watermarkOpacity: data.watermarkOpacity ?? 30,
          watermarkFontSize: data.watermarkFontSize || 'medium',
          applyPreviewLut: data.applyPreviewLut ?? true,
        })

        // Check if slug was manually customized
        const autoGeneratedSlug = sanitizeSlug(data.title)
        if (data.slug !== autoGeneratedSlug) {
          setUseCustomSlug(true)
          setCustomSlugValue(data.slug)
        }

        if (data.dueDate) {
          // Stored as noon UTC of the chosen day, so the UTC date part is that day
          setDueDate(String(data.dueDate).slice(0, 10))
        }
        setDueReminder(data.dueReminder || 'NONE')

        setClientNotificationSchedule(data.clientNotificationSchedule || 'HOURLY')
        setClientNotificationTime(data.clientNotificationTime || '09:00')
        setClientNotificationDay(data.clientNotificationDay ?? 1)

        setInitialLoadComplete(true)
      } catch (err) {
        setError(t('failedToLoadSettings'))
      } finally {
        setLoading(false)
      }
    }

    loadProject()
  }, [projectId, t])

  const [initialLoadComplete, setInitialLoadComplete] = useState(false)

  useEffect(() => {
    if (initialLoadComplete && authMode === 'NONE') {
      setSharePassword('')
    }
  }, [authMode, initialLoadComplete])

  async function handleSave() {
    setSaving(true)
    setError('')
    setSuccess(false)

    try {
      const sanitizedSlug = sanitizeSlug(slug)

      if (!sanitizedSlug) {
        setError(t('shareLinkEmpty'))
        setSaving(false)
        return
      }

      if ((authMode === 'OTP' || authMode === 'BOTH') && !smtpConfigured) {
        setError(t('otpRequiresSMTP'))
        setSaving(false)
        return
      }

      if ((authMode === 'OTP' || authMode === 'BOTH') && !hasRecipientWithEmail) {
        setError(t('otpRequiresRecipients'))
        setSaving(false)
        return
      }

      const finalMaxRevisions = typeof maxRevisions === 'number' ? maxRevisions : parseInt(String(maxRevisions), 10) || 1

      if (enableRevisions && finalMaxRevisions < 1) {
        setError(t('maxRevisionsMinError'))
        setSaving(false)
        return
      }

      const updates: any = {
        title,
        slug: sanitizedSlug,
        description: description || null,
        companyName: companyName || null,
        clientCompanyId: clientCompanyId || null,
        enableRevisions,
        maxRevisions: enableRevisions ? finalMaxRevisions : 0,
        restrictCommentsToLatestVersion,
        hideFeedback,
        timestampDisplay,
        previewResolution,
        skipTranscoding,
        watermarkEnabled,
        watermarkText: useCustomWatermark ? watermarkText : null,
        watermarkPositions,
        watermarkOpacity,
        watermarkFontSize,
        applyPreviewLut,
        allowAssetDownload,
        allowPhotoDownload,
        allowClientAssetUpload,
        allowReverseShare,
        photoOnlyShare,
        clientCanApprove,
        usePreviewForApprovedPlayback,
        showClientTutorial,
        sharePassword: sharePassword || null,
        authMode,
        guestMode,
        guestLatestOnly,
        guestShowPhotos,
        clientNotificationSchedule,
        clientNotificationTime: (clientNotificationSchedule === 'DAILY' || clientNotificationSchedule === 'WEEKLY') ? clientNotificationTime : null,
        clientNotificationDay: clientNotificationSchedule === 'WEEKLY' ? clientNotificationDay : null,
        dueDate: dueDate ? `${dueDate}T12:00:00.000Z` : null,
        dueReminder: dueDate ? dueReminder : null,
      }

      const currentWatermarkText = useCustomWatermark ? watermarkText : null
      const processingSettingsChanged =
        title !== originalSettings.title ||
        previewResolution !== originalSettings.previewResolution ||
        skipTranscoding !== originalSettings.skipTranscoding ||
        watermarkEnabled !== originalSettings.watermarkEnabled ||
        currentWatermarkText !== originalSettings.watermarkText ||
        watermarkPositions !== originalSettings.watermarkPositions ||
        watermarkOpacity !== originalSettings.watermarkOpacity ||
        watermarkFontSize !== originalSettings.watermarkFontSize ||
        applyPreviewLut !== originalSettings.applyPreviewLut

      if (processingSettingsChanged) {
        setPendingUpdates(updates)
        setShowReprocessModal(true)
        setSaving(false)
        return
      }

      await saveSettings(updates)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('failedToSave'))
      setSaving(false)
    }
  }

  async function saveSettings(updates: any, shouldReprocess = false) {
    setSaving(true)
    setError('')

    try {
      await apiPatch(`/api/projects/${projectId}`, updates)

      const sanitizedSlug = updates.slug
      if (useCustomSlug) {
        setCustomSlugValue(sanitizedSlug)
      }

      const reprocessFailed = shouldReprocess && !(await reprocessVideos())

      if (reprocessFailed) {
        setError(t('failedToReprocessVideos'))
      } else {
        setSuccess(true)
        setTimeout(() => setSuccess(false), 3000)
      }

      const refreshResponse = await apiFetch(`/api/projects/${projectId}`)
      if (refreshResponse.ok) {
        const refreshedData = await refreshResponse.json()
        setProject(refreshedData)
        setWatermarkEnabled(refreshedData.watermarkEnabled ?? true)
        setWatermarkText(refreshedData.watermarkText || '')
        setUseCustomWatermark(!!refreshedData.watermarkText)
        setWatermarkPositions(refreshedData.watermarkPositions || 'center')
        setWatermarkOpacity(refreshedData.watermarkOpacity ?? 30)
        setWatermarkFontSize(refreshedData.watermarkFontSize || 'medium')
        setApplyPreviewLut(refreshedData.applyPreviewLut ?? true)

        // A failed reprocess keeps the old baseline, so the next save offers it again
        if (!reprocessFailed) {
          setOriginalSettings({
            title: refreshedData.title,
            previewResolution: refreshedData.previewResolution,
            skipTranscoding: refreshedData.skipTranscoding ?? false,
            watermarkEnabled: refreshedData.watermarkEnabled ?? true,
            watermarkText: refreshedData.watermarkText,
            watermarkPositions: refreshedData.watermarkPositions || 'center',
            watermarkOpacity: refreshedData.watermarkOpacity ?? 30,
            watermarkFontSize: refreshedData.watermarkFontSize || 'medium',
            applyPreviewLut: refreshedData.applyPreviewLut ?? true,
          })
        }
      }

      setShowReprocessModal(false)
      setPendingUpdates(null)
    } catch (err) {
      setShowReprocessModal(false)
      setPendingUpdates(null)
      setError(err instanceof Error ? err.message : t('failedToSave'))
    } finally {
      setSaving(false)
    }
  }

  // Resolves to false instead of throwing: the settings are already saved at this point
  async function reprocessVideos(): Promise<boolean> {
    setReprocessing(true)
    try {
      await apiPost(`/api/projects/${projectId}/reprocess`, {})
      return true
    } catch (err) {
      logError('Error reprocessing videos:', err)
      return false
    } finally {
      setReprocessing(false)
    }
  }

  if (loading) {
    return (
      <div className="flex-1 min-h-0 bg-background flex items-center justify-center">
        <p className="text-muted-foreground">{tc('loading')}</p>
      </div>
    )
  }

  if (!project) {
    return (
      <div className="flex-1 min-h-0 bg-background flex items-center justify-center">
        <p className="text-muted-foreground">{t('projectNotFound')}</p>
      </div>
    )
  }

  const settingSections = [
    { id: 'project-details', label: t('projectDetails'), icon: FileText },
    { id: 'client-info', label: t('clientInfoNotifications'), icon: Users },
    { id: 'client-share', label: t('clientSharePage'), icon: Share2 },
    { id: 'video-processing', label: t('videoProcessing'), icon: Video },
    { id: 'security', label: t('security'), icon: Shield },
  ]

  return (
    <div className="flex-1 min-h-0 bg-background">
      <div className="max-w-screen-2xl mx-auto px-3 sm:px-4 lg:px-6 py-3 sm:py-6">
        <div className="mb-4 sm:mb-6">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4">
              <Link href={`/admin/projects/${projectId}`}>
                <Button variant="outline" size="default" className="justify-start px-3">
                  <ArrowLeft className="w-4 h-4 mr-2" />
                  <span className="hidden sm:inline">{t('backToProject')}</span>
                  <span className="sm:hidden">{tc('back')}</span>
                </Button>
              </Link>
              <div className="min-w-0">
                <h1 className="text-2xl sm:text-3xl font-bold">{t('projectSettings')}</h1>
                <p className="text-sm sm:text-base text-muted-foreground mt-1 truncate">{project.title}</p>
              </div>
            </div>

            <Button onClick={handleSave} variant="default" disabled={saving} size="lg" className="w-full sm:w-auto">
              <Save className="w-4 h-4 mr-2" />
              {saving ? tc('saving') : tc('saveChanges')}
            </Button>
          </div>
        </div>

        {error && (
          <div className="mb-4 sm:mb-6 p-3 sm:p-4 bg-destructive-visible border-2 border-destructive-visible rounded-lg">
            <p className="text-xs sm:text-sm text-destructive font-medium">{error}</p>
          </div>
        )}

        {success && (
          <div className="mb-4 sm:mb-6 p-3 sm:p-4 bg-success-visible border-2 border-success-visible rounded-lg">
            <p className="text-xs sm:text-sm text-success font-medium">{t('settingsSaved')}</p>
          </div>
        )}

        {/* Section content blocks (shared between mobile and desktop layouts) */}
        {(() => {
          const projectDetailsContent = (
            <>
	              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
	                <div className="space-y-2">
	                  <Label htmlFor="title">{t('titleLabel')}</Label>
	                  <Input
                    id="title"
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder={t('titlePlaceholderShort')}
                  />
                  <p className="text-xs text-muted-foreground">
                    {t('titleHint')}
                  </p>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="description">{t('descriptionLabel')}</Label>
                  <Textarea
                    id="description"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder={t('descriptionPlaceholderShort')}
                    rows={3}
                  />
                  <p className="text-xs text-muted-foreground">
                    {t('descriptionHint')}
                  </p>
                </div>
              </div>

              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 flex-1">
                    <Label htmlFor="useCustomSlug">{t('customLink')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('customLinkDescription')}
                    </p>
                  </div>
                  <Switch
                    id="useCustomSlug"
                    checked={useCustomSlug}
                    onCheckedChange={setUseCustomSlug}
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="slug">{t('shareLink')}</Label>
                  <div className="flex gap-2 items-center">
                    <span className="text-xs sm:text-sm text-muted-foreground whitespace-nowrap">
                      /share/
                    </span>
                    {useCustomSlug ? (
                      <>
                        <Input
                          id="slug"
                          type="text"
                          value={customSlugValue}
                          onChange={(e) => setCustomSlugValue(e.target.value)}
                          placeholder={t('shareLinkPlaceholder')}
                          className="flex-1"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setCustomSlugValue(generateRandomSlug())}
                          title={t('generateRandomURL')}
                          className="h-10 w-10 p-0 flex-shrink-0"
                        >
                          <RefreshCw className="w-4 h-4" />
                        </Button>
                      </>
                    ) : (
                      <Input
                        id="slug"
                        type="text"
                        value={autoGeneratedSlug}
                        disabled
                        className="flex-1 opacity-60"
                      />
                    )}
                  </div>
                  {useCustomSlug && customSlugValue && customSlugValue !== sanitizedSlug && (
                    <p className="text-xs text-warning">
                      {t('willBeSavedAs')} <span className="font-mono font-semibold">{sanitizedSlug}</span>
                    </p>
                  )}
                  <p className="text-xs text-muted-foreground">
	                    {useCustomSlug
	                      ? t('customSlugHint')
	                      : t('autoSlugHint')}
	                  </p>
	                </div>
	              </div>

              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 flex-1">
                    <Label htmlFor="enableRevisions">{t('enableRevisionTracking')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('enableRevisionTrackingDescription')}
                    </p>
                  </div>
                  <Switch
                    id="enableRevisions"
                    checked={enableRevisions}
                    onCheckedChange={setEnableRevisions}
                  />
                </div>

                {enableRevisions && (
                  <div className="space-y-2">
                    <Label htmlFor="maxRevisions">{t('maxRevisions')}</Label>
                    <Input
                      id="maxRevisions"
                      type="number"
                      min="1"
                      max="20"
                      value={maxRevisions}
                      onChange={(e) => {
                        const val = e.target.value
                        if (val === '') {
                          setMaxRevisions('')
                        } else {
                          const num = parseInt(val, 10)
                          if (!isNaN(num)) setMaxRevisions(num)
                        }
                      }}
                      onBlur={(e) => {
                        const val = e.target.value
                        if (val === '') {
                          setMaxRevisions(1)
                        } else {
                          const num = parseInt(val, 10)
                          if (isNaN(num) || num < 1) setMaxRevisions(1)
                          else if (num > 20) setMaxRevisions(20)
                        }
                      }}
                    />
                    <p className="text-xs text-muted-foreground">
                      {t('maxRevisionsHint')}
                    </p>
                  </div>
                )}
              </div>

              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <Label htmlFor="dueDate" className="flex items-center gap-2">
                  <Calendar className="w-4 h-4" />
                  {t('dueDateLabel')}
                </Label>
                <div className="space-y-3">
                  <Input
                    id="dueDate"
                    type="date"
                    value={dueDate}
                    onChange={(e) => setDueDate(e.target.value)}
                  />
                  <p className="text-xs text-muted-foreground">
                    {t('dueDateHint')}
                  </p>

                  {dueDate && (
                    <div className="space-y-2 pt-2 border-t border-border">
                      <Label htmlFor="dueReminder">{t('reminder')}</Label>
                      <Select value={dueReminder} onValueChange={(v) => setDueReminder(v as 'NONE' | 'DAY_BEFORE' | 'WEEK_BEFORE')}>
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="NONE">{t('noReminder')}</SelectItem>
                          <SelectItem value="DAY_BEFORE">{t('dayBefore')}</SelectItem>
                          <SelectItem value="WEEK_BEFORE">{t('weekBefore')}</SelectItem>
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">
                        {t('reminderHint')}
                      </p>
                    </div>
                  )}

                  {dueDate && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="text-xs text-muted-foreground"
                      onClick={() => { setDueDate(''); setDueReminder('NONE') }}
                    >
                      {t('clearDueDate')}
                    </Button>
                  )}
                </div>
              </div>
            </>
          )

          // Client Info & Notifications content
          const clientInfoContent = (
            <>
              {/* Company/Brand Selection */}
              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <div className="space-y-2">
                  <Label htmlFor="companyName">{t('companyBrandName')}</Label>
                  <CompanyNameInput
                    value={companyName}
                    selectedId={clientCompanyId}
                    onChange={(name, id) => {
                      setCompanyName(name)
                      setClientCompanyId(id)
                    }}
                  />
                  <p className="text-xs text-muted-foreground">
                    {t('companyBrandNameHint')}
                  </p>
                </div>
              </div>

              {/* Recipients */}
              <div className="space-y-3">
                <RecipientManager
                  projectId={projectId}
                  companyId={clientCompanyId}
                  onError={setError}
                  onRecipientsChange={setRecipients}
                />
              </div>

              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <ScheduleSelector
                  schedule={clientNotificationSchedule}
                  time={clientNotificationTime}
                  day={clientNotificationDay}
                  onScheduleChange={setClientNotificationSchedule}
                  onTimeChange={setClientNotificationTime}
                  onDayChange={setClientNotificationDay}
                  label={t('clientNotificationSchedule')}
	                  description={t('clientNotificationScheduleDescription')}
	                />
	              </div>
            </>
          )

          // Client Share Page content
          const clientShareContent = (
            <>
              {/* ── Delivery ─────────────────────────────────────────────── */}
              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 flex-1">
                    <Label htmlFor="photoOnlyShare">{t('photoOnlyShare')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('photoOnlyShareDescription')}
                    </p>
                  </div>
                  <Switch
                    id="photoOnlyShare"
                    checked={photoOnlyShare}
                    onCheckedChange={setPhotoOnlyShare}
                  />
                </div>
              </div>

              {/* ── Approval & Workflow ─────────────────────────────────── */}
              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 flex-1">
                    <Label htmlFor="clientCanApprove">{t('allowClientApproval')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('allowClientApprovalDescription')}
                    </p>
                  </div>
                  <Switch
                    id="clientCanApprove"
                    checked={clientCanApprove}
                    onCheckedChange={setClientCanApprove}
                  />
                </div>

                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 flex-1">
                    <Label htmlFor="usePreviewForApprovedPlayback">{t('usePreviewForApproved')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('usePreviewForApprovedDescription')}
                    </p>
                  </div>
                  <Switch
                    id="usePreviewForApprovedPlayback"
                    checked={usePreviewForApprovedPlayback}
                    onCheckedChange={setUsePreviewForApprovedPlayback}
                  />
                </div>
                {usePreviewForApprovedPlayback && watermarkEnabled && (
                  <p className="text-xs text-muted-foreground italic">
                    {t('cleanPreviewHint')}
                  </p>
                )}
              </div>

              {/* ── Client Access ────────────────────────────────────────── */}
              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 flex-1">
                    <Label htmlFor="allowAssetDownload">{t('allowAssetDownloads')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('allowAssetDownloadsDescription')}
                    </p>
                  </div>
                  <Switch
                    id="allowAssetDownload"
                    checked={allowAssetDownload}
                    onCheckedChange={setAllowAssetDownload}
                  />
                </div>

                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 flex-1">
                    <Label htmlFor="allowPhotoDownload">{t('allowPhotoDownloads')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('allowPhotoDownloadsDescription')}
                    </p>
                  </div>
                  <Switch
                    id="allowPhotoDownload"
                    checked={allowPhotoDownload}
                    onCheckedChange={setAllowPhotoDownload}
                  />
                </div>

                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 flex-1">
                    <Label htmlFor="allowClientAssetUpload">{t('allowClientFileAttachments')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('allowClientFileAttachmentsDescription')}
                    </p>
                  </div>
                  <Switch
                    id="allowClientAssetUpload"
                    checked={allowClientAssetUpload}
                    onCheckedChange={setAllowClientAssetUpload}
                  />
                </div>

                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 flex-1">
                    <Label htmlFor="allowReverseShare">{t('allowReverseShare')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('allowReverseShareDescription')}
                    </p>
                  </div>
                  <Switch
                    id="allowReverseShare"
                    checked={allowReverseShare}
                    onCheckedChange={setAllowReverseShare}
                  />
                </div>
              </div>

              {/* ── Presentation ─────────────────────────────────────────── */}
              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 flex-1">
                    <Label htmlFor="showClientTutorial">{t('showClientTutorial')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('showClientTutorialDescription')}
                    </p>
                  </div>
                  <Switch
                    id="showClientTutorial"
                    checked={showClientTutorial}
                    onCheckedChange={setShowClientTutorial}
                  />
                </div>

                <div className="flex items-center justify-between gap-4 pt-2 mt-1 border-t border-border">
                  <div className="space-y-0.5 flex-1">
                    <Label htmlFor="hideFeedback">{t('hideFeedbackSection')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('hideFeedbackSectionDescription')}
                    </p>
                  </div>
                  <Switch
                    id="hideFeedback"
                    checked={hideFeedback}
                    onCheckedChange={setHideFeedback}
                  />
                </div>

                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 flex-1">
                    <Label htmlFor="restrictComments">{t('restrictCommentsLatest')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('restrictCommentsLatestDescription')}
                    </p>
                  </div>
                  <Switch
                    id="restrictComments"
                    checked={restrictCommentsToLatestVersion}
                    onCheckedChange={setRestrictCommentsToLatestVersion}
                  />
                </div>

                <div className="space-y-2 pt-2 mt-2 border-t border-border">
                  <Label>{t('commentTimestampDisplay')}</Label>
                  <Select value={timestampDisplay} onValueChange={(v) => setTimestampDisplay(v as 'AUTO' | 'TIMECODE')}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="TIMECODE">{t('timecodeFormat')}</SelectItem>
                      <SelectItem value="AUTO">{t('simpleTimeFormat')}</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    {t('commentTimestampDisplayHint')}
                  </p>
                </div>
              </div>
            </>
          )

          // Video Processing content
          const videoProcessingContent = (
            <>
              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <div className="flex items-center justify-between">
                  <div className="space-y-0.5">
                    <Label htmlFor="skipTranscoding">{t('skipTranscoding')}</Label>
                    <p className="text-xs text-muted-foreground">{t('skipTranscodingHint')}</p>
                  </div>
                  <Switch id="skipTranscoding" checked={skipTranscoding} onCheckedChange={(checked) => {
                    setSkipTranscoding(checked)
                    if (checked) {
                      setWatermarkEnabled(false)
                      setApplyPreviewLut(false)
                    }
                  }} />
                </div>
                {skipTranscoding && (
                  <p className="text-xs text-warning">{t('skipTranscodingWarning')}</p>
                )}
              </div>

              {!skipTranscoding && (
	              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
	                <div className="space-y-2">
	                  <Label>{t('previewResolution')}</Label>
	                  <Select value={previewResolution} onValueChange={setPreviewResolution}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="720p">{t('resolution720p')}</SelectItem>
                      <SelectItem value="1080p">{t('resolution1080p')}</SelectItem>
                      <SelectItem value="2160p">{t('resolution2160p')}</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    {t('previewResolutionHint')}
                  </p>
                </div>
              </div>
              )}

              {!skipTranscoding && (
              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <div className="flex items-center justify-between">
                  <div className="space-y-0.5">
                    <Label htmlFor="watermarkEnabled">{t('enableWatermarks')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('enableWatermarksDescription')}
                    </p>
                  </div>
                  <Switch
                    id="watermarkEnabled"
                    checked={watermarkEnabled}
                    onCheckedChange={setWatermarkEnabled}
                  />
                </div>

                {watermarkEnabled && (
                  <>
                    <div className="flex items-center justify-between">
                      <div className="space-y-0.5">
                        <Label htmlFor="customWatermark">{t('customWatermarkText')}</Label>
                        <p className="text-xs text-muted-foreground">
                          {t('customWatermarkTextDescription')}
                        </p>
                      </div>
                      <Switch
                        id="customWatermark"
                        checked={useCustomWatermark}
                        onCheckedChange={setUseCustomWatermark}
                      />
                    </div>

                    {useCustomWatermark && (
                      <div className="space-y-2">
                        <Input
                          value={watermarkText}
                          onChange={(e) => setWatermarkText(e.target.value)}
                          placeholder={t('watermarkPlaceholder')}
                          className="font-mono"
                          maxLength={100}
                        />
                        <p className="text-xs text-muted-foreground">
                          {t('watermarkDefaultHint', { title: project?.title })}
                          <br />
                          <span className="text-warning">{t('watermarkAllowedChars')}</span>
                        </p>
                      </div>
                    )}

                    <div className="space-y-2 pt-2 border-t border-border">
                      <Label>{t('watermarkPositions')}</Label>
                      <p className="text-xs text-muted-foreground">{t('watermarkPositionsHint')}</p>
                      <div className="flex flex-wrap gap-2 mt-1">
                        {(['center', 'top-left', 'top-right', 'bottom-left', 'bottom-right'] as const).map((pos) => {
                          const selected = watermarkPositions.split(',').map(p => p.trim()).includes(pos)
                          return (
                            <button
                              key={pos}
                              type="button"
                              onClick={() => {
                                const current = new Set(watermarkPositions.split(',').map(p => p.trim()).filter(Boolean))
                                if (current.has(pos)) {
                                  current.delete(pos)
                                  if (current.size === 0) return
                                } else {
                                  current.add(pos)
                                }
                                setWatermarkPositions(Array.from(current).join(','))
                              }}
                              className={`px-3 py-1.5 text-xs rounded-md border transition-colors ${
                                selected
                                  ? 'bg-primary text-primary-foreground border-primary'
                                  : 'bg-muted/50 text-muted-foreground border-border hover:border-primary/50'
                              }`}
                            >
                              {t(`position.${pos}`)}
                            </button>
                          )
                        })}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <Label>{t('watermarkFontSize')}</Label>
                      <Select value={watermarkFontSize} onValueChange={setWatermarkFontSize}>
                        <SelectTrigger>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="small">{t('fontSizeSmall')}</SelectItem>
                          <SelectItem value="medium">{t('fontSizeMedium')}</SelectItem>
                          <SelectItem value="large">{t('fontSizeLarge')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <Label>{t('watermarkOpacity')}</Label>
                        <span className="text-xs text-muted-foreground">{watermarkOpacity}%</span>
                      </div>
                      <input
                        type="range"
                        min={10}
                        max={100}
                        step={5}
                        value={watermarkOpacity}
                        onChange={(e) => setWatermarkOpacity(Number(e.target.value))}
                        className="w-full accent-primary"
                      />
                      <div className="flex justify-between text-xs text-muted-foreground">
                        <span>{t('opacitySubtle')}</span>
                        <span>{t('opacityBold')}</span>
                      </div>
                    </div>
                  </>
                )}
              </div>
              )}

              {!skipTranscoding && (
              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <div className="flex items-center justify-between">
                  <div className="space-y-0.5">
                    <Label htmlFor="applyPreviewLut">{t('applyPreviewLut')}</Label>
                    <p className="text-xs text-muted-foreground">{t('applyPreviewLutHint')}</p>
                  </div>
                  <Switch id="applyPreviewLut" checked={applyPreviewLut} onCheckedChange={setApplyPreviewLut} />
                </div>
              </div>
              )}
            </>
          )

          // Security content
          const securityContent = (
            <>
	              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
	                <div className="space-y-2">
	                  <Label>{t('authMethod')}</Label>
	                  <Select value={authMode} onValueChange={setAuthMode}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="PASSWORD">{t('passwordOnly')}</SelectItem>
                      <SelectItem value="OTP" disabled={!smtpConfigured || !hasRecipientWithEmail}>
                        {t('otpOnly')} {!smtpConfigured || !hasRecipientWithEmail ? t('requiresSMTP') : ''}
                      </SelectItem>
                      <SelectItem value="BOTH" disabled={!smtpConfigured || !hasRecipientWithEmail}>
                        {t('bothAuth')} {!smtpConfigured || !hasRecipientWithEmail ? t('requiresSMTP') : ''}
                      </SelectItem>
                      <SelectItem value="NONE">{t('noAuth')}</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    {authMode === 'PASSWORD' && t('passwordDescriptionLong')}
                    {authMode === 'OTP' && t('otpDescriptionLong')}
                    {authMode === 'BOTH' && t('bothDescriptionLong')}
                    {authMode === 'NONE' && t('noAuthDescription')}
                  </p>
                  {!smtpConfigured && authMode !== 'NONE' && (
                    <p className="text-xs text-muted-foreground mt-1">
                      {t('configureSMTPLong')}
                    </p>
                  )}
                  {smtpConfigured && !hasRecipientWithEmail && authMode !== 'NONE' && (
                    <p className="text-xs text-muted-foreground mt-1">
                      {t('addRecipientForOtp')}
                    </p>
                  )}
                </div>

                {authMode === 'NONE' && (
                  <div className="flex items-start gap-2 p-3 bg-warning-visible border-2 border-warning-visible rounded-md">
                    <span className="text-warning text-sm font-bold">!</span>
                    <p className="text-sm text-warning font-medium">
                      {guestMode ? t('noAuthWarningGuest') : t('noAuthWarningFull')}
                    </p>
                  </div>
                )}
              </div>

              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <div className="flex items-center justify-between gap-4">
                  <div className="space-y-0.5 flex-1">
                    <Label htmlFor="guestMode">{t('guestMode')}</Label>
                    <p className="text-xs text-muted-foreground">
                      {t('guestModeDescription')}
                    </p>
                  </div>
                  <Switch
                    id="guestMode"
                    checked={guestMode}
                    onCheckedChange={setGuestMode}
                  />
                </div>

                {authMode === 'NONE' && !guestMode && (
                  <div className="flex items-start gap-2 p-3 bg-primary-visible border border-primary-visible rounded-md">
                    <span className="text-primary text-sm font-bold">i</span>
                    <p className="text-sm text-primary">
                      <strong>{t('recommended')}:</strong> {t('guestModeRecommendation')}
                    </p>
                  </div>
                )}

                {guestMode && (
                  <div className="flex items-center justify-between gap-4 pt-2 mt-2 border-t border-border">
                    <div className="space-y-0.5 flex-1">
                      <Label htmlFor="guestLatestOnly">{t('restrictToLatestVersion')}</Label>
                      <p className="text-xs text-muted-foreground">
                        {t('restrictToLatestVersionDescription')}
                      </p>
                    </div>
                    <Switch
                      id="guestLatestOnly"
                      checked={guestLatestOnly}
                      onCheckedChange={setGuestLatestOnly}
                    />
                  </div>
                )}

                {guestMode && (
                  <div className="flex items-center justify-between gap-4 pt-2 mt-2 border-t border-border">
                    <div className="space-y-0.5 flex-1">
                      <Label htmlFor="guestShowPhotos">{t('showPhotosToGuests')}</Label>
                      <p className="text-xs text-muted-foreground">
                        {t('showPhotosToGuestsDescription')}
                      </p>
                    </div>
                    <Switch
                      id="guestShowPhotos"
                      checked={guestShowPhotos}
                      onCheckedChange={setGuestShowPhotos}
                    />
                  </div>
                )}

                {authMode === 'NONE' && !guestMode && (
                  <div className="flex items-start gap-2 p-2 bg-warning-visible/50 border border-warning-visible rounded-md">
                    <span className="text-warning text-xs font-bold">!</span>
                    <p className="text-xs text-warning font-medium">
                      {t('guestModeRecommendedWarning')}
                    </p>
                  </div>
                )}
              </div>

              {(authMode === 'PASSWORD' || authMode === 'BOTH') && (
              <div className="space-y-3 border p-4 rounded-lg bg-muted/30">
                <div className="space-y-2">
                  <Label htmlFor="password">{t('sharePagePassword')}</Label>
                  <div className="flex gap-2 w-full">
                    <PasswordInput
                      id="password"
                      value={sharePassword}
                      onChange={(e) => setSharePassword(e.target.value)}
                      placeholder={t('enterPassword')}
                      className="flex-1"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setSharePassword(generateSecurePassword())}
                      title={t('generatePassword')}
                      className="h-10 w-10 p-0 flex-shrink-0"
                    >
                      <RefreshCw className="w-4 h-4" />
                    </Button>
                    {sharePassword && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={copyPassword}
                        title={copiedPassword ? tc('copied') : t('copyPassword')}
                        className="h-10 w-10 p-0 flex-shrink-0"
                      >
                        {copiedPassword ? (
                          <Check className="w-4 h-4 text-green-500" />
                        ) : (
                          <Copy className="w-4 h-4" />
                        )}
                      </Button>
                    )}
                  </div>
                  {sharePassword && (
                    <SharePasswordRequirements password={sharePassword} />
                  )}
                  <p className="text-xs text-muted-foreground">
	                    {t('sharePagePasswordHint')}
	                  </p>
	                </div>
	              </div>
	              )}
            </>
          )

          return (
            <>
              {/* Mobile: stacked collapsible cards */}
              <div className="lg:hidden space-y-4 sm:space-y-6">
                <CollapsibleSection className="border-border" title={t('projectDetails')} description={t('projectDetailsDescription')} open={showProjectDetails} onOpenChange={setShowProjectDetails} contentClassName="space-y-4 border-t pt-4">
                  {projectDetailsContent}
                </CollapsibleSection>
                <CollapsibleSection className="border-border" title={t('clientInfoNotifications')} description={t('clientInfoNotificationsDescription')} open={showClientInfo} onOpenChange={setShowClientInfo} contentClassName="space-y-6 border-t pt-4">
                  {clientInfoContent}
                </CollapsibleSection>
                <CollapsibleSection className="border-border" title={t('clientSharePage')} description={t('clientSharePageDescription')} open={showClientSharePage} onOpenChange={setShowClientSharePage} contentClassName="space-y-6 border-t pt-4">
                  {clientShareContent}
                </CollapsibleSection>
                <CollapsibleSection className="border-border" title={t('videoProcessing')} description={t('videoProcessingDescription')} open={showVideoProcessing} onOpenChange={setShowVideoProcessing} contentClassName="space-y-6 border-t pt-4">
                  {videoProcessingContent}
                </CollapsibleSection>
                <CollapsibleSection className="border-border" title={t('security')} description={t('securityDescription')} open={showSecurity} onOpenChange={setShowSecurity} contentClassName="space-y-4 border-t pt-4">
                  {securityContent}
                </CollapsibleSection>
              </div>

              {/* Desktop: sidebar nav + content panel */}
              <div className="hidden lg:flex gap-6">
                <div className="w-56 flex-shrink-0">
                  <nav className="space-y-1 sticky top-6">
                    {settingSections.map((section) => (
                      <button
                        key={section.id}
                        onClick={() => setActiveSection(section.id)}
                        className={cn(
                          'w-full text-left px-3 py-2.5 rounded-md text-sm flex items-center gap-2.5 transition-colors',
                          activeSection === section.id
                            ? 'bg-accent text-accent-foreground font-medium'
                            : 'text-muted-foreground hover:text-foreground hover:bg-accent/50'
                        )}
                      >
                        <section.icon className="w-4 h-4 flex-shrink-0" />
                        {section.label}
                      </button>
                    ))}
                  </nav>
                </div>

                <div className="flex-1 min-w-0">
                  {activeSection === 'project-details' && (
                    <CollapsibleSection className="border-border" title={t('projectDetails')} description={t('projectDetailsDescription')} open={true} onOpenChange={() => {}} collapsible={false} contentClassName="space-y-4 border-t pt-4">
                      {projectDetailsContent}
                    </CollapsibleSection>
                  )}
                  {activeSection === 'client-info' && (
                    <CollapsibleSection className="border-border" title={t('clientInfoNotifications')} description={t('clientInfoNotificationsDescription')} open={true} onOpenChange={() => {}} collapsible={false} contentClassName="space-y-6 border-t pt-4">
                      {clientInfoContent}
                    </CollapsibleSection>
                  )}
                  {activeSection === 'client-share' && (
                    <CollapsibleSection className="border-border" title={t('clientSharePage')} description={t('clientSharePageDescription')} open={true} onOpenChange={() => {}} collapsible={false} contentClassName="space-y-6 border-t pt-4">
                      {clientShareContent}
                    </CollapsibleSection>
                  )}
                  {activeSection === 'video-processing' && (
                    <CollapsibleSection className="border-border" title={t('videoProcessing')} description={t('videoProcessingDescription')} open={true} onOpenChange={() => {}} collapsible={false} contentClassName="space-y-6 border-t pt-4">
                      {videoProcessingContent}
                    </CollapsibleSection>
                  )}
                  {activeSection === 'security' && (
                    <CollapsibleSection className="border-border" title={t('security')} description={t('securityDescription')} open={true} onOpenChange={() => {}} collapsible={false} contentClassName="space-y-4 border-t pt-4">
                      {securityContent}
                    </CollapsibleSection>
                  )}
                </div>
              </div>
            </>
          )
        })()}

        {/* Error notification at bottom */}
        {error && (
          <div className="mt-4 sm:mt-6 p-3 sm:p-4 bg-destructive-visible border-2 border-destructive-visible rounded-lg">
            <p className="text-xs sm:text-sm text-destructive font-medium">{error}</p>
          </div>
        )}

        {/* Success notification at bottom */}
        {success && (
          <div className="mt-4 sm:mt-6 p-3 sm:p-4 bg-success-visible border-2 border-success-visible rounded-lg">
            <p className="text-xs sm:text-sm text-success font-medium">{t('settingsSaved')}</p>
          </div>
        )}

        {/* Save button at bottom */}
        <div className="mt-6 sm:mt-8 pb-20 lg:pb-24 flex justify-end">
          <Button onClick={handleSave} variant="default" disabled={saving} size="lg" className="w-full sm:w-auto">
            <Save className="w-4 h-4 mr-2" />
            {saving ? tc('saving') : tc('saveChanges')}
          </Button>
        </div>

        <ReprocessModal
          show={showReprocessModal}
          onCancel={() => {
            setShowReprocessModal(false)
            setPendingUpdates(null)
            setSaving(false)
          }}
          onSaveWithoutReprocess={() => saveSettings(pendingUpdates, false)}
          onSaveAndReprocess={() => saveSettings(pendingUpdates, true)}
          saving={saving}
          reprocessing={reprocessing}
        />
      </div>
    </div>
  )
}
