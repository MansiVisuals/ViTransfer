// No server imports: this module is also used by client components.
export const SUPPORTED_LOCALES = ['en', 'nl', 'de'] as const

export const LOCALE_NAMES: Record<string, string> = {
  en: 'English',
  nl: 'Nederlands',
  de: 'Deutsch',
}
