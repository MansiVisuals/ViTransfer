import nodemailer from 'nodemailer'
import { prisma } from './db'
import { decrypt } from './encryption'
import { formatTimecodeDisplay, timecodeToSeekSeconds } from './timecode'
import {
  getEmailTemplate,
  replacePlaceholders,
  loadEmailMessages,
} from './email-template-system'
import { htmlToText } from 'html-to-text'
import { logError } from './logging'
import { ACCENT_COLORS, DEFAULT_ACCENT_COLOR, isAccentColorKey } from './accent-colors'

export type EmailHeaderStyle = 'NONE' | 'LOGO_ONLY' | 'NAME_ONLY' | 'LOGO_AND_NAME'

function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex)
  return result ? {
    r: parseInt(result[1], 16),
    g: parseInt(result[2], 16),
    b: parseInt(result[3], 16)
  } : null
}

function getAccentSoftColors(accentHex: string): { bg: string; border: string } {
  const rgb = hexToRgb(accentHex)
  if (!rgb) return { bg: '#eff6ff', border: '#bfdbfe' }

  // Create a light tint for background (95% white blend)
  const bg = `rgb(${Math.round(rgb.r + (255 - rgb.r) * 0.9)}, ${Math.round(rgb.g + (255 - rgb.g) * 0.9)}, ${Math.round(rgb.b + (255 - rgb.b) * 0.9)})`
  // Create a medium tint for border (75% white blend)
  const border = `rgb(${Math.round(rgb.r + (255 - rgb.r) * 0.7)}, ${Math.round(rgb.g + (255 - rgb.g) * 0.7)}, ${Math.round(rgb.b + (255 - rgb.b) * 0.7)})`

  return { bg, border }
}

interface EmailBrandColors {
  accent: string
  accentGradient: string
  accentSoftBg: string
  accentSoftBorder: string
  surface: string
  surfaceAlt: string
  border: string
  text: string
  textSubtle: string
  muted: string
}

const EMAIL_BRAND: EmailBrandColors = {
  accent: '#007AFF',
  accentGradient: 'linear-gradient(135deg, #0A84FF 0%, #007AFF 100%)',
  accentSoftBg: '#eff6ff',
  accentSoftBorder: '#bfdbfe',
  surface: '#ffffff',
  surfaceAlt: '#f9fafb',
  border: '#e5e7eb',
  text: '#111827',
  textSubtle: '#374151',
  muted: '#6b7280',
}

// Get dynamic email brand colors based on admin accent color setting
export function getEmailBrand(accentColor?: string | null): EmailBrandColors {
  const accentHex = ACCENT_COLORS[isAccentColorKey(accentColor) ? accentColor : DEFAULT_ACCENT_COLOR].hex
  const softColors = getAccentSoftColors(accentHex)

  // Generate a slightly darker shade for gradient start
  const rgb = hexToRgb(accentHex)
  const darkerHex = rgb
    ? `rgb(${Math.max(0, rgb.r - 20)}, ${Math.max(0, rgb.g - 20)}, ${Math.max(0, rgb.b - 20)})`
    : accentHex

  return {
    accent: accentHex,
    accentGradient: `linear-gradient(135deg, ${darkerHex} 0%, ${accentHex} 100%)`,
    accentSoftBg: softColors.bg,
    accentSoftBorder: softColors.border,
    surface: '#ffffff',
    surfaceAlt: '#f9fafb',
    border: '#e5e7eb',
    text: '#111827',
    textSubtle: '#374151',
    muted: '#6b7280',
  }
}

/**
 * Process button syntax in template content
 * Converts {{BUTTON:Label:URL}} to styled HTML buttons
 * Uses table-based layout for Outlook compatibility
 */
export function processButtonSyntax(content: string, brand: EmailBrandColors): string {
  return content.replace(/\{\{BUTTON:([^:}]+):([^}]*)\}\}/g, (_, label, url) => {
    const href = sanitizeUrlValue(url)
    if (!href) return ''

    return renderEmailButton({
      href,
      label: label.trim(),
      brand,
    })
  })
}

/**
 * Process email template classes to inline styles
 * Converts class="info-box" etc to styled inline HTML
 * Uses table-based layouts for Outlook compatibility
 * 
 * IMPORTANT: Process inner elements first (info-label, info-value, spans),
 * then convert those divs to other tags, then process outer container boxes.
 */
export function processEmailClasses(content: string, brand: EmailBrandColors): string {
  // Process inner inline elements first (these don't contain other elements)
  
  content = content.replace(
    /<span class="accent-text">([\s\S]*?)<\/span>/gi,
    `<span style="color:${brand.accent}; font-weight:600;">$1</span>`
  )

  // Convert info-label divs to <p> tags so they don't interfere with outer box matching
  content = content.replace(
    /<div class="info-label" style="([^"]*)">([\s\S]*?)<\/div>/gi,
    `<p style="font-size:12px; font-weight:bold; color:${brand.muted}; margin:0 0 8px 0; text-transform:uppercase; letter-spacing:0.12em; $1">$2</p>`
  )
  
  content = content.replace(
    /<div class="info-label">([\s\S]*?)<\/div>/gi,
    `<p style="font-size:12px; font-weight:bold; color:${brand.muted}; margin:0 0 8px 0; text-transform:uppercase; letter-spacing:0.12em;">$1</p>`
  )

  content = content.replace(
    /<div class="info-value">([\s\S]*?)<\/div>/gi,
    `<p style="font-size:15px; color:${brand.text}; margin:0; padding:4px 0;">$1</p>`
  )

  // Process container boxes (inner divs with classes are now converted to <p> tags)
  
  content = content.replace(
    /<div class="info-box" style="([^"]*)">([\s\S]*?)<\/div>/gi,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:24px;">
      <tr>
        <td bgcolor="${brand.accentSoftBg}" style="background-color:${brand.accentSoftBg}; border:1px solid ${brand.accentSoftBorder}; border-radius:10px; padding:16px; $1">$2</td>
      </tr>
    </table>`
  )

  content = content.replace(
    /<div class="info-box">([\s\S]*?)<\/div>/gi,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:24px;">
      <tr>
        <td bgcolor="${brand.accentSoftBg}" style="background-color:${brand.accentSoftBg}; border:1px solid ${brand.accentSoftBorder}; border-radius:10px; padding:16px;">$1</td>
      </tr>
    </table>`
  )

  content = content.replace(
    /<div class="secondary-box">([\s\S]*?)<\/div>/gi,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:24px;">
      <tr>
        <td bgcolor="${brand.surfaceAlt}" style="background-color:${brand.surfaceAlt}; border:1px solid ${brand.border}; border-radius:10px; padding:16px;">$1</td>
      </tr>
    </table>`
  )

  content = content.replace(
    /<div class="protected-note">([\s\S]*?)<\/div>/gi,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:24px;">
      <tr>
        <td bgcolor="${brand.surfaceAlt}" style="background-color:${brand.surfaceAlt}; border:1px solid ${brand.border}; border-radius:10px; padding:14px; font-size:14px; color:${brand.textSubtle}; line-height:1.5;">$1</td>
      </tr>
    </table>`
  )

  content = content.replace(
    /<div class="success-box">([\s\S]*?)<\/div>/gi,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:24px;">
      <tr>
        <td bgcolor="#dcfce7" style="background-color:#dcfce7; border:1px solid #86efac; border-radius:10px; padding:14px; font-size:14px; color:#15803d; line-height:1.5;">$1</td>
      </tr>
    </table>`
  )

  content = content.replace(
    /<div class="warning-box">([\s\S]*?)<\/div>/gi,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:24px;">
      <tr>
        <td bgcolor="#fef9c3" style="background-color:#fef9c3; border:1px solid #fde047; border-radius:10px; padding:14px; font-size:14px; color:#a16207; line-height:1.5;">$1</td>
      </tr>
    </table>`
  )

  content = content.replace(
    /<p style="margin: 0">/gi,
    `<p style="margin:0 0 16px 0; font-size:15px; color:${brand.textSubtle}; line-height:1.6;">`
  )

  content = content.replace(/\n\n/g, '</p><p style="margin:0 0 16px 0; font-size:15px; color:' + brand.textSubtle + '; line-height:1.6;">')

  return content
}

