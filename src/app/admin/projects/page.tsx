'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter, usePathname } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogClose } from '@/components/ui/dialog'
import { FolderKanban, Plus, Eye, EyeOff, RefreshCw, Copy, Check, Mail, AlertCircle } from 'lucide-react'
import ProjectsList from '@/components/ProjectsList'
import ProjectsToolbar from '@/components/projects/ProjectsToolbar'
import ProjectsFilterChips from '@/components/projects/ProjectsFilterChips'
import ProjectsSavedViews, { type SavedView } from '@/components/projects/ProjectsSavedViews'
import { apiFetch, apiPost } from '@/lib/api-client'
import { copyToClipboard } from '@/lib/clipboard'
import { logError } from '@/lib/logging'
import { useTranslations } from 'next-intl'
import { SharePasswordRequirements } from '@/components/SharePasswordRequirements'
import { ClientSelector } from '@/components/ClientSelector'
import { generateSecurePassword } from '@/lib/password-utils'
import type { ViewMode } from '@/components/ViewModeToggle'
import {
  applyProjectsQuery,
  clientLabelFor,
  clientKeyFor,
  deserializeFilterState,
  emptyFilterState,
  filterStateFromParams,
  filterStateToParams,
  getDistinctClients,
  getDistinctYears,
  isFilterActive,
  serializeFilterState,
  type ProjectListItem,
  type ProjectsFilterState,
  type SerializedFilterState,
} from '@/lib/projects-filter'

const FILTERS_STORAGE_KEY = 'admin_projects_filters'
const VIEW_MODE_STORAGE_KEY = 'admin_projects_view'

function loadInitialFilters(searchParams: URLSearchParams): ProjectsFilterState {
  // URL params take precedence so shareable URLs work
  const fromUrl = filterStateFromParams(searchParams)
  if (isFilterActive(fromUrl) || searchParams.has('sort')) return fromUrl

  if (typeof window !== 'undefined') {
    const stored = localStorage.getItem(FILTERS_STORAGE_KEY)
    if (stored) {
      try {
        return deserializeFilterState(JSON.parse(stored) as SerializedFilterState)
      } catch {
        // fall through
      }
    }
  }
  return emptyFilterState()
}

function loadInitialViewMode(): ViewMode {
  if (typeof window === 'undefined') return 'grid'
  const stored = localStorage.getItem(VIEW_MODE_STORAGE_KEY)
  if (stored === 'grid' || stored === 'table') return stored
  if (stored === 'list') return 'table'
  return 'grid'
}

