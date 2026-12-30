import { NextRequest, NextResponse } from 'next/server'
import { requireApiAdmin } from '@/lib/auth'
import { initStorage, uploadFile, deleteFile } from '@/lib/storage'
import { rateLimit } from '@/lib/rate-limit'
import { prisma } from '@/lib/db'
import { getConfiguredLocale, loadLocaleMessages } from '@/i18n/locale'
import { logError } from '@/lib/logging'
import { sanitizeSvg } from '@/lib/security/html-sanitization'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const MAX_SIZE_BYTES = 300 * 1024
const STORAGE_PATH = 'branding/logo.svg'
const PNG_CACHE_PATH = 'branding/logo.png'

/**
 * Remove the cached PNG render of the custom logo
 * Called whenever the logo changes so the next request renders it again
 */
async function clearLogoPngCache(): Promise<void> {
  try {
    await deleteFile(PNG_CACHE_PATH)
  } catch {
    // Ignore if doesn't exist
  }
}

export async function POST(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const settingsMessages = messages?.settings || {}

  const auth = await requireApiAdmin(request)
  if (auth instanceof Response) return auth

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 10,
    message: settingsMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'settings-logo-upload', auth.id)
  if (rateLimitResult) return rateLimitResult

  const contentType = request.headers.get('content-type') || ''
  if (!contentType.includes('image/svg+xml')) {
    return NextResponse.json({ error: settingsMessages.onlySvg || 'Only SVG files are allowed' }, { status: 400 })
  }

  // A declared length over the limit is refused before the body is read
  if (Number(request.headers.get('content-length')) > MAX_SIZE_BYTES) {
    return NextResponse.json({ error: settingsMessages.svgTooLarge || 'SVG too large (max 300KB)' }, { status: 400 })
  }

  const buffer = Buffer.from(await request.arrayBuffer())
  if (buffer.byteLength > MAX_SIZE_BYTES) {
    return NextResponse.json({ error: settingsMessages.svgTooLarge || 'SVG too large (max 300KB)' }, { status: 400 })
  }

  // Magic check: require "<svg" near the start and the XML signature
  const leading = buffer.slice(0, 256).toString('utf-8').trimStart()
  if (!leading.toLowerCase().startsWith('<svg') && !leading.toLowerCase().startsWith('<?xml')) {
    return NextResponse.json({ error: settingsMessages.invalidSvg || 'Invalid SVG file' }, { status: 400 })
  }

  const svgText = buffer.toString('utf-8')
  const sanitized = sanitizeSvg(svgText)
  if (!sanitized) {
    return NextResponse.json({ error: settingsMessages.unsafeSvg || 'Invalid or unsafe SVG content' }, { status: 400 })
  }

  try {
    await initStorage()
    const sanitizedBuffer = Buffer.from(sanitized, 'utf-8')
    await uploadFile(STORAGE_PATH, sanitizedBuffer, sanitizedBuffer.byteLength, 'image/svg+xml')

    // Clear the cached PNG so the new logo is used everywhere
    await clearLogoPngCache()

    try {
      await prisma.settings.upsert({
        where: { id: 'default' },
        update: { brandingLogoPath: '/api/branding/logo' },
        create: {
          id: 'default',
          brandingLogoPath: '/api/branding/logo',
        },
      })
    } catch (dbError) {
      // DB upsert failed — remove orphaned file from disk
      await deleteFile(STORAGE_PATH).catch((cleanupError) => {
        logError('[SETTINGS:LOGO] Failed to rollback orphaned logo file', cleanupError)
      })
      throw dbError
    }

    return NextResponse.json({ path: '/api/branding/logo' })
  } catch (error) {
    logError('[SETTINGS:LOGO] Upload failed', error)
    return NextResponse.json({ error: settingsMessages.failedToUploadLogo || 'Failed to upload logo' }, { status: 500 })
  }
}

export async function DELETE(request: NextRequest) {
  const locale = await getConfiguredLocale().catch(() => 'en')
  const messages = await loadLocaleMessages(locale).catch(() => null)
  const settingsMessages = messages?.settings || {}

  const auth = await requireApiAdmin(request)
  if (auth instanceof Response) return auth

  const rateLimitResult = await rateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 10,
    message: settingsMessages.tooManyRequestsSlowDown || 'Too many requests. Please slow down.'
  }, 'settings-logo-delete', auth.id)
  if (rateLimitResult) return rateLimitResult

  try {
    await initStorage()
    await deleteFile(STORAGE_PATH)
    
    // Clear the cached PNG so the default logo is used
    await clearLogoPngCache()
    
    await prisma.settings.update({
      where: { id: 'default' },
      data: { brandingLogoPath: null },
    })
    return new NextResponse(null, { status: 204 })
  } catch (error) {
    logError('[SETTINGS:LOGO] Delete failed', error)
    return NextResponse.json({ error: settingsMessages.failedToRemoveLogo || 'Failed to delete logo' }, { status: 500 })
  }
}
