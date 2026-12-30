'use client'

import { cn } from '@/lib/utils'
import { useAppearance } from './AccentColorProvider'
import LogoMark from './LogoMark'

type BrandLogoProps = {
  size?: number // legacy square size
  height?: number // preferred height; width auto for custom SVGs
  maxWidth?: number | string // caps wide logos; defaults to 3x the height
  className?: string
  ariaHidden?: boolean
}

/**
 * Displays custom uploaded SVG logo when configured, otherwise falls back to LogoMark.
 */
function BrandLogo({ size = 64, height, maxWidth, className, ariaHidden = false }: BrandLogoProps) {
  const { hasCustomLogo } = useAppearance()
  const resolvedHeight = height || size
  const resolvedMaxWidth = typeof maxWidth === 'number' ? `${maxWidth}px` : maxWidth || `${resolvedHeight * 3}px`

  if (hasCustomLogo) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src="/api/branding/logo"
        alt="Company logo"
        height={resolvedHeight}
        // object-contain keeps the aspect ratio when maxWidth clamps a wide logo.
        style={{ height: `${resolvedHeight}px`, width: 'auto', maxWidth: resolvedMaxWidth, objectFit: 'contain' }}
        className={cn('shrink-0', className)}
        aria-hidden={ariaHidden}
      />
    )
  }

  return <LogoMark size={resolvedHeight} className={className} ariaHidden={ariaHidden} />
}

export default BrandLogo