/**
 * Process custom template content with placeholder values and styling
 */
export function processTemplateContent(
  content: string,
  values: Record<string, string>,
  brand: EmailBrandColors,
  logoUrl?: string | null
): string {
  const safeValues = sanitizePlaceholderValues({ ...getGlobalPlaceholderValues(), ...values })

  let processed = replacePlaceholders(content, safeValues)
  
  if (logoUrl) {
    const logoHtml = `<img src="${logoUrl}" alt="Logo" height="44" style="display:inline-block; border:0; outline:none; text-decoration:none; height:44px; width:auto; max-width:200px; vertical-align:middle;" />`
    processed = processed.replace(/\{\{LOGO\}\}/g, logoHtml)
  } else {
    processed = processed.replace(/\{\{LOGO\}\}/g, '')
  }
  
  processed = processButtonSyntax(processed, brand)
  processed = processEmailClasses(processed, brand)
  return processed
}

const HTML_ALLOWED_PLACEHOLDERS = new Set([
  '{{TIMECODE}}',
  '{{ATTACHMENTS}}',
  '{{VIDEO_LIST}}',
  '{{PASSWORD_NOTICE}}',
  '{{APPROVAL_MESSAGE}}',
  '{{SUMMARY_ITEMS}}',
  '{{SUMMARY_PROJECTS}}',
  '{{FILE_LIST}}',
  '{{UNSUBSCRIBE_SECTION}}',
  '{{LOGO}}',
])

const URL_ALLOWED_PLACEHOLDERS = new Set([
  '{{SHARE_URL}}',
  '{{ADMIN_URL}}',
  '{{RESET_URL}}',
  '{{APP_DOMAIN}}',
])

function sanitizeUrlValue(url: string): string {
  const value = (url || '').trim()
  if (!value) return ''

  if (
    value.startsWith('https://') ||
    value.startsWith('http://') ||
    value.startsWith('/') ||
    value.startsWith('mailto:')
  ) {
    return value
  }

  return '#'
}

function sanitizePlaceholderValues(values: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {}

  for (const [rawKey, value] of Object.entries(values)) {
    const key = rawKey.startsWith('{{') ? rawKey : `{{${rawKey}}}`
    const safeValue = value ?? ''

    if (HTML_ALLOWED_PLACEHOLDERS.has(key)) {
      sanitized[key] = safeValue
      continue
    }

    if (URL_ALLOWED_PLACEHOLDERS.has(key)) {
      sanitized[key] = sanitizeUrlValue(safeValue)
      continue
    }

    sanitized[key] = escapeHtml(safeValue)
  }

  return sanitized
}

/**
 * Build the branding logo URL for emails
 */
export function buildBrandingLogoUrl(settings: EmailSettings): string {
  const base = settings.appDomain?.replace(/\/$/, '') || ''
  return base ? `${base}/api/branding/logo-png` : '/api/branding/logo-png'
}

export function renderEmailButton({
  href,
  label,
  variant = 'primary',
  align = 'center',
  brand = EMAIL_BRAND,
}: {
  href: string
  label: string
  variant?: 'primary' | 'secondary'
  align?: 'left' | 'center' | 'right'
  brand?: EmailBrandColors
}): string {
  const backgroundColor = variant === 'primary' ? brand.accent : brand.surfaceAlt
  const textColor = variant === 'primary' ? '#ffffff' : brand.textSubtle
  const borderStyle = variant === 'primary' ? 'none' : `1px solid ${brand.border}`
  const shadowColor = variant === 'primary' ? `${brand.accent}40` : 'transparent'
  const shadowStyle = variant === 'primary' ? `0 4px 12px ${shadowColor}` : 'none'

  return `
    <table role="presentation" cellspacing="0" cellpadding="0" border="0" align="${align}">
      <tr>
        <td bgcolor="${backgroundColor}" style="border-radius: 10px; border: ${borderStyle}; box-shadow: ${shadowStyle}; mso-padding-alt: 12px 22px;">
          <a href="${escapeHtml(href)}" style="display: inline-block; padding: 12px 22px; color: ${textColor}; text-decoration: none; font-size: 15px; font-weight: 650; line-height: 1; border-radius: 10px;">
            ${escapeHtml(label)}
          </a>
        </td>
      </tr>
    </table>
  `.trim()
}

function renderPasswordNotice(brand: EmailBrandColors, emailMessages: Record<string, any>): string {
  const protectedLabel = emailMessages.common?.protectedProject || 'Protected project:'
  const protectedNotice = emailMessages.common?.protectedProjectNotice || 'Use the password sent separately to access this project.'
  return `<div style="background:${brand.surfaceAlt}; border:1px solid ${brand.border}; border-radius:10px; padding:14px 16px; font-size:14px; color:${brand.textSubtle}; margin:0 0 24px;">
        <strong>${protectedLabel}</strong> ${protectedNotice}
      </div>`
}

export function renderUnsubscribeSection(unsubscribeUrl: string, brand = EMAIL_BRAND, emailMessages?: Record<string, any>): string {
  const buttonLabel = emailMessages?.common?.unsubscribeButton || 'Unsubscribe'
  const noticeText = emailMessages?.common?.unsubscribeNotice || 'Stops email notifications only. Your share link still works.'
  return `
    <div style="margin: 28px 0 0; padding-top: 18px; border-top: 1px solid ${brand.border}; text-align: center;">
      ${renderEmailButton({ href: unsubscribeUrl, label: buttonLabel, variant: 'secondary', brand })}
      <p style="margin: 10px 0 0; font-size: 12px; color: ${brand.muted}; line-height: 1.5;">
        ${noticeText}
      </p>
    </div>
  `.trim()
}

/**
 * Build a deep-link URL to a specific comment/timecode on the share page
 */
export function buildTimecodeDeepLink(shareUrl: string, opts: { videoName?: string; commentId?: string; timecode?: string | null; fps?: number | null }): string | null {
  if (!opts.timecode) return null
  try {
    const url = new URL(shareUrl)
    if (opts.videoName) url.searchParams.set('video', opts.videoName)
    if (opts.commentId) url.searchParams.set('comment', opts.commentId)
    const fps = typeof opts.fps === 'number' && isFinite(opts.fps) && opts.fps > 0 ? opts.fps : 24
    const seconds = parseFloat(timecodeToSeekSeconds(opts.timecode, fps).toFixed(3))
    url.searchParams.set('t', String(seconds))
    return url.toString()
  } catch {
    return null
  }
}

/**
 * Build a deep-link URL for admin to the admin share page
 * Wraps through /login?returnUrl= for auth redirect
 */
export function buildAdminTimecodeDeepLink(appDomain: string, projectId: string, opts: { videoName?: string; commentId?: string; timecode?: string | null; fps?: number | null }): string | null {
  if (!opts.timecode || !appDomain) return null
  try {
    let path = `/admin/projects/${projectId}/share`
    const params = new URLSearchParams()
    if (opts.videoName) params.set('video', opts.videoName)
    if (opts.commentId) params.set('comment', opts.commentId)
    const fps = typeof opts.fps === 'number' && isFinite(opts.fps) && opts.fps > 0 ? opts.fps : 24
    const seconds = parseFloat(timecodeToSeekSeconds(opts.timecode, fps).toFixed(3))
    params.set('t', String(seconds))
    path += `?${params.toString()}`
    return `${appDomain}/login?returnUrl=${encodeURIComponent(path)}`
  } catch {
    return null
  }
}

/**
 * Render a timecode as a styled pill badge, optionally linked
 */
