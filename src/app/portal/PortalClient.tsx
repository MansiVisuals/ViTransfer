'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useSearchParams } from 'next/navigation'
import { LogOut } from 'lucide-react'
import BrandLogo from '@/components/BrandLogo'
import ThemeToggle from '@/components/ThemeToggle'
import LanguageToggle from '@/components/LanguageToggle'
import PortalLogin from './PortalLogin'
import PortalCheckEmail from './PortalCheckEmail'
import PortalDashboard from './PortalDashboard'
import PortalSessionMonitor from './PortalSessionMonitor'
import {
  loadPortalSession,
  savePortalSession,
  getPortalSessionTiming,
} from './portalSession'

type View = 'loading' | 'login' | 'check-email' | 'dashboard'

export default function PortalClient() {
  const t = useTranslations('portal')
  const searchParams = useSearchParams()
  const [view, setView] = useState<View>('loading')
  const [token, setToken] = useState<string | null>(null)
  const [submittedEmail, setSubmittedEmail] = useState('')
  const [expiredNotice, setExpiredNotice] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const noticeShownRef = useRef(false)

  // Initial load: hydrate token from localStorage; honor ?expired=1
  useEffect(() => {
    if (searchParams?.get('expired') === '1' && !noticeShownRef.current) {
      noticeShownRef.current = true
      setExpiredNotice(true)
    }
    const stored = loadPortalSession()
    if (stored) {
      setToken(stored)
      setView('dashboard')
    } else {
      setView('login')
    }
  }, [searchParams])

  const handleUnauthorized = useCallback(() => {
    savePortalSession(null)
    setToken(null)
    setView('login')
  }, [])

  const handleLogout = useCallback(async () => {
    if (loggingOut) return
    setLoggingOut(true)
    const current = token
    try {
      // One retry when the server could not record the logout (503) or was unreachable.
      for (let attempt = 0; current && attempt < 2; attempt++) {
        try {
          const response = await fetch('/api/portal/logout', {
            method: 'POST',
            headers: { Authorization: `Bearer ${current}` },
          })
          if (response.status !== 503) break
        } catch {
          // retried
        }
      }
    } finally {
      savePortalSession(null)
      setToken(null)
      setView('login')
      setLoggingOut(false)
    }
  }, [token, loggingOut])

  const handleSessionTimeout = useCallback(() => {
    savePortalSession(null)
    setToken(null)
    setExpiredNotice(true)
    setView('login')
  }, [])

  const handleSubmitted = useCallback((email: string) => {
    setSubmittedEmail(email)
    setView('check-email')
  }, [])

  // The inactivity window is the session length in the token (= server-side client
  // session TTL). The token is not renewed, so its expiry ends the session regardless of activity.
  const sessionTiming = useMemo(() => (token ? getPortalSessionTiming(token) : null), [token])

  return (
    <div className="flex-1 min-h-0 bg-background">
      <div className="fixed top-3 right-3 z-20 flex items-center gap-2">
        <LanguageToggle />
        <ThemeToggle />
        {view === 'dashboard' && token && (
          <button
            onClick={handleLogout}
            disabled={loggingOut}
            className="p-2 rounded-lg border border-border bg-background hover:bg-accent transition-colors shadow-sm flex items-center gap-1.5 disabled:opacity-50"
            aria-label={t('logout')}
            title={t('logout')}
          >
            <LogOut className="h-5 w-5 text-foreground" />
            <span className="text-xs font-medium text-foreground">{t('logout')}</span>
          </button>
        )}
      </div>

      <div className="min-h-dvh flex flex-col items-center justify-center p-4 gap-6">
        <BrandLogo height={56} className="mx-auto" />

        {expiredNotice && view === 'login' && (
          <div className="w-full max-w-md rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-700 dark:text-amber-300">
            {t('sessionExpired')}
          </div>
        )}

        {view === 'loading' && (
          <p className="text-muted-foreground text-sm">{t('loading')}</p>
        )}

        {view === 'login' && (
          <div className="w-full max-w-md">
            <PortalLogin onSubmitted={handleSubmitted} />
          </div>
        )}

        {view === 'check-email' && (
          <div className="w-full max-w-md">
            <PortalCheckEmail
              email={submittedEmail}
              onBack={() => setView('login')}
            />
          </div>
        )}

        {view === 'dashboard' && token && (
          <PortalDashboard token={token} onUnauthorized={handleUnauthorized} />
        )}
      </div>

      {view === 'dashboard' && token && (
        <PortalSessionMonitor
          inactivityTimeoutMs={sessionTiming?.lifetimeMs ?? undefined}
          expiresAtMs={sessionTiming?.expiresAtMs}
          onTimeout={handleSessionTimeout}
        />
      )}
    </div>
  )
}
