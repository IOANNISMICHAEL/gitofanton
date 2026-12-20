import React from 'react'
import { Easing, interpolate, useCurrentFrame } from 'remotion'
import { COLORS, FONTS } from '../theme'

type SparklineProps = {
  points: number[]
  width?: number
  height?: number
  startFrame?: number
  durationFrames?: number
  caption?: string
}

/** 30-day star sparkline animated left-to-right, styled after worker/src/png.ts + og.ts. */
export const Sparkline: React.FC<SparklineProps> = ({
  points,
  width = 760,
  height = 220,
  startFrame = 0,
  durationFrames = 45,
  caption = 'stars gained a day · last 30 days',
}) => {
  const frame = useCurrentFrame()
  if (points.length < 2) return null

  const reveal = interpolate(frame, [startFrame, startFrame + durationFrames], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing: Easing.out(Easing.cubic),
  })

  const padX = 12
  const padY = 18
  const innerW = width - padX * 2
  const innerH = height - padY * 2

  const coords = points.map((v, i) => {
    const x = padX + (i / (points.length - 1)) * innerW
    const clamped = Math.max(0, Math.min(100, v))
    const y = padY + innerH - (clamped / 100) * innerH
    return [x, y] as const
  })

  const linePath = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
  const areaPath = `${linePath} L${coords[coords.length - 1][0].toFixed(1)},${(height - padY).toFixed(1)} L${coords[0][0].toFixed(1)},${(height - padY).toFixed(1)} Z`

  const clipId = `spark-clip-${width}-${height}-${startFrame}`
  const gradId = `spark-grad-${width}-${height}-${startFrame}`
  const lastIdx = Math.min(coords.length - 1, Math.max(0, Math.round(reveal * (coords.length - 1))))
  const [dotX, dotY] = coords[lastIdx]

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} style={{ overflow: 'visible' }}>
        <defs>
          <clipPath id={clipId}>
            <rect x={0} y={0} width={width * reveal} height={height} />
          </clipPath>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={COLORS.line} stopOpacity={0.22} />
            <stop offset="100%" stopColor={COLORS.line} stopOpacity={0.0} />
          </linearGradient>
        </defs>

        {/* Baseline gridlines */}
        <line x1={padX} y1={padY} x2={width - padX} y2={padY} stroke={COLORS.border} strokeWidth={1} strokeDasharray="4 6" />
        <line x1={padX} y1={height / 2} x2={width - padX} y2={height / 2} stroke={COLORS.border} strokeWidth={1} strokeDasharray="4 6" />
        <line x1={padX} y1={height - padY} x2={width - padX} y2={height - padY} stroke={COLORS.borderStrong} strokeWidth={1} />

        <g clipPath={`url(#${clipId})`}>
          <path d={areaPath} fill={`url(#${gradId})`} />
          <path d={linePath} fill="none" stroke={COLORS.line} strokeWidth={4} strokeLinecap="round" strokeLinejoin="round" />
        </g>

        {reveal > 0.05 && (
          <circle cx={dotX} cy={dotY} r={6} fill={COLORS.badgeRight} stroke={COLORS.bg} strokeWidth={3} />
        )}
      </svg>
      {caption ? (
        <span
          style={{
            fontFamily: FONTS.mono,
            fontSize: 20,
            color: COLORS.muted,
          }}
        >
          {caption}
        </span>
      ) : null}
    </div>
  )
}