export function renderTimecodePill(timecode: string | null | undefined, href: string | null, brand: EmailBrandColors): string {
  if (!timecode) return ''
  const display = formatTimecodeDisplay(timecode)
  if (!display) return ''
  const pillStyle = `display:inline-block; padding:3px 10px; border-radius:20px; font-size:12px; font-weight:600; font-family:'SFMono-Regular',Menlo,Consolas,monospace; background:${brand.surfaceAlt}; color:${brand.accent}; border:1px solid ${brand.border}; text-decoration:none; letter-spacing:0.3px;`
  if (href) {
    return `<a href="${escapeHtml(href)}" style="${pillStyle}">${escapeHtml(display)}</a>`
  }
  return `<span style="${pillStyle}">${escapeHtml(display)}</span>`
}

/**
 * Escape HTML to prevent XSS and email injection
 */
export function escapeHtml(unsafe: string): string {
  if (!unsafe) return ''
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;")
    // Braces too: escaped values are substituted before {{BUTTON:...}} is expanded.
    .replace(/\{/g, "&#123;")
    .replace(/\}/g, "&#125;")
}

/**
 * Sanitize string for email header use (defense-in-depth)
 * Removes CRLF and other header injection attempts
 */
function sanitizeEmailHeader(value: string): string {
  if (!value) return ''
  return value
    .replace(/[\r\n]/g, '') // Remove CRLF
    .replace(/[\x00-\x1F\x7F]/g, '') // Remove control characters
    .trim()
}

/** Subject lines are plain text, so values go in raw rather than HTML-escaped. */
function renderSubject(subject: string, values: Record<string, string>): string {
  return sanitizeEmailHeader(replacePlaceholders(subject, { ...getGlobalPlaceholderValues(), ...values }))
}

/** Stored comment content is sanitized HTML; emails show it as text. */
export function commentHtmlToText(html: string): string {
  if (!html) return ''
  return htmlToText(html, {
    wordwrap: false,
    preserveNewlines: true,
    selectors: [
      { selector: 'a', options: { hideLinkHrefIfSameAsText: true } },
      { selector: 'img', format: 'skip' },
    ],
  })
}

interface EmailShellOptions {
  companyName: string
  title: string
  subtitle?: string
  bodyContent: string
  footerNote?: string
  preheader?: string
  brand?: EmailBrandColors
  brandingLogoUrl?: string | null
  emailHeaderStyle?: EmailHeaderStyle
}

export function renderEmailShell({
  companyName,
  title,
  subtitle,
  bodyContent,
  footerNote,
  preheader,
  brand = EMAIL_BRAND,
  brandingLogoUrl,
  emailHeaderStyle = 'LOGO_AND_NAME',
}: EmailShellOptions) {
  const safeCompanyName = escapeHtml(companyName)
  const safeTitle = escapeHtml(title)
  const safeSubtitle = subtitle ? escapeHtml(subtitle) : ''
  const safePreheader = preheader ? escapeHtml(preheader) : ''
  
  // Logo is always available (PNG endpoint serves custom or default with accent color)
  const logo = brandingLogoUrl
    ? `<img src="${escapeHtml(brandingLogoUrl)}" alt="${safeCompanyName}" height="44" style="display:block; border:0; outline:none; text-decoration:none; height:44px; width:auto; max-width:132px;" />`
    : ''
  
  const showLogo = (emailHeaderStyle === 'LOGO_ONLY' || emailHeaderStyle === 'LOGO_AND_NAME') && logo
  const showCompanyName = emailHeaderStyle === 'NAME_ONLY' || emailHeaderStyle === 'LOGO_AND_NAME'
  const showBrandingPill = emailHeaderStyle !== 'NONE' && (showLogo || showCompanyName)

  const pillBgColor = '#ffffff'
  const brandingPillContent = showBrandingPill ? `
              <!--[if mso]>
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin-bottom:14px;">
                <tr>
                  <td style="background-color:${pillBgColor}; padding:10px 14px; border-radius:8px;">
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        ${showLogo ? `<td style="padding-right:${showCompanyName ? '12' : '0'}px; vertical-align:middle;">${logo}</td>` : ''}
                        ${showCompanyName ? `<td style="vertical-align:middle;"><span style="font-size:17px; font-weight:bold; color:${brand.accent}; line-height:1.1;">${safeCompanyName}</span></td>` : ''}
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
              <![endif]-->
              <!--[if !mso]><!-->
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto 14px auto;">
                <tr>
                  <td style="background-color:rgba(255,255,255,0.15); padding:10px 14px; border-radius:14px; border:1px solid rgba(255,255,255,0.2);">
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                      <tr>
                        ${showLogo ? `<td style="padding-right:${showCompanyName ? '12' : '0'}px; vertical-align:middle;">${logo}</td>` : ''}
                        ${showCompanyName ? `<td style="vertical-align:middle;"><span style="font-size:17px; font-weight:bold; color:#ffffff; line-height:1.1;">${safeCompanyName}</span></td>` : ''}
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
              <!--<![endif]-->` : ''

  return `
<!DOCTYPE html>
<html xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <!--[if mso]>
  <xml>
    <o:OfficeDocumentSettings>
      <o:AllowPNG/>
      <o:PixelsPerInch>96</o:PixelsPerInch>
    </o:OfficeDocumentSettings>
  </xml>
  <![endif]-->
</head>
<body style="margin:0; padding:0; background-color:#f3f4f6; -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%;">
  ${preheader ? `<div style="display:none; max-height:0; overflow:hidden; opacity:0; color:transparent; mso-hide:all;">${safePreheader}</div>` : ''}
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background-color:#f3f4f6;">
    <tr>
      <td align="center" style="padding:24px 12px;">
        <!--[if mso]>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" align="center">
          <tr>
            <td>
        <![endif]-->
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:600px; background-color:${brand.surface}; border:1px solid ${brand.border};">
          <!-- Header with accent background -->
          <tr>
            <td align="center" bgcolor="${brand.accent}" style="background-color:${brand.accent}; padding:30px 24px; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;">
              ${brandingPillContent}
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                <tr>
                  <td align="center" style="font-size:24px; font-weight:bold; color:#ffffff; padding-bottom:8px;">${safeTitle}</td>
                </tr>
                ${subtitle ? `<tr><td align="center" style="font-size:15px; color:#ffffff; line-height:1.4;">${safeSubtitle}</td></tr>` : ''}
              </table>
            </td>
          </tr>
          <!-- Body content -->
          <tr>
            <td style="padding:28px 24px; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; color:${brand.textSubtle}; font-size:15px; line-height:1.6;">
              ${bodyContent}
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td bgcolor="${brand.surfaceAlt}" style="background-color:${brand.surfaceAlt}; padding:18px 24px; border-top:1px solid ${brand.border}; text-align:center; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;">
              <span style="font-size:12px; color:${brand.muted}; line-height:1.5;">${escapeHtml(footerNote || companyName)}</span>
            </td>
          </tr>
        </table>
        <!--[if mso]>
            </td>
          </tr>
        </table>
        <![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>
  `
}

interface EmailSettings {
  smtpServer: string | null
  smtpPort: number | null
  smtpUsername: string | null
  smtpPassword: string | null
  smtpFromAddress: string | null
  smtpSecure: string | null
  appDomain: string | null
  companyName: string | null
  accentColor: string | null
  emailHeaderStyle: string
  language: string
}

let cachedSettings: EmailSettings | null = null
let settingsCacheTime: number = 0
const CACHE_DURATION = 30 * 1000

/**
 * Placeholders available in every template. Reads the settings cache, which every
 * sender fills through getEmailSettings() before it renders a template.
 */
function getGlobalPlaceholderValues(): Record<string, string> {
  return { '{{APP_DOMAIN}}': cachedSettings?.appDomain || '' }
}

/**
 * Invalidate the email settings cache
 */
export function invalidateEmailSettingsCache(): void {
  cachedSettings = null
  settingsCacheTime = 0
}

