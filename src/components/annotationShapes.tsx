import { Shape } from '@/types/annotations'

export interface VideoRect {
  offsetX: number
  offsetY: number
  width: number
  height: number
}

/**
 * Calculate the rendered video area within an object-contain container.
 * This determines where the actual video pixels are displayed.
 */
export function getVideoRect(video: HTMLVideoElement, container: HTMLDivElement): VideoRect | null {
  const videoWidth = video.videoWidth
  const videoHeight = video.videoHeight
  if (!videoWidth || !videoHeight) return null

  const containerWidth = container.clientWidth
  const containerHeight = container.clientHeight
  if (!containerWidth || !containerHeight) return null

  const containerAspect = containerWidth / containerHeight
  const videoAspect = videoWidth / videoHeight

  let renderWidth: number
  let renderHeight: number
  let offsetX: number
  let offsetY: number

  if (videoAspect > containerAspect) {
    renderWidth = containerWidth
    renderHeight = renderWidth / videoAspect
    offsetX = 0
    offsetY = (containerHeight - renderHeight) / 2
  } else {
    renderHeight = containerHeight
    renderWidth = renderHeight * videoAspect
    offsetY = 0
    offsetX = (containerWidth - renderWidth) / 2
  }

  return { offsetX, offsetY, width: renderWidth, height: renderHeight }
}

export function renderShape(shape: Shape, renderWidth: number, renderHeight: number, key: string) {
  const sw = shape.strokeWidth * renderWidth
  const shapeOpacity = shape.opacity ?? 1

  if (shape.type === 'freehand') {
    if (shape.points.length < 2) return null
    const points = shape.points
      .map((p) => `${p.x * renderWidth},${p.y * renderHeight}`)
      .join(' ')
    return (
      <polyline
        key={key}
        points={points}
        fill="none"
        stroke={shape.color}
        strokeWidth={sw}
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity={shapeOpacity}
      />
    )
  }

  return null
}
