'use client'

import { createContext, useContext, useEffect, useMemo } from 'react'
import { ACCENT_COLORS, isAccentColorKey } from '@/lib/accent-colors'
import { applyTheme, getUserTheme, resolveTheme } from '@/lib/theme'

interface Appearance {
  defaultTheme: string
  hasCustomLogo: boolean
}

const AppearanceContext = createContext<Appearance>({ defaultTheme: 'auto', hasCustomLogo: false })

/** Admin appearance settings, as rendered by the root layout for this request. */
export function useAppearance(): Appearance {
  return useContext(AppearanceContext)
}

interface AccentColorProviderProps extends Appearance {
  accentColor: string
  children: React.ReactNode
}

/**
 * Applies the admin accent color and default theme, and shares the appearance
 * settings with client components. The values come from the root layout, so
 * router.refresh() is enough to apply a change.
 */
export function AccentColorProvider({ accentColor, defaultTheme, hasCustomLogo, children }: AccentColorProviderProps) {
  useEffect(() => {
    if (!isAccentColorKey(accentColor)) return

    const root = document.documentElement
    const color = ACCENT_COLORS[accentColor]

    const applyColorVariables = () => {
      const isDark = root.classList.contains('dark')
      const hslValue = isDark ? color.dark : color.light
      const [h, s] = hslValue.split(' ')

      root.style.setProperty('--primary', hslValue)
      root.style.setProperty('--ring', hslValue)
      root.style.setProperty('--accent-foreground', hslValue)
      // Lighter (or darker) version of the accent for badges and highlights
      root.style.setProperty('--primary-visible', `${h} ${s} ${isDark ? '20%' : '95%'}`)
    }

    applyColorVariables()

    // The accent has a light and a dark shade, so it follows theme switches
    const observer = new MutationObserver(applyColorVariables)
    observer.observe(root, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [accentColor])

  useEffect(() => {
    if (!getUserTheme()) {
      applyTheme(resolveTheme(defaultTheme))
    }
  }, [defaultTheme])

  const appearance = useMemo(() => ({ defaultTheme, hasCustomLogo }), [defaultTheme, hasCustomLogo])

  return <AppearanceContext.Provider value={appearance}>{children}</AppearanceContext.Provider>
}