/** Get email settings from database with caching */
export async function getEmailSettings(forceRefresh = false): Promise<EmailSettings> {
  const now = Date.now()
  
  if (!forceRefresh && cachedSettings && (now - settingsCacheTime) < CACHE_DURATION) {
    return cachedSettings
  }

  const settings = await prisma.settings.findUnique({
    where: { id: 'default' },
  })

  // emailHeaderStyle is cast to handle pre-migration state
  cachedSettings = settings ? {
    smtpServer: settings.smtpServer,
    smtpPort: settings.smtpPort,
    smtpUsername: settings.smtpUsername,
    smtpPassword: settings.smtpPassword ? decrypt(settings.smtpPassword) : null,
    smtpFromAddress: settings.smtpFromAddress,
    smtpSecure: settings.smtpSecure,
    appDomain: settings.appDomain,
    companyName: settings.companyName,
    accentColor: settings.accentColor,
    emailHeaderStyle: (settings as { emailHeaderStyle?: string }).emailHeaderStyle || 'LOGO_AND_NAME',
    language: (settings as { language?: string }).language || 'en',
  } : {
    smtpServer: null,
    smtpPort: null,
    smtpUsername: null,
    smtpPassword: null,
    smtpFromAddress: null,
    smtpSecure: null,
    appDomain: null,
    companyName: null,
    accentColor: null,
    emailHeaderStyle: 'LOGO_AND_NAME',
    language: 'en',
  }
  settingsCacheTime = now

  return cachedSettings
}

/** Resolve the preferred locale for a recipient email */
export async function getRecipientLocale(recipientEmail: string): Promise<string> {
  try {
    const contact = await prisma.clientContact.findFirst({
      where: { email: recipientEmail },
      select: { language: true },
    })
    if (contact?.language) return contact.language
  } catch {
    // Fall through to system default
  }
  const settings = await getEmailSettings()
  return settings.language || 'en'
}

/** Batch form of getRecipientLocale: one query for all addresses. */
export async function getRecipientLocales(recipientEmails: string[]): Promise<Map<string, string>> {
  const settings = await getEmailSettings()
  const fallback = settings.language || 'en'
  const locales = new Map<string, string>(recipientEmails.map(email => [email, fallback]))

  try {
    const contacts = await prisma.clientContact.findMany({
      where: { email: { in: Array.from(locales.keys()) } },
      select: { email: true, language: true },
    })
    const seen = new Set<string>()
    for (const contact of contacts) {
      if (!contact.email || seen.has(contact.email)) continue
      seen.add(contact.email)
      if (contact.language) locales.set(contact.email, contact.language)
    }
  } catch {
    // Keep the system default for every address
  }

  return locales
}

async function createTransporter(customConfig?: any) {
  const settings = customConfig || await getEmailSettings()

  if (!settings.smtpServer || !settings.smtpPort || !settings.smtpUsername || !settings.smtpPassword) {
    throw new Error('SMTP settings are not configured. Please configure email settings in the admin panel.')
  }

  const secureOption = settings.smtpSecure || 'STARTTLS'
  let secure = false
  let requireTLS = false

  if (secureOption === 'TLS') {
    secure = true
  } else if (secureOption === 'STARTTLS') {
    secure = false
    requireTLS = true
  } else {
    secure = false
    requireTLS = false
  }

  return nodemailer.createTransport({
    host: settings.smtpServer,
    port: settings.smtpPort,
    secure: secure,
    requireTLS: requireTLS,
    auth: {
      user: settings.smtpUsername,
      pass: settings.smtpPassword,
    },
    connectionTimeout: 30_000,
    greetingTimeout: 30_000,
    socketTimeout: 60_000,
  })
}

/** Send an email */
export async function sendEmail({
  to,
  subject,
  html,
  text,
}: {
  to: string
  subject: string
  html: string
  text?: string
}) {
  try {
    const settings = await getEmailSettings()
    const transporter = await createTransporter()

    const fromAddress = settings.smtpFromAddress || settings.smtpUsername || ''
    const companyName = sanitizeEmailHeader(settings.companyName || 'ViTransfer')

    const info = await transporter.sendMail({
      from: { name: companyName, address: fromAddress },
      to,
      subject,
      text: text || htmlToText(html),
      html,
    })

    return { success: true, messageId: info.messageId }
  } catch (error) {
    logError('Error sending email:', error)
    return { success: false, error: error instanceof Error ? error.message : 'Unknown error' }
  }
}

/** Email template: New version uploaded */
export async function sendNewVersionEmail({
  clientEmail,
  clientName,
  projectTitle,
  videoName,
  versionLabel,
  shareUrl,
  isPasswordProtected = false,
  unsubscribeUrl,
  locale: localeOverride,
}: {
  clientEmail: string
  clientName: string
  projectTitle: string
  videoName: string
  versionLabel: string
  shareUrl: string
  isPasswordProtected?: boolean
  unsubscribeUrl?: string
  locale?: string
}) {
  const settings = await getEmailSettings()
  const companyName = settings.companyName || 'ViTransfer'
  const brand = getEmailBrand(settings.accentColor)
  const brandingLogoUrl = buildBrandingLogoUrl(settings)

  const locale = localeOverride || settings.language || 'en'
  const emailMessages = await loadEmailMessages(locale)

  const template = await getEmailTemplate('NEW_VERSION', locale)
  const passwordNotice = isPasswordProtected ? renderPasswordNotice(brand, emailMessages) : ''

  const placeholderValues: Record<string, string> = {
    '{{CLIENT_NAME}}': clientName,
    '{{RECIPIENT_NAME}}': clientName,
    '{{PROJECT_TITLE}}': projectTitle,
    '{{VIDEO_NAME}}': videoName,
    '{{VERSION_LABEL}}': versionLabel,
    '{{SHARE_URL}}': shareUrl,
    '{{COMPANY_NAME}}': companyName,
    '{{PASSWORD_NOTICE}}': passwordNotice,
  }
  const unsubscribeSection = unsubscribeUrl ? renderUnsubscribeSection(unsubscribeUrl, brand, emailMessages) : ''

  const subject = renderSubject(template.subject, placeholderValues)

  let bodyContent = processTemplateContent(template.bodyContent, {
    ...placeholderValues,
    '{{UNSUBSCRIBE_SECTION}}': unsubscribeSection,
  }, brand, brandingLogoUrl)

  if (unsubscribeUrl && !template.bodyContent.includes('{{UNSUBSCRIBE_SECTION}}')) {
    bodyContent += renderUnsubscribeSection(unsubscribeUrl, brand, emailMessages)
  }

  if (passwordNotice && !template.bodyContent.includes('{{PASSWORD_NOTICE}}')) {
    bodyContent += passwordNotice
  }

  const html = renderEmailShell({
    companyName,
    title: emailMessages.newVersion?.title || 'New Version Available',
    subtitle: emailMessages.newVersion?.subtitle || 'Ready for your review',
    brand,
    brandingLogoUrl,
    emailHeaderStyle: settings.emailHeaderStyle as EmailHeaderStyle,
    bodyContent,
  })

  return sendEmail({
    to: clientEmail,
    subject,
    html,
  })
}

