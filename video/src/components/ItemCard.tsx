import React from 'react'
import { Easing, interpolate, useCurrentFrame } from 'remotion'
import { fmtNumber } from '../theme'

type AnimatedCounterProps = {
  value: number
  startFrame: number
  durationFrames?: number
  prefix?: string
  suffix?: string
}

export const AnimatedCounter: React.FC<AnimatedCounterProps> = ({
  value,
  startFrame,
  durationFrames = 36,
  prefix = '',
  suffix = '',
}) => {
  const frame = useCurrentFrame()
  const progress = interpolate(frame, [startFrame, startFrame + durationFrames], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
    easing: Easing.out(Easing.cubic),
  })
  const current = Math.round(value * progress)
  return (
    <span style={{ fontVariantNumeric: 'tabular-nums' }}>
      {prefix}
      {fmtNumber(current)}
      {suffix}
    </span>
  )
}
