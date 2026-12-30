'use client'

import { Moon, Sun } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useAppearance } from './AccentColorProvider'
import { applyTheme, resolveTheme, type Theme } from '@/lib/theme'

type ThemeToggleProps = {
  variant?: 'button' | 'sidebar'
  collapsed?: boolean
}

export default function ThemeToggle({ variant = 'button', collapsed = false }: ThemeToggleProps) {
  const t = useTranslations('controls')
  const { defaultTheme } = useAppearance()
  const [theme, setTheme] = useState<Theme>('light')
  const [mounted, setMounted] = useState(false)

  useEffect(() => {
    setMounted(true)

    const syncTheme = () => {
      const resolved = resolveTheme(defaultTheme)
      setTheme(resolved)
      applyTheme(resolved)
    }

    syncTheme()

    // The OS theme only applies while neither the visitor nor the admin default picks one
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
    mediaQuery.addEventListener('change', syncTheme)
    return () => mediaQuery.removeEventListener('change', syncTheme)
  }, [defaultTheme])

  const toggleTheme = () => {
    const newTheme = theme === 'light' ? 'dark' : 'light'
    setTheme(newTheme)
    // Save user's manual preference
    localStorage.setItem('theme', newTheme)
    applyTheme(newTheme)
  }

  const label = theme === 'light' ? t('switchToDark') : t('switchToLight')

  if (variant === 'sidebar') {
    const sidebarClass = `flex items-center gap-3 rounded-lg py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground ${
      collapsed ? 'justify-center px-2' : 'w-full px-3'
    }`

    // Avoid hydration mismatch
    if (!mounted) {
      return (
        <button className={sidebarClass} aria-label={t('toggleTheme')}>
          <div className="h-5 w-5 shrink-0" />
        </button>
      )
    }

    return (
      <button
        onClick={toggleTheme}
        className={sidebarClass}
        aria-label={t('toggleTheme')}
        title={collapsed ? label : undefined}
      >
        {theme === 'light' ? (
          <Moon className="h-5 w-5 shrink-0" />
        ) : (
          <Sun className="h-5 w-5 shrink-0" />
        )}
        {!collapsed && <span className="truncate">{label}</span>}
      </button>
    )
  }

  const buttonClass = 'p-2 rounded-lg border border-border bg-background hover:bg-accent transition-colors shadow-sm'
  const iconClass = 'h-5 w-5 text-foreground'

  // Avoid hydration mismatch
  if (!mounted) {
    return (
      <button
        className={buttonClass}
        aria-label={t('toggleTheme')}
      >
        <div className="h-5 w-5" />
      </button>
    )
  }

  return (
    <button
      onClick={toggleTheme}
      className={buttonClass}
      aria-label={t('toggleTheme')}
      title={label}
    >
      {theme === 'light' ? (
        <Moon className={iconClass} />
      ) : (
        <Sun className={iconClass} />
      )}
    </button>
  )
}