/** Email template: Project approved */
export async function sendProjectApprovedEmail({
  clientEmail,
  clientName,
  projectTitle,
  shareUrl,
  approvedVideos = [],
  isComplete = true,
  unsubscribeUrl,
  approverName,
  isApprover = false,
  watermarkEnabled = true,
  locale: localeOverride,
}: {
  clientEmail: string
  clientName: string
  projectTitle: string
  shareUrl: string
  approvedVideos?: Array<{ name: string; id: string }>
  isComplete?: boolean
  unsubscribeUrl?: string
  approverName?: string
  isApprover?: boolean
  watermarkEnabled?: boolean
  locale?: string
}) {
  const settings = await getEmailSettings()
  const companyName = settings.companyName || 'ViTransfer'
  const brand = getEmailBrand(settings.accentColor)
  const brandingLogoUrl = buildBrandingLogoUrl(settings)

  const locale = localeOverride || settings.language || 'en'
  const emailMessages = await loadEmailMessages(locale)
  const approvedMsg = emailMessages.projectApproved || {}

  const template = await getEmailTemplate('PROJECT_APPROVED', locale)

  const statusTitle = isComplete
    ? (approvedMsg.titleProject || 'Project Approved')
    : (approvedMsg.titleDeliverable || 'Deliverable Approved')
  const statusMessage = isComplete
    ? (approvedMsg.subtitleComplete || 'All deliverables are approved and ready to deliver')
    : (approvedMsg.subtitlePartial || '{{VIDEO_NAME}} has been approved').replace('{{VIDEO_NAME}}', () => approvedVideos[0]?.name || 'The deliverable')

  const videoName = approvedVideos[0]?.name || 'The deliverable'

  // Build dynamic approval message based on context
  let approvalMessage: string
  if (isComplete) {
    if (approverName && !isApprover) {
      approvalMessage = (approvedMsg.approverApprovedAll || '{{APPROVER_NAME}} has approved all deliverables.').replace('{{APPROVER_NAME}}', () => `<strong>${escapeHtml(approverName)}</strong>`)
    } else {
      approvalMessage = approvedMsg.allApproved || 'All deliverables have been approved.'
    }
    if (watermarkEnabled) {
      approvalMessage += ` ${approvedMsg.downloadNoWatermarks || 'You can now download the final version without watermarks.'}`
    } else {
      approvalMessage += ` ${approvedMsg.filesReady || 'The final files are now ready for download.'}`
    }
  } else {
    if (approverName && !isApprover) {
      approvalMessage = (approvedMsg.approverApprovedOne || '{{APPROVER_NAME}} has approved this deliverable.').replace('{{APPROVER_NAME}}', () => `<strong>${escapeHtml(approverName)}</strong>`)
    } else {
      approvalMessage = approvedMsg.oneApproved || 'This deliverable has been approved.'
    }
    if (watermarkEnabled) {
      approvalMessage += ` ${approvedMsg.downloadNoWatermarks || 'You can now download the final version without watermarks.'}`
    } else {
      approvalMessage += ` ${approvedMsg.fileReady || 'The final file is now ready for download.'}`
    }
  }

  const placeholderValues: Record<string, string> = {
    '{{CLIENT_NAME}}': clientName,
    '{{RECIPIENT_NAME}}': clientName,
    '{{PROJECT_TITLE}}': projectTitle,
    '{{VIDEO_NAME}}': videoName,
    '{{SHARE_URL}}': shareUrl,
    '{{COMPANY_NAME}}': companyName,
    '{{APPROVAL_MESSAGE}}': approvalMessage,
  }
  const unsubscribeSection = unsubscribeUrl ? renderUnsubscribeSection(unsubscribeUrl, brand, emailMessages) : ''

  const subject = renderSubject(template.subject, placeholderValues)

  let bodyContent = processTemplateContent(template.bodyContent, {
    ...placeholderValues,
    '{{UNSUBSCRIBE_SECTION}}': unsubscribeSection,
  }, brand, brandingLogoUrl)

  if (unsubscribeUrl && !template.bodyContent.includes('{{UNSUBSCRIBE_SECTION}}')) {
    bodyContent += renderUnsubscribeSection(unsubscribeUrl, brand, emailMessages)
  }

  const html = renderEmailShell({
    companyName,
    title: statusTitle,
    subtitle: statusMessage,
    brand,
    brandingLogoUrl,
    emailHeaderStyle: settings.emailHeaderStyle as EmailHeaderStyle,
    bodyContent,
  })

  return sendEmail({
    to: clientEmail,
    subject,
    html,
  })
}

/** Email template: Single comment notification (to clients) */
export async function sendCommentNotificationEmail({
  clientEmail,
  clientName,
  projectTitle,
  videoName,
  versionLabel,
  authorName,
  commentContent,
  timecode,
  fps,
  commentId,
  shareUrl,
  unsubscribeUrl,
  attachmentNames,
  locale: localeOverride,
}: {
  clientEmail: string
  clientName: string
  projectTitle: string
  videoName: string
  versionLabel: string
  authorName: string
  commentContent: string
  timecode?: string | null
  fps?: number | null
  commentId?: string
  shareUrl: string
  unsubscribeUrl?: string
  attachmentNames?: string[]
  locale?: string
}) {
  const settings = await getEmailSettings()
  const companyName = settings.companyName || 'ViTransfer'
  const brand = getEmailBrand(settings.accentColor)
  const brandingLogoUrl = buildBrandingLogoUrl(settings)

  const locale = localeOverride || settings.language || 'en'
  const emailMessages = await loadEmailMessages(locale)
  const attachmentsLabel = emailMessages.common?.attachmentsLabel || 'Attachments'

  const template = await getEmailTemplate('COMMENT_NOTIFICATION', locale)

  const tcLink = buildTimecodeDeepLink(shareUrl, { videoName, commentId, timecode, fps })
  const timecodeText = renderTimecodePill(timecode, tcLink, brand)

  // Build attachments HTML
  const attachmentsHtml = attachmentNames && attachmentNames.length > 0
    ? `<div style="margin-top: 12px; padding: 10px 14px; background: ${brand.surfaceAlt || '#f5f5f5'}; border-radius: 8px; border: 1px solid ${brand.border || '#e5e5e5'};"><div style="font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: ${brand.muted || '#888'}; margin-bottom: 6px; font-weight: 700;">${attachmentsLabel}</div>${attachmentNames.map(name => `<div style="font-size: 13px; color: ${brand.text || '#333'}; line-height: 1.8;">${escapeHtml(name)}</div>`).join('')}</div>`
    : ''

  const placeholderValues: Record<string, string> = {
    '{{CLIENT_NAME}}': clientName,
    '{{RECIPIENT_NAME}}': clientName,
    '{{PROJECT_TITLE}}': projectTitle,
    '{{VIDEO_NAME}}': videoName,
    '{{VERSION_LABEL}}': versionLabel,
    '{{AUTHOR_NAME}}': authorName,
    '{{COMMENT_CONTENT}}': commentHtmlToText(commentContent),
    '{{TIMECODE}}': timecodeText,
    '{{SHARE_URL}}': shareUrl,
    '{{COMPANY_NAME}}': companyName,
    '{{ATTACHMENTS}}': attachmentsHtml,
  }
  const unsubscribeSection = unsubscribeUrl ? renderUnsubscribeSection(unsubscribeUrl, brand, emailMessages) : ''

  const subject = renderSubject(template.subject, placeholderValues)

  let bodyContent = processTemplateContent(template.bodyContent, {
    ...placeholderValues,
    '{{UNSUBSCRIBE_SECTION}}': unsubscribeSection,
  }, brand, brandingLogoUrl)

  if (unsubscribeUrl && !template.bodyContent.includes('{{UNSUBSCRIBE_SECTION}}')) {
    bodyContent += renderUnsubscribeSection(unsubscribeUrl, brand, emailMessages)
  }

  const shellTitle = emailMessages.commentNotification?.title || 'New Comment'
  const html = renderEmailShell({
    companyName,
    title: shellTitle,
    subtitle: `${videoName} in ${projectTitle}`,
    preheader: `${shellTitle}: ${videoName} in ${projectTitle}`,
    brand,
    brandingLogoUrl,
    emailHeaderStyle: settings.emailHeaderStyle as EmailHeaderStyle,
    bodyContent,
  })

  return sendEmail({
    to: clientEmail,
    subject,
    html,
  })
}

