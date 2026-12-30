// Browser-only helpers shared by the components that apply the light/dark theme.

export type Theme = 'light' | 'dark'

/** The visitor's own choice from the theme toggle, if any. */
export function getUserTheme(): Theme | null {
  try {
    const saved = localStorage.getItem('theme')
    return saved === 'light' || saved === 'dark' ? saved : null
  } catch {
    return null
  }
}

/** Visitor's choice first, then the admin default, then the system preference. */
export function resolveTheme(defaultTheme: string): Theme {
  const userTheme = getUserTheme()
  if (userTheme) return userTheme
  if (defaultTheme === 'light' || defaultTheme === 'dark') return defaultTheme
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle('dark', theme === 'dark')
}
