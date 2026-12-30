'use client'

import { useCallback, useRef, useState, useEffect } from 'react'
import { Shape, Point } from '@/types/annotations'
import { getVideoRect, renderShape, VideoRect } from './annotationShapes'

interface AnnotationCanvasProps {
  containerRef: React.RefObject<HTMLDivElement | null>
  videoRef: React.RefObject<HTMLVideoElement | null>
  shapes: Shape[]
  activeShape: Shape | null
  onStartShape: (point: Point) => void
  onUpdateShape: (point: Point) => void
  onFinishShape: () => void
}

export default function AnnotationCanvas({
  containerRef,
  videoRef,
  shapes,
  activeShape,
  onStartShape,
  onUpdateShape,
  onFinishShape,
}: AnnotationCanvasProps) {
  const isDrawing = useRef(false)
  const [rect, setRect] = useState<VideoRect | null>(null)
  const [fallbackSize, setFallbackSize] = useState<{ width: number; height: number } | null>(null)

  // Calculate video rect on mount and on resize
  useEffect(() => {
    const recalc = () => {
      const video = videoRef.current
      const container = containerRef.current
      if (!container) return

      const nextFallbackSize = {
        width: container.clientWidth,
        height: container.clientHeight,
      }
      setFallbackSize(
        nextFallbackSize.width && nextFallbackSize.height ? nextFallbackSize : null
      )

      if (!video) {
        setRect(null)
        return
      }

      const r = getVideoRect(video, container)
      setRect(r)
    }

    // Initial calc
    recalc()

    // Recalc on resize
    const container = containerRef.current
    if (!container) return

    const observer = new ResizeObserver(recalc)
    observer.observe(container)

    // Also listen for video metadata in case it loads after mount
    const video = videoRef.current
    if (video) {
      video.addEventListener('loadedmetadata', recalc)
    }

    return () => {
      observer.disconnect()
      if (video) {
        video.removeEventListener('loadedmetadata', recalc)
      }
    }
  }, [videoRef, containerRef])

  const renderWidth = rect?.width || 0
  const renderHeight = rect?.height || 0
  const offsetX = rect?.offsetX || 0
  const offsetY = rect?.offsetY || 0

  const getPoint = useCallback(
    (clientX: number, clientY: number, svgElement: SVGSVGElement): Point => {
      const svgRect = svgElement.getBoundingClientRect()
      const x = (clientX - svgRect.left) / svgRect.width
      const y = (clientY - svgRect.top) / svgRect.height
      return {
        x: Math.max(0, Math.min(1, x)),
        y: Math.max(0, Math.min(1, y)),
      }
    },
    []
  )

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      e.preventDefault()
      e.stopPropagation()
      const svg = e.currentTarget
      svg.setPointerCapture(e.pointerId)
      isDrawing.current = true
      const point = getPoint(e.clientX, e.clientY, svg)
      onStartShape(point)
    },
    [getPoint, onStartShape]
  )

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      if (!isDrawing.current) return
      e.preventDefault()
      const point = getPoint(e.clientX, e.clientY, e.currentTarget)
      onUpdateShape(point)
    },
    [getPoint, onUpdateShape]
  )

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      if (!isDrawing.current) return
      e.preventDefault()
      isDrawing.current = false
      e.currentTarget.releasePointerCapture(e.pointerId)
      onFinishShape()
    },
    [onFinishShape]
  )

  if (!renderWidth || !renderHeight) {
    // Fallback: cover the full container so user can at least draw
    const w = fallbackSize?.width || 0
    const h = fallbackSize?.height || 0
    if (!w || !h) return null

    return (
      <svg
        className="absolute inset-0 z-20 cursor-crosshair"
        style={{ width: w, height: h, touchAction: 'none' }}
        viewBox={`0 0 ${w} ${h}`}
        xmlns="http://www.w3.org/2000/svg"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      >
        <rect width={w} height={h} fill="rgba(0,0,0,0.05)" />
        {shapes.map((shape, i) =>
          renderShape(shape, w, h, `existing-${shape.id}-${i}`)
        )}
        {activeShape && renderShape(activeShape, w, h, 'active-drawing')}
      </svg>
    )
  }

  return (
    <svg
      className="absolute z-20 cursor-crosshair"
      style={{
        left: offsetX,
        top: offsetY,
        width: renderWidth,
        height: renderHeight,
        touchAction: 'none',
      }}
      viewBox={`0 0 ${renderWidth} ${renderHeight}`}
      xmlns="http://www.w3.org/2000/svg"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
    >
      {/* Subtle scrim to show drawing area is active */}
      <rect width={renderWidth} height={renderHeight} fill="rgba(0,0,0,0.05)" />

      {/* Existing shapes */}
      {shapes.map((shape, i) =>
        renderShape(shape, renderWidth, renderHeight, `existing-${shape.id}-${i}`)
      )}

      {/* Currently drawing shape */}
      {activeShape &&
        renderShape(activeShape, renderWidth, renderHeight, 'active-drawing')}
    </svg>
  )
}