/** Email template: Single comment notification (to admins) */
export async function sendAdminCommentNotificationEmail({
  adminEmails,
  clientName,
  clientEmail,
  projectTitle,
  projectId,
  videoName,
  versionLabel,
  commentContent,
  timecode,
  fps,
  commentId,
  shareUrl,
  attachmentNames,
}: {
  adminEmails: string[]
  clientName: string
  clientEmail?: string | null
  projectTitle: string
  projectId?: string
  videoName: string
  versionLabel: string
  commentContent: string
  timecode?: string | null
  fps?: number | null
  commentId?: string
  shareUrl: string
  attachmentNames?: string[]
}) {
  const settings = await getEmailSettings()
  const companyName = settings.companyName || 'ViTransfer'
  const brand = getEmailBrand(settings.accentColor)
  const brandingLogoUrl = buildBrandingLogoUrl(settings)

  const locale = settings.language || 'en'
  const emailMessages = await loadEmailMessages(locale)
  const attachmentsLabel = emailMessages.common?.attachmentsLabel || 'Attachments'

  const template = await getEmailTemplate('ADMIN_COMMENT_NOTIFICATION', locale)

  // Admin deep-links go to admin share page, not public share page
  const tcLink = projectId && settings.appDomain
    ? buildAdminTimecodeDeepLink(settings.appDomain, projectId, { videoName, commentId, timecode, fps })
    : buildTimecodeDeepLink(shareUrl, { videoName, commentId, timecode, fps })
  const timecodeText = renderTimecodePill(timecode, tcLink, brand)
  const adminUrl = settings.appDomain ? `${settings.appDomain}/admin` : ''

  // Build attachments HTML
  const attachmentsHtml = attachmentNames && attachmentNames.length > 0
    ? `<div style="margin-top: 12px; padding: 10px 14px; background: ${brand.surfaceAlt || '#f5f5f5'}; border-radius: 8px; border: 1px solid ${brand.border || '#e5e5e5'};"><div style="font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase; color: ${brand.muted || '#888'}; margin-bottom: 6px; font-weight: 700;">${attachmentsLabel}</div>${attachmentNames.map(name => `<div style="font-size: 13px; color: ${brand.text || '#333'}; line-height: 1.8;">${escapeHtml(name)}</div>`).join('')}</div>`
    : ''

  const placeholderValues: Record<string, string> = {
    '{{CLIENT_NAME}}': clientName,
    '{{RECIPIENT_NAME}}': 'Admin',
    '{{CLIENT_EMAIL}}': clientEmail || '',
    '{{PROJECT_TITLE}}': projectTitle,
    '{{VIDEO_NAME}}': videoName,
    '{{VERSION_LABEL}}': versionLabel,
    '{{COMMENT_CONTENT}}': commentHtmlToText(commentContent),
    '{{TIMECODE}}': timecodeText,
    '{{ADMIN_URL}}': adminUrl,
    '{{COMPANY_NAME}}': companyName,
    '{{ATTACHMENTS}}': attachmentsHtml,
  }

  const subject = renderSubject(template.subject, placeholderValues)

  const bodyContent = processTemplateContent(template.bodyContent, placeholderValues, brand, brandingLogoUrl)

  const shellTitle = emailMessages.adminCommentNotification?.title || 'New Comment'
  const html = renderEmailShell({
    companyName,
    title: shellTitle,
    subtitle: `${clientName} on ${videoName} in ${projectTitle}`,
    preheader: `${shellTitle}: ${clientName} on ${projectTitle}`,
    brand,
    brandingLogoUrl,
    emailHeaderStyle: settings.emailHeaderStyle as EmailHeaderStyle,
    bodyContent,
  })

  // Send to all admin emails
  const promises = adminEmails.map(email =>
    sendEmail({
      to: email,
      subject,
      html,
    })
  )

  const results = await Promise.allSettled(promises)
  // sendEmail resolves with success: false rather than rejecting
  const successCount = results.filter(r => r.status === 'fulfilled' && r.value.success).length

  return {
    success: successCount > 0,
    message: `Sent to ${successCount}/${adminEmails.length} admins`
  }
}

/** Email template: Project approved by client (to admin) */
export async function sendAdminProjectApprovedEmail({
  adminEmails,
  clientName,
  projectTitle,
  approvedVideos = [],
  isComplete = true,
  isApproval = true,
}: {
  adminEmails: string[]
  clientName: string
  projectTitle: string
  approvedVideos?: Array<{ name: string; id: string }>
  isComplete?: boolean
  isApproval?: boolean
}) {
  const settings = await getEmailSettings()
  const companyName = settings.companyName || 'ViTransfer'
  const appDomain = settings.appDomain
  const brand = getEmailBrand(settings.accentColor)
  const brandingLogoUrl = buildBrandingLogoUrl(settings)

  // Load locale-aware email messages
  const locale = settings.language || 'en'
  const emailMessages = await loadEmailMessages(locale)
  const adminApprovedMsg = emailMessages.adminProjectApproved || {}

  // Get custom template or use default (with locale for default templates)
  const template = await getEmailTemplate('ADMIN_PROJECT_APPROVED', locale)

  // Determine subject and title based on approval/unapproval and complete/partial
  const action = isApproval
    ? (adminApprovedMsg.approved || 'Approved')
    : (adminApprovedMsg.unapproved || 'Unapproved')
  const actionLower = isApproval
    ? (adminApprovedMsg.approvedAction || 'approved')
    : (adminApprovedMsg.unapprovedAction || 'unapproved')
  const statusTitle = isComplete
    ? (adminApprovedMsg.titleAllAction || 'All Deliverables {{ACTION}}').replace('{{ACTION}}', action)
    : (adminApprovedMsg.titleOneAction || 'Deliverable {{ACTION}}').replace('{{ACTION}}', action)
  const videoName = approvedVideos[0]?.name || 'A deliverable'
  // The client-supplied name goes in last so it cannot carry a token for a later replace.
  const statusMessage = isComplete
    ? (adminApprovedMsg.subtitleAll || '{{CLIENT_NAME}} has {{ACTION}} all deliverables for this project')
        .replace('{{ACTION}}', actionLower).replace('{{CLIENT_NAME}}', () => clientName)
    : (adminApprovedMsg.subtitleOne || '{{CLIENT_NAME}} has {{ACTION}} {{VIDEO_NAME}}')
        .replace('{{ACTION}}', actionLower).replace('{{VIDEO_NAME}}', () => videoName).replace('{{CLIENT_NAME}}', () => clientName)

  // Build placeholder values
  const placeholderValues: Record<string, string> = {
    '{{CLIENT_NAME}}': clientName,
    '{{RECIPIENT_NAME}}': 'Admin',
    '{{PROJECT_TITLE}}': projectTitle,
    '{{VIDEO_NAME}}': videoName,
    '{{APPROVAL_STATUS}}': action,
    '{{APPROVAL_ACTION}}': actionLower,
    '{{ADMIN_URL}}': appDomain ? `${appDomain}/admin` : '',
    '{{COMPANY_NAME}}': companyName,
  }

  // Process subject line
  const subject = renderSubject(template.subject, placeholderValues)

  // Process body content with placeholders, buttons, and inline styles
  const bodyContent = processTemplateContent(template.bodyContent, placeholderValues, brand, brandingLogoUrl)

  const html = renderEmailShell({
    companyName,
    title: statusTitle,
    subtitle: statusMessage,
    preheader: `${statusTitle}: ${projectTitle}`,
    brand,
    brandingLogoUrl,
    emailHeaderStyle: settings.emailHeaderStyle as EmailHeaderStyle,
    bodyContent,
  })

  // Send to all admin emails
  const promises = adminEmails.map(email =>
    sendEmail({
      to: email,
      subject,
      html,
    })
  )

  const results = await Promise.allSettled(promises)
  // sendEmail resolves with success: false rather than rejecting
  const successCount = results.filter(r => r.status === 'fulfilled' && r.value.success).length

  return {
    success: successCount > 0,
    message: `Sent to ${successCount}/${adminEmails.length} admins`
  }
}

