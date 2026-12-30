'use client'

import { Globe } from 'lucide-react'
import { useEffect, useState, useCallback } from 'react'

interface LocaleOption {
  code: string
  name: string
}

export default function LanguageToggle() {
  const [locale, setLocale] = useState<string>('en')
  const [availableLocales, setAvailableLocales] = useState<LocaleOption[]>([])
  const [mounted, setMounted] = useState(false)

  const fetchLanguageSettings = useCallback(async (): Promise<{ defaultLanguage: string; locales: LocaleOption[] }> => {
    try {
      const response = await fetch('/api/settings/language')
      if (response.ok) {
        const data = await response.json()
        const locales: LocaleOption[] = data.availableLocales || []
        setAvailableLocales(locales)
        return { defaultLanguage: data.defaultLanguage || 'en', locales }
      }
    } catch {
      // Fallback
    }
    return { defaultLanguage: 'en', locales: [] }
  }, [])

  useEffect(() => {
    setMounted(true)

    async function init() {
      const { defaultLanguage, locales } = await fetchLanguageSettings()

      // The page renders in the visitor's saved choice, else the admin default; the label must match
      const saved = localStorage.getItem('shareLanguage')
      setLocale(saved && locales.some(l => l.code === saved) ? saved : defaultLanguage)
    }

    init()
  }, [fetchLanguageSettings])

  const cycleLanguage = () => {
    if (availableLocales.length <= 1) return

    const currentIndex = availableLocales.findIndex(l => l.code === locale)
    const nextIndex = (currentIndex + 1) % availableLocales.length
    const nextLocale = availableLocales[nextIndex].code

    setLocale(nextLocale)
    localStorage.setItem('shareLanguage', nextLocale)

    // Dispatch event for ShareLocaleProvider to pick up
    window.dispatchEvent(new CustomEvent('shareLocaleChange', { detail: nextLocale }))
  }

  // Don't render if only one locale available
  if (!mounted || availableLocales.length <= 1) {
    return null
  }

  const currentLocale = availableLocales.find(l => l.code === locale)
  const label = currentLocale?.code?.toUpperCase() || 'EN'

  return (
    <button
      onClick={cycleLanguage}
      className="p-2 rounded-lg border border-border bg-background hover:bg-accent hover:text-accent-foreground transition-colors shadow-sm flex items-center gap-1.5"
      aria-label={`Language: ${currentLocale?.name || 'English'}`}
      title={currentLocale?.name || 'English'}
    >
      <Globe className="h-5 w-5 text-foreground" />
      <span className="text-xs font-medium text-foreground">{label}</span>
    </button>
  )
}