export default function AdminPage() {
  const t = useTranslations('projects')
  const tc = useTranslations('common')
  const router = useRouter()
  const pathname = usePathname()

  const [projects, setProjects] = useState<ProjectListItem[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [filters, setFilters] = useState<ProjectsFilterState>(() =>
    loadInitialFilters(new URLSearchParams(typeof window !== 'undefined' ? window.location.search : ''))
  )
  const [savedViews, setSavedViews] = useState<SavedView[]>([])
  const [viewMode, setViewMode] = useState<ViewMode>(loadInitialViewMode)

  // New Project Modal state
  const [showNewProjectModal, setShowNewProjectModal] = useState(false)
  const [creating, setCreating] = useState(false)
  const [isShareOnly, setIsShareOnly] = useState(false)
  const [passwordProtected, setPasswordProtected] = useState(true)
  const [sharePassword, setSharePassword] = useState('')
  const [showPassword, setShowPassword] = useState(true)
  const [copied, setCopied] = useState(false)
  const [authMode, setAuthMode] = useState<'PASSWORD' | 'OTP' | 'BOTH'>('PASSWORD')
  // null until the settings request made for the create dialog has answered
  const [smtpConfigured, setSmtpConfigured] = useState<boolean | null>(null)
  const smtpCheckStarted = useRef(false)
  const [projectTitle, setProjectTitle] = useState('')
  const [projectDescription, setProjectDescription] = useState('')
  const [companyName, setCompanyName] = useState('')
  const [clientCompanyId, setClientCompanyId] = useState<string | null>(null)
  const [recipientName, setRecipientName] = useState('')
  const [recipientEmail, setRecipientEmail] = useState('')
  const [formError, setFormError] = useState('')

  // Load saved views from API
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const res = await apiFetch('/api/admin/saved-views')
        if (!res.ok || cancelled) return
        const data = await res.json()
        setSavedViews(data.views || [])
      } catch {
        // non-fatal: dashboard works without saved views
      }
    })()
    return () => { cancelled = true }
  }, [])

  // Persist filters to localStorage and sync to URL
  useEffect(() => {
    localStorage.setItem(FILTERS_STORAGE_KEY, JSON.stringify(serializeFilterState(filters)))
    if (!pathname) return
    const qs = filterStateToParams(filters).toString()
    const url = qs ? `${pathname}?${qs}` : pathname
    // The list is filtered in the browser, so the URL changes without a router navigation
    if (url !== `${window.location.pathname}${window.location.search}`) {
      window.history.replaceState(null, '', url)
    }
  }, [filters, pathname])

  useEffect(() => {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY, viewMode)
  }, [viewMode])

  async function checkSmtpConfiguration() {
    if (smtpCheckStarted.current) return
    smtpCheckStarted.current = true
    try {
      const res = await apiFetch('/api/settings')
      if (res.ok) {
        const data = await res.json()
        setSmtpConfigured(data.smtpConfigured !== false)
      } else {
        smtpCheckStarted.current = false
      }
    } catch (err) {
      smtpCheckStarted.current = false
      logError('Failed to check SMTP configuration:', err)
    }
  }

  const loadProjects = async () => {
    try {
      const projectsRes = await apiFetch('/api/projects')

      if (projectsRes.ok) {
        const data = await projectsRes.json()
        setProjects(data.projects || data || [])
      } else {
        setProjects([])
      }
    } catch (error) {
      setProjects([])
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadProjects()
  }, [])

  // Derive options + filtered list
  const { clientOptions, yearOptions, filteredProjects, clientLabels } = useMemo(() => {
    const list = projects || []
    const clientOpts = getDistinctClients(list)
    const labels: Record<string, string> = {}
    for (const p of list) {
      const k = clientKeyFor(p)
      const l = clientLabelFor(p)
      if (l) labels[k] = l
    }
    return {
      clientOptions: clientOpts,
      yearOptions: getDistinctYears(list),
      filteredProjects: applyProjectsQuery(list, filters),
      clientLabels: labels,
    }
  }, [projects, filters])

  // Saved view handlers — persist to DB
  const handleSaveView = async (name: string) => {
    try {
      const view = await apiPost('/api/admin/saved-views', {
        name,
        state: serializeFilterState(filters),
      })
      setSavedViews(prev => [...prev, view.view])
    } catch (err) {
      logError('Failed to save view:', err)
      const detail = err instanceof Error ? err.message : ''
      alert(detail ? `${t('failedToSaveView')}: ${detail}` : t('failedToSaveView'))
    }
  }

  const handleSelectView = (view: SavedView | null) => {
    if (!view) {
      setFilters(emptyFilterState())
      return
    }
    setFilters(deserializeFilterState(view.state))
  }

  const handleDeleteView = async (id: string) => {
    // Optimistic remove; on failure, refetch to restore truth
    setSavedViews(prev => prev.filter(v => v.id !== id))
    try {
      const res = await apiFetch(`/api/admin/saved-views/${id}`, { method: 'DELETE' })
      if (!res.ok) throw new Error('delete failed')
    } catch (err) {
      logError('Failed to delete view:', err)
      try {
        const res = await apiFetch('/api/admin/saved-views')
        if (res.ok) {
          const data = await res.json()
          setSavedViews(data.views || [])
        }
      } catch {
        // give up; user can refresh
      }
    }
  }

  const handleClearAll = () => setFilters(emptyFilterState())

  // Password helpers
  function handleGeneratePassword() {
    setSharePassword(generateSecurePassword())
    setCopied(false)
  }

  async function handleCopyPassword() {
    if (!(await copyToClipboard(sharePassword))) return
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  function openNewProjectModal() {
    setProjectTitle('')
    setProjectDescription('')
    setCompanyName('')
    setClientCompanyId(null)
    setRecipientName('')
    setRecipientEmail('')
    setIsShareOnly(false)
    setPasswordProtected(true)
    setSharePassword(generateSecurePassword())
    setShowPassword(true)
    setCopied(false)
    setAuthMode('PASSWORD')
    setFormError('')
    setShowNewProjectModal(true)
    checkSmtpConfiguration()
  }

  const canUseOTP = smtpConfigured === true && !!recipientEmail
  // OTP needs a recipient email and SMTP; without them the project is created with a password
  const effectiveAuthMode = canUseOTP ? authMode : 'PASSWORD'
  const showOTPRecommendation = canUseOTP && effectiveAuthMode === 'PASSWORD'
  const needsPassword = effectiveAuthMode === 'PASSWORD' || effectiveAuthMode === 'BOTH'

  async function handleCreateProject() {
    if (!projectTitle.trim()) {
      setFormError(t('titleRequired2'))
      return
    }

    if (passwordProtected && needsPassword && !sharePassword.trim()) {
      setFormError(t('passwordRequired'))
      return
    }

    setCreating(true)
    setFormError('')

    try {
      const data: Record<string, unknown> = {
        title: projectTitle,
        authMode: passwordProtected ? effectiveAuthMode : 'NONE',
        isShareOnly: isShareOnly,
      }

      if (projectDescription) data.description = projectDescription
      if (companyName) data.companyName = companyName
      if (clientCompanyId) data.clientCompanyId = clientCompanyId
      if (recipientName) data.recipientName = recipientName
      if (recipientEmail) data.recipientEmail = recipientEmail

      if (needsPassword && passwordProtected && sharePassword) {
        data.sharePassword = sharePassword
      }

      const project = await apiPost('/api/projects', data)
      setShowNewProjectModal(false)
      router.push(`/admin/projects/${project.id}`)
    } catch (error) {
      if (error instanceof Error) {
        setFormError(error.message || t('failedToCreateProject'))
      } else {
        setFormError(t('failedToCreateProject'))
      }
    } finally {
      setCreating(false)
    }
  }


  function renderNewProjectModal() {
    return (
      <Dialog open={showNewProjectModal} onOpenChange={setShowNewProjectModal}>
        <DialogContent className="sm:max-w-lg max-h-[calc(100dvh-3rem)] sm:max-h-[85vh] flex flex-col">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FolderKanban className="w-5 h-5 text-primary" />
              {t('createNew')}
            </DialogTitle>
            <DialogDescription>
              {t('createDescription')}
            </DialogDescription>
          </DialogHeader>
          <div className="flex-1 overflow-y-auto space-y-4 py-4 -mx-4 px-4 sm:-mx-6 sm:px-6">
            {formError && (
              <div className="p-3 bg-destructive/10 border border-destructive/20 rounded-md flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-destructive flex-shrink-0" />
                <span className="text-sm text-destructive">{formError}</span>
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor="projectTitle">{t('titleRequired')}</Label>
              <Input
                id="projectTitle"
                placeholder={t('titlePlaceholder')}
                value={projectTitle}
                onChange={(e) => setProjectTitle(e.target.value)}
                autoComplete="off"
                data-form-type="other"
                data-lpignore="true"
                data-1p-ignore
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="projectDescription">{t('descriptionOptional')}</Label>
              <Textarea
                id="projectDescription"
                placeholder={t('descriptionPlaceholder')}
                value={projectDescription}
                onChange={(e) => setProjectDescription(e.target.value)}
                rows={2}
              />
            </div>

            <ClientSelector
              companyName={companyName}
              onCompanyChange={(name, id) => {
                setCompanyName(name)
                setClientCompanyId(id)
              }}
              recipientName={recipientName}
              onRecipientNameChange={setRecipientName}
              recipientEmail={recipientEmail}
              onRecipientEmailChange={setRecipientEmail}
              disabled={creating}
            />

            <div className="space-y-4 border rounded-lg p-4 bg-primary-visible border-2 border-primary-visible">
              <div className="flex items-start justify-between">
                <div className="space-y-1">
                  <Label htmlFor="passwordProtected" className="text-sm font-semibold">
                    {t('requireAuth')}
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    {t('requireAuthDescription')}
                  </p>
                </div>
                <input
                  id="passwordProtected"
                  type="checkbox"
                  checked={passwordProtected}
                  onChange={(e) => setPasswordProtected(e.target.checked)}
                  className="h-5 w-5 rounded border-border text-primary focus:ring-primary mt-1"
                />
              </div>

              {passwordProtected && (
                <div className="space-y-3 pt-2 border-t">
                  <div className="space-y-2">
                    <Label>{t('authMethod')}</Label>
                    <Select value={effectiveAuthMode} onValueChange={(v) => setAuthMode(v as 'PASSWORD' | 'OTP' | 'BOTH')}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="PASSWORD">{t('passwordOnly')}</SelectItem>
                        <SelectItem value="OTP" disabled={!canUseOTP}>
                          {t('otpOnly')} {!canUseOTP ? t('requiresSMTP') : ''}
                        </SelectItem>
                        <SelectItem value="BOTH" disabled={!canUseOTP}>
                          {t('bothAuth')} {!canUseOTP ? t('requiresSMTP') : ''}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">
                      {effectiveAuthMode === 'PASSWORD' && t('passwordDescription')}
                      {effectiveAuthMode === 'OTP' && t('otpDescription')}
                      {effectiveAuthMode === 'BOTH' && t('bothDescription')}
                    </p>

                    {showOTPRecommendation && (
                      <div className="flex items-start gap-2 p-2 bg-muted border border-border rounded-md">
                        <Mail className="w-4 h-4 text-primary mt-0.5 flex-shrink-0" />
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-medium">{t('considerOtp')}</p>
                          <p className="text-xs text-muted-foreground mt-0.5">
                            {t('considerOtpDescription')}
                          </p>
                          <div className="flex flex-wrap gap-2 mt-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-6 text-xs px-2"
                              onClick={() => setAuthMode('OTP')}
                            >
                              {t('otpOnlyShort')}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-6 text-xs px-2"
                              onClick={() => setAuthMode('BOTH')}
                            >
                              {t('bothShort')}
                            </Button>
                          </div>
                        </div>
                      </div>
                    )}

                    {smtpConfigured === false && (
                      <div className="flex items-start gap-2 p-2 bg-warning-visible border border-warning-visible rounded-md">
                        <AlertCircle className="w-4 h-4 text-warning mt-0.5 flex-shrink-0" />
                        <p className="text-xs text-warning">
                          {t('configureSMTP')}
                        </p>
                      </div>
                    )}
                  </div>

                  {needsPassword && (
                    <div className="space-y-2">
                      <Label htmlFor="sharePassword">{t('sharePassword')}</Label>
                      <div className="flex gap-2">
                        <div className="relative flex-1 min-w-0">
                          <Input
                            id="sharePassword"
                            value={sharePassword}
                            onChange={(e) => setSharePassword(e.target.value)}
                            type={showPassword ? 'text' : 'password'}
                            className="pr-10 font-mono text-sm"
                          />
                          <button
                            type="button"
                            onClick={() => setShowPassword(!showPassword)}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                          >
                            {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                          </button>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon"
                          onClick={handleGeneratePassword}
                          title={t('generatePassword')}
                          className="flex-shrink-0"
                        >
                          <RefreshCw className="w-4 h-4" />
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon"
                          onClick={handleCopyPassword}
                          title={t('copyPassword')}
                          className="flex-shrink-0"
                        >
                          {copied ? <Check className="w-4 h-4 text-success" /> : <Copy className="w-4 h-4" />}
                        </Button>
                      </div>
                      {sharePassword && (
                        <SharePasswordRequirements password={sharePassword} />
                      )}
                      <p className="text-xs text-muted-foreground">
                        {t('savePasswordWarning')}
                      </p>
                    </div>
                  )}
                </div>
              )}

              {!passwordProtected && (
                <div className="flex items-start gap-2 p-2 bg-warning-visible border-2 border-warning-visible rounded-md">
                  <span className="text-warning text-sm font-bold">!</span>
                  <p className="text-xs text-warning font-medium">
                    {t('noAuthWarning')}
                  </p>
                </div>
              )}
            </div>

            <div className="space-y-2 border-t pt-4">
              <div className="flex items-center space-x-2">
                <input
                  id="isShareOnly"
                  type="checkbox"
                  checked={isShareOnly}
                  onChange={(e) => setIsShareOnly(e.target.checked)}
                  className="h-4 w-4 rounded border-border text-primary focus:ring-primary"
                />
                <Label htmlFor="isShareOnly" className="font-normal cursor-pointer">
                  {t('shareOnly')}
                </Label>
              </div>
              <p className="text-xs text-muted-foreground ml-6">
                {t('shareOnlyDescription')}
              </p>
            </div>

            <p className="text-xs text-muted-foreground border-t pt-3">
              {t('additionalOptions')}
            </p>
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline" disabled={creating}>{tc('cancel')}</Button>
            </DialogClose>
            <Button onClick={handleCreateProject} disabled={creating}>
              <Plus className="w-4 h-4 mr-2" />
              {creating ? tc('creating') : t('createProject')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  }

  if (loading) {
    return (
      <div className="flex-1 min-h-0 bg-background flex items-center justify-center">
        <p className="text-muted-foreground">{t('loadingProjects')}</p>
      </div>
    )
  }

  const totalProjects = projects?.length ?? 0

  if (totalProjects === 0) {
    return (
      <div className="flex-1 min-h-0 bg-background">
        <div className="max-w-screen-2xl mx-auto px-3 sm:px-4 lg:px-6 py-3 sm:py-6">
          <div className="flex justify-between items-center gap-4 mb-4 sm:mb-6">
            <div>
              <h1 className="text-2xl sm:text-3xl font-bold flex items-center gap-2">
                <FolderKanban className="w-7 h-7 sm:w-8 sm:h-8" />
                {t('dashboard')}
              </h1>
              <p className="text-muted-foreground mt-1 text-sm sm:text-base">{t('dashboardDescription')}</p>
            </div>
            <Button variant="default" size="default" onClick={openNewProjectModal}>
              <Plus className="w-4 h-4 sm:mr-2" />
              <span className="hidden sm:inline">{t('newProject')}</span>
            </Button>
          </div>
          <Card>
            <div className="py-12 text-center">
              <p className="text-muted-foreground mb-4">{t('noProjectsYet')}</p>
              <Button variant="default" size="default" onClick={openNewProjectModal}>
                <Plus className="w-4 h-4 mr-2" />
                {t('createFirst')}
              </Button>
            </div>
          </Card>
        </div>
        {renderNewProjectModal()}
      </div>
    )
  }

  return (
    <div className="flex-1 min-h-0 bg-background">
      <div className="max-w-screen-2xl mx-auto px-3 sm:px-4 lg:px-6 py-3 sm:py-6">
        <div className="flex justify-between items-center gap-4 mb-4 sm:mb-6">
          <div>
            <h1 className="text-2xl sm:text-3xl font-bold flex items-center gap-2">
              <FolderKanban className="w-7 h-7 sm:w-8 sm:h-8" />
              {t('dashboard')}
            </h1>
            <p className="text-muted-foreground mt-1 text-sm sm:text-base">{t('dashboardDescription')}</p>
          </div>
          <Button variant="default" size="default" onClick={openNewProjectModal}>
            <Plus className="w-4 h-4 sm:mr-2" />
            <span className="hidden sm:inline">{t('newProject')}</span>
          </Button>
        </div>

        <ProjectsSavedViews
          views={savedViews}
          filters={filters}
          onSelect={handleSelectView}
          onSave={handleSaveView}
          onDelete={handleDeleteView}
        />

        <ProjectsToolbar
          filters={filters}
          onChange={setFilters}
          clientOptions={clientOptions}
          yearOptions={yearOptions}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
        />

        <ProjectsFilterChips
          filters={filters}
          onChange={setFilters}
          clientLabels={clientLabels}
          onClearAll={handleClearAll}
        />

        <ProjectsList
          projects={filteredProjects}
          viewMode={viewMode}
        />
      </div>
      {renderNewProjectModal()}
    </div>
  )
}