/** Email template: General project notification */
export async function sendProjectGeneralNotificationEmail({
  clientEmail,
  clientName,
  projectTitle,
  projectDescription,
  shareUrl,
  readyVideos = [],
  photoAlbums = [],
  isPasswordProtected = false,
  unsubscribeUrl,
  locale: localeOverride,
}: {
  clientEmail: string
  clientName: string
  projectTitle: string
  projectDescription: string
  shareUrl: string
  readyVideos?: Array<{ name: string; versionLabel: string }>
  /** Album names listed as deliverables when the link delivers photos only */
  photoAlbums?: string[]
  isPasswordProtected?: boolean
  unsubscribeUrl?: string
  locale?: string
}) {
  const settings = await getEmailSettings()
  const companyName = settings.companyName || 'ViTransfer'
  const brand = getEmailBrand(settings.accentColor)
  const brandingLogoUrl = buildBrandingLogoUrl(settings)

  const locale = localeOverride || settings.language || 'en'
  const emailMessages = await loadEmailMessages(locale)

  const template = await getEmailTemplate('PROJECT_GENERAL', locale)

  const readyToViewLabel = emailMessages.common?.readyToView || 'Ready to view'
  const videoListHtml = readyVideos.length > 0 || photoAlbums.length > 0 ? `
    <div style="background:${brand.surfaceAlt}; border:1px solid ${brand.border}; border-radius:10px; padding:16px; margin-bottom:24px;">
      <div style="font-size:12px; font-weight:700; color:${brand.muted}; margin-bottom:12px; text-transform:uppercase; letter-spacing:0.12em;">${readyToViewLabel}</div>
      ${readyVideos.map(v => `
        <div style="font-size:15px; color:${brand.textSubtle}; padding:6px 0;">
          • ${escapeHtml(v.name)} <span style="color:${brand.accent}; font-weight:600;">${escapeHtml(v.versionLabel)}</span>
        </div>
      `).join('')}
      ${photoAlbums.map(name => `
        <div style="font-size:15px; color:${brand.textSubtle}; padding:6px 0;">
          • ${escapeHtml(name)}
        </div>
      `).join('')}
    </div>
  ` : ''

  const passwordNotice = isPasswordProtected ? renderPasswordNotice(brand, emailMessages) : ''

  const placeholderValues: Record<string, string> = {
    '{{CLIENT_NAME}}': clientName,
    '{{RECIPIENT_NAME}}': clientName,
    '{{PROJECT_TITLE}}': projectTitle,
    '{{PROJECT_DESCRIPTION}}': projectDescription || '',
    '{{SHARE_URL}}': shareUrl,
    '{{COMPANY_NAME}}': companyName,
    '{{VIDEO_LIST}}': videoListHtml,
    '{{PASSWORD_NOTICE}}': passwordNotice,
  }
  const unsubscribeSection = unsubscribeUrl ? renderUnsubscribeSection(unsubscribeUrl, brand, emailMessages) : ''

  const subject = renderSubject(template.subject, placeholderValues)

  let bodyContent = processTemplateContent(template.bodyContent, {
    ...placeholderValues,
    '{{UNSUBSCRIBE_SECTION}}': unsubscribeSection,
  }, brand, brandingLogoUrl)

  if (unsubscribeUrl && !template.bodyContent.includes('{{UNSUBSCRIBE_SECTION}}')) {
    bodyContent += renderUnsubscribeSection(unsubscribeUrl, brand, emailMessages)
  }

  const shellTitle = emailMessages.projectGeneral?.title || 'Ready for Review'
  const html = renderEmailShell({
    companyName,
    title: shellTitle,
    subtitle: projectTitle,
    preheader: `${shellTitle}: ${projectTitle}`,
    brand,
    brandingLogoUrl,
    emailHeaderStyle: settings.emailHeaderStyle as EmailHeaderStyle,
    bodyContent,
  })

  return sendEmail({
    to: clientEmail,
    subject,
    html,
  })
}

/** Email template: Send password in separate email */
export async function sendPasswordEmail({
  clientEmail,
  clientName,
  projectTitle,
  password,
  unsubscribeUrl,
  locale: localeOverride,
}: {
  clientEmail: string
  clientName: string
  projectTitle: string
  password: string
  unsubscribeUrl?: string
  locale?: string
}) {
  const settings = await getEmailSettings()
  const companyName = settings.companyName || 'ViTransfer'
  const brand = getEmailBrand(settings.accentColor)
  const brandingLogoUrl = buildBrandingLogoUrl(settings)

  const locale = localeOverride || settings.language || 'en'
  const emailMessages = await loadEmailMessages(locale)

  const template = await getEmailTemplate('PASSWORD', locale)

  const placeholderValues: Record<string, string> = {
    '{{CLIENT_NAME}}': clientName,
    '{{RECIPIENT_NAME}}': clientName,
    '{{PROJECT_TITLE}}': projectTitle,
    '{{PASSWORD}}': password,
    '{{COMPANY_NAME}}': companyName,
  }
  const unsubscribeSection = unsubscribeUrl ? renderUnsubscribeSection(unsubscribeUrl, brand, emailMessages) : ''

  const subject = renderSubject(template.subject, placeholderValues)

  let bodyContent = processTemplateContent(template.bodyContent, {
    ...placeholderValues,
    '{{UNSUBSCRIBE_SECTION}}': unsubscribeSection,
  }, brand, brandingLogoUrl)

  if (unsubscribeUrl && !template.bodyContent.includes('{{UNSUBSCRIBE_SECTION}}')) {
    bodyContent += renderUnsubscribeSection(unsubscribeUrl, brand, emailMessages)
  }

  const shellTitle = emailMessages.password?.title || 'Project Password'
  const html = renderEmailShell({
    companyName,
    title: shellTitle,
    subtitle: projectTitle,
    preheader: `${shellTitle}: ${projectTitle}`,
    brand,
    brandingLogoUrl,
    emailHeaderStyle: settings.emailHeaderStyle as EmailHeaderStyle,
    bodyContent,
  })

  return sendEmail({
    to: clientEmail,
    subject,
    html,
  })
}

/** Email template: Admin password reset */
export async function sendPasswordResetEmail({
  adminEmail,
  adminName,
  resetUrl,
}: {
  adminEmail: string
  adminName: string
  resetUrl: string
}) {
  const settings = await getEmailSettings()
  const companyName = settings.companyName || 'ViTransfer'
  const brand = getEmailBrand(settings.accentColor)
  const brandingLogoUrl = buildBrandingLogoUrl(settings)

  const locale = settings.language || 'en'
  const emailMessages = await loadEmailMessages(locale)

  const template = await getEmailTemplate('PASSWORD_RESET', locale)

  const placeholderValues: Record<string, string> = {
    '{{RECIPIENT_NAME}}': adminName,
    '{{RESET_URL}}': resetUrl,
    '{{COMPANY_NAME}}': companyName,
    '{{EXPIRY_TIME}}': '30 minutes',
  }

  const subject = renderSubject(template.subject, placeholderValues)

  const bodyContent = processTemplateContent(template.bodyContent, placeholderValues, brand, brandingLogoUrl)

  const shellTitle = emailMessages.passwordReset?.title || 'Password Reset'
  const shellSubtitle = emailMessages.passwordReset?.subtitle || 'Reset your admin account password'
  const footerNote = (emailMessages.common?.automatedSecurityMessage || 'This is an automated security message from {{COMPANY_NAME}}').replace('{{COMPANY_NAME}}', companyName)
  const html = renderEmailShell({
    companyName,
    title: shellTitle,
    subtitle: shellSubtitle,
    preheader: shellTitle,
    brand,
    brandingLogoUrl,
    emailHeaderStyle: settings.emailHeaderStyle as EmailHeaderStyle,
    bodyContent,
    footerNote,
  })

  return sendEmail({
    to: adminEmail,
    subject,
    html,
  })
}

