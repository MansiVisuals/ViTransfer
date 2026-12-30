import { prisma } from '@/lib/db'

export { SUPPORTED_LOCALES, LOCALE_NAMES } from './locales'

const LOCALE_CACHE_TTL_MS = 15 * 1000

// On globalThis so every bundle of this process shares one entry and a language
// change in settings is visible to all of them at once.
const localeCache = globalThis as unknown as {
  configuredLocale?: { value: string; expiresAt: number }
}

export function invalidateConfiguredLocaleCache(): void {
  localeCache.configuredLocale = undefined
}

/**
 * Get the configured language from the database, cached for a few seconds.
 * Falls back to 'en' if not set or on error.
 */
export async function getConfiguredLocale(): Promise<string> {
  const cached = localeCache.configuredLocale
  if (cached && cached.expiresAt > Date.now()) return cached.value

  try {
    const settings = await prisma.settings.findUnique({
      where: { id: 'default' },
      select: { language: true },
    })
    const value = settings?.language || 'en'
    localeCache.configuredLocale = { value, expiresAt: Date.now() + LOCALE_CACHE_TTL_MS }
    return value
  } catch {
    return 'en'
  }
}

/**
 * Load locale messages for server-side use (e.g., email templates).
 * Returns the full messages object for the given locale.
 */
export async function loadLocaleMessages(locale: string): Promise<Record<string, any>> {
  try {
    return (await import(`../locales/${locale}.json`)).default
  } catch {
    return (await import('../locales/en.json')).default
  }
}

