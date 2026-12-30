import { NextResponse } from 'next/server'
import { readFileBuffer, uploadFile } from '@/lib/storage'
import { prisma } from '@/lib/db'
import sharp from 'sharp'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
import { ACCENT_COLORS, DEFAULT_ACCENT_COLOR, isAccentColorKey, type AccentColorKey } from '@/lib/accent-colors'


export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const STORAGE_PATH = 'branding/logo.svg'
const CACHE_PATH = 'branding/logo.png'

// The default logo depends only on the accent colour, so one render per colour is kept in memory.
const defaultLogoPngs = new Map<AccentColorKey, Buffer>()

/**
 * Generate default logo SVG with accent color
 * Simplified version for email (no CSS variables, light mode only)
 */
function buildDefaultLogoSvg(accentHex: string, size: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#000000"/>
  <rect x="7" y="16" width="38" height="32" rx="9" fill="${accentHex}"/>
  <rect x="39" y="24" width="12" height="16" rx="5" fill="#000000"/>
  <path d="M57 24C55.5 22.2 52.5 22.2 51 24L46.5 30C44.5 31.8 44.5 32.2 46.5 34L51 40C52.5 41.8 55.5 41.8 57 40C54.5 34 54.5 30 57 24Z" fill="#ffffff"/>
</svg>`
}

/**
 * Serve logo as PNG for email clients
 * Uses custom uploaded logo if available, otherwise generates default logo with accent color
 */
export async function GET() {
  try {
    let customSvg: Buffer | null = null
    try {
      customSvg = await readFileBuffer(STORAGE_PATH)
    } catch {
      // No custom logo
    }

    if (customSvg) {
      try {
        const cachedPng = await readFileBuffer(CACHE_PATH)
        return new NextResponse(new Uint8Array(cachedPng), {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            'Cache-Control': 'public, max-age=3600, must-revalidate',
          },
        })
      } catch {
        // No cached PNG
      }

      const pngBuffer = await sharp(customSvg)
        .resize({ height: 88, withoutEnlargement: false })
        .png()
        .toBuffer()

      try {
        await uploadFile(CACHE_PATH, pngBuffer, pngBuffer.byteLength, 'image/png')
      } catch {
        // Ignore cache write errors
      }

      return new NextResponse(new Uint8Array(pngBuffer), {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=3600, must-revalidate',
        },
      })
    }

    const settings = await prisma.settings.findUnique({
      where: { id: 'default' },
      select: { accentColor: true },
    })
    const accentKey = isAccentColorKey(settings?.accentColor) ? settings.accentColor : DEFAULT_ACCENT_COLOR

    let pngBuffer = defaultLogoPngs.get(accentKey)
    if (!pngBuffer) {
      const svgString = buildDefaultLogoSvg(ACCENT_COLORS[accentKey].hex, 88)
      pngBuffer = await sharp(Buffer.from(svgString))
        .png()
        .toBuffer()
      defaultLogoPngs.set(accentKey, pngBuffer)
    }

    return new NextResponse(new Uint8Array(pngBuffer), {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=3600, must-revalidate',
      },
    })
  } catch (error) {
    logError('[BRANDING:LOGO-PNG] Error:', error)
    const locale = await getConfiguredLocale().catch(() => 'en')
    const messages = await loadLocaleMessages(locale).catch(() => null)
    return NextResponse.json({ error: messages?.settings?.failedToGenerateLogo || 'Failed to generate logo' }, { status: 500 })
  }
}