/** Email template: Due date reminder (to admins) */
export async function sendDueDateReminderEmail({
  adminEmails,
  projectTitle,
  dueDate,
  reminderType,
}: {
  adminEmails: string[]
  projectTitle: string
  dueDate: string
  reminderType: string
}) {
  const settings = await getEmailSettings()
  const companyName = settings.companyName || 'ViTransfer'
  const brand = getEmailBrand(settings.accentColor)
  const brandingLogoUrl = buildBrandingLogoUrl(settings)

  const locale = settings.language || 'en'
  const emailMessages = await loadEmailMessages(locale)

  const template = await getEmailTemplate('DUE_DATE_REMINDER', locale)

  const adminUrl = settings.appDomain ? `${settings.appDomain}/admin` : ''

  const placeholderValues: Record<string, string> = {
    '{{RECIPIENT_NAME}}': 'Admin',
    '{{PROJECT_TITLE}}': projectTitle,
    '{{DUE_DATE}}': dueDate,
    '{{REMINDER_TYPE}}': reminderType,
    '{{ADMIN_URL}}': adminUrl,
    '{{COMPANY_NAME}}': companyName,
  }

  const subject = renderSubject(template.subject, placeholderValues)

  const bodyContent = processTemplateContent(template.bodyContent, placeholderValues, brand, brandingLogoUrl)

  const shellTitle = emailMessages.dueDateReminder?.title || 'Deadline Reminder'
  const html = renderEmailShell({
    companyName,
    title: shellTitle,
    subtitle: `${projectTitle} is due ${reminderType}`,
    preheader: `${projectTitle} is due ${reminderType}`,
    brand,
    brandingLogoUrl,
    emailHeaderStyle: settings.emailHeaderStyle as EmailHeaderStyle,
    bodyContent,
  })

  // Send to all admin emails
  const promises = adminEmails.map(email =>
    sendEmail({
      to: email,
      subject,
      html,
    })
  )

  const results = await Promise.allSettled(promises)
  // sendEmail resolves with success: false rather than rejecting
  const successCount = results.filter(r => r.status === 'fulfilled' && r.value.success).length

  return {
    success: successCount > 0,
    message: `Sent to ${successCount}/${adminEmails.length} admins`
  }
}

/**
 * Test SMTP connection and send a test email
 */
export async function testEmailConnection(testEmail: string, customConfig?: any) {
  try {
    const settings = customConfig || await getEmailSettings()
    const transporter = await createTransporter(customConfig)
    const brand = getEmailBrand(settings.accentColor)
    const brandingLogoUrl = buildBrandingLogoUrl(settings)
    const locale = settings.language || 'en'
    const emailMessages = await loadEmailMessages(locale).catch(() => null)
    const smtpTestMessages = emailMessages?.smtpTest || {}

    await transporter.verify()

    const html = renderEmailShell({
      companyName: settings.companyName || 'ViTransfer',
      title: smtpTestMessages.title || 'SMTP Test Succeeded',
      subtitle: smtpTestMessages.subtitle || 'Email sending is working',
      preheader: smtpTestMessages.preheader || 'SMTP configuration is working',
      brand,
      brandingLogoUrl,
      emailHeaderStyle: settings.emailHeaderStyle as EmailHeaderStyle,
      bodyContent: `
        <p style="font-size:15px; color:${brand.textSubtle}; line-height:1.6; margin:0 0 12px;">
          ${smtpTestMessages.bodyIntro || 'Your SMTP configuration is working. Details below for your records.'}
        </p>
        <div style="border:1px solid ${brand.border}; border-radius:10px; padding:14px 16px; background:${brand.surfaceAlt};">
          <div style="font-size:12px; letter-spacing:0.12em; text-transform:uppercase; color:${brand.muted}; margin-bottom:8px; font-weight:700;">${smtpTestMessages.connectionDetails || 'Connection details'}</div>
          <div style="font-size:14px; color:${brand.text}; line-height:1.6;">
            <div><strong>${smtpTestMessages.serverLabel || 'Server'}:</strong> ${escapeHtml(String(settings.smtpServer ?? ''))}</div>
            <div><strong>${smtpTestMessages.portLabel || 'Port'}:</strong> ${escapeHtml(String(settings.smtpPort ?? ''))}</div>
            <div><strong>${smtpTestMessages.securityLabel || 'Security'}:</strong> ${escapeHtml(String(settings.smtpSecure || 'STARTTLS'))}</div>
            <div><strong>${smtpTestMessages.fromLabel || 'From'}:</strong> ${escapeHtml(String(settings.smtpFromAddress ?? ''))}</div>
          </div>
        </div>
      `,
    })

    if (customConfig) {
      await transporter.sendMail({
        from: settings.smtpFromAddress,
        to: testEmail,
        subject: smtpTestMessages.subject || 'Test Email - SMTP Configuration Working',
        html,
      })
    } else {
      const result = await sendEmail({
        to: testEmail,
        subject: smtpTestMessages.subject || 'Test Email - SMTP Configuration Working',
        html,
      })
      if (!result.success) {
        throw new Error(result.error || 'Failed to send test email')
      }
    }

    return { success: true, message: smtpTestMessages.success || 'Test email sent successfully!' }
  } catch (error) {
    logError('Email test failed:', error)
    throw error
  }
}

/**
 * Email: Notify admins when a client uploads files via reverse share
 */
export async function sendAdminClientUploadEmail({
  adminEmails,
  uploaderName,
  uploaderEmail,
  projectTitle,
  projectId,
  fileNames,
}: {
  adminEmails: string[]
  uploaderName: string
  uploaderEmail?: string | null
  projectTitle: string
  projectId: string
  fileNames: string[]
}) {
  const settings = await getEmailSettings()
  const companyName = settings.companyName || 'ViTransfer'
  const appDomain = settings.appDomain
  const brand = getEmailBrand(settings.accentColor)
  const brandingLogoUrl = buildBrandingLogoUrl(settings)

  if (!appDomain) {
    throw new Error('App domain not configured.')
  }

  const locale = settings.language || 'en'
  const emailMessages = await loadEmailMessages(locale)
  const uploadMsg = emailMessages.adminClientUpload || {}

  const template = await getEmailTemplate('ADMIN_CLIENT_UPLOAD', locale)

  const fileListHtml = fileNames.length > 0 ? `
    <div style="background:${brand.surfaceAlt}; border:1px solid ${brand.border}; border-radius:10px; padding:16px; margin-bottom:24px;">
      <div style="font-size:12px; font-weight:700; color:${brand.muted}; margin-bottom:12px; text-transform:uppercase; letter-spacing:0.12em;">${uploadMsg.filesLabel || 'Uploaded Files'}</div>
      ${fileNames.map(name => `
        <div style="font-size:15px; color:${brand.textSubtle}; padding:4px 0;">
          • ${escapeHtml(name)}
        </div>
      `).join('')}
    </div>
  ` : ''

  const adminUrl = `${appDomain}/login?returnUrl=${encodeURIComponent(`/admin/projects/${projectId}`)}`

  const placeholderValues: Record<string, string> = {
    '{{RECIPIENT_NAME}}': 'Admin',
    '{{UPLOADER_NAME}}': uploaderName,
    '{{UPLOADER_EMAIL}}': uploaderEmail || '',
    '{{PROJECT_TITLE}}': projectTitle,
    '{{FILE_COUNT}}': String(fileNames.length),
    '{{FILE_LIST}}': fileListHtml,
    '{{ADMIN_URL}}': adminUrl,
    '{{COMPANY_NAME}}': companyName,
  }

  const subject = renderSubject(template.subject, placeholderValues)
  const bodyContent = processTemplateContent(template.bodyContent, placeholderValues, brand, brandingLogoUrl)

  const html = renderEmailShell({
    companyName,
    title: uploadMsg.title || 'New Client Upload',
    subtitle: `${uploaderName} — ${projectTitle}`,
    preheader: `${uploaderName} uploaded ${fileNames.length} file(s) to ${projectTitle}`,
    brand,
    brandingLogoUrl,
    emailHeaderStyle: settings.emailHeaderStyle as EmailHeaderStyle,
    bodyContent,
  })

  const promises = adminEmails.map(email =>
    sendEmail({ to: email, subject, html })
  )

  const results = await Promise.allSettled(promises)
  // sendEmail resolves with success: false rather than rejecting
  const successCount = results.filter(r => r.status === 'fulfilled' && r.value.success).length

  return {
    success: successCount > 0,
    message: `Sent to ${successCount}/${adminEmails.length} admins`,
  }
}
