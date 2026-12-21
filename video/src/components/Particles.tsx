import React, { useLayoutEffect, useRef } from 'react'
import { Easing, interpolate, random, useCurrentFrame } from 'remotion'

type Shape = { kind: 'text'; text: string } | { kind: 'image'; img: HTMLImageElement | null }
type Dot = { x: number; y: number; b: number; k: number }

const cache = new Map<string, Dot[]>()

function sample(shape: Shape, w: number, h: number, gap: number): Dot[] {
  const key = `${shape.kind === 'text' ? shape.text : 'mark'}|${w}|${h}|${gap}`
  const hit = cache.get(key)
  if (hit) return hit
  const off = document.createElement('canvas')
  off.width = w
  off.height = h
  const o = off.getContext('2d', { willReadFrequently: true })!
  if (shape.kind === 'text') {
    let size = h * 0.86
    o.font = `${size}px 'Instrument Serif'`
    while (o.measureText(shape.text).width > w * 0.97 && size > 20) {
      size -= 2
      o.font = `${size}px 'Instrument Serif'`
    }
    o.fillStyle = '#fff'
    o.textAlign = 'center'
    o.textBaseline = 'middle'
    o.fillText(shape.text, w / 2, h * 0.53)
  } else {
    if (!shape.img) return []
    const side = Math.min(w, h)
    o.drawImage(shape.img, (w - side) / 2, (h - side) / 2, side, side)
  }
  const data = o.getImageData(0, 0, w, h).data
  const dots: Dot[] = []
  for (let y = 0; y < h; y += gap) {
    for (let x = 0; x < w; x += gap) {
      const i = (y * w + x) * 4
      const b = (data[i + 3] / 255) * (data[i] / 255)
      if (b > 0.12) dots.push({ x, y, b, k: dots.length })
    }
  }
  cache.set(key, dots)
  return dots
}

/** The site's hero effect (web/components/fx/particle-title.tsx), driven by the frame number. */
export const Particles: React.FC<{
  shape: Shape
  width: number
  height: number
  gap?: number
  dot?: number
  /** Changes once fonts and images are ready, so the shape is sampled again. */
  ready: boolean
  assembleFrames?: number
}> = ({ shape, width, height, gap = 7, dot = 4.2, ready, assembleFrames = 34 }) => {
  const ref = useRef<HTMLCanvasElement>(null)
  const frame = useCurrentFrame()
  useLayoutEffect(() => {
    const ctx = ref.current?.getContext('2d')
    if (!ctx || !ready) return
    ctx.clearRect(0, 0, width, height)
    ctx.fillStyle = '#fff'
    for (const p of sample(shape, width, height, gap)) {
      const late = random(`d${p.k}`) * 0.45
      const t = interpolate(frame / assembleFrames, [late, late + 0.55], [0, 1], {
        extrapolateLeft: 'clamp',
        extrapolateRight: 'clamp',
        easing: Easing.out(Easing.cubic),
      })
      const x = random(`x${p.k}`) * width
      const y = random(`y${p.k}`) * height * 1.6 - height * 0.3
      const flicker = 0.82 + 0.18 * Math.sin(frame / 7 + p.k * 1.7)
      ctx.globalAlpha = p.b * flicker * (0.25 + 0.75 * t)
      ctx.fillRect(x + (p.x - x) * t, y + (p.y - y) * t, dot, dot)
    }
    ctx.globalAlpha = 1
  })
  return (
    <canvas
      ref={ref}
      width={width}
      height={height}
      style={{ width, height, filter: 'drop-shadow(0 0 14px rgba(255,255,255,0.45))' }}
    />
  )
}
