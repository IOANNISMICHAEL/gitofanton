import React from 'react'
import { Sequence, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion'
import { EndCard } from '../components/EndCard'
import { FrameChrome } from '../components/FrameChrome'
import { SpotlightCard } from '../components/ItemCard'
import { COLORS, FONTS, FORMAT_KICKER } from '../theme'
import type { VideoProps } from '../types'

const IntroSlide: React.FC<{ title: string; subtitle?: string; kicker: string }> = ({ title, subtitle, kicker }) => {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  const enter = spring({ frame, fps, config: { damping: 16, stiffness: 110 } })
  const y = interpolate(enter, [0, 1], [40, 0])
  const opacity = interpolate(frame, [0, 12, 58, 70], [0, 1, 1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  })

  return (
    <div
      style={{
        opacity,
        transform: `translateY(${y}px)`,
        display: 'flex',
        flexDirection: 'column',
        gap: 28,
      }}
    >
      <span
        style={{
          fontFamily: FONTS.mono,
          fontSize: 24,
          letterSpacing: '0.2em',
          color: COLORS.badgeRight,
          textTransform: 'uppercase',
        }}
      >
        {kicker}
      </span>
      <h1
        style={{
          margin: 0,
          fontFamily: FONTS.display,
          fontSize: 108,
          lineHeight: 1.02,
          fontWeight: 400,
          color: COLORS.fg,
        }}
      >
        {title}
      </h1>
      {subtitle ? (
        <p style={{ margin: 0, fontFamily: FONTS.sans, fontSize: 34, color: COLORS.muted }}>{subtitle}</p>
      ) : null}
    </div>
  )
}

/** 15-second (450 frames @ 30fps) vertical spotlight composition for Hidden Gem, New App, and Category Leader. */
export const SpotlightVideo: React.FC<VideoProps> = ({ draft }) => {
  const kicker = FORMAT_KICKER[draft.format]
  const item = draft.items[0]
  const rankLabel =
    draft.format === 'hidden-gem'
      ? 'Hidden Gem'
      : draft.format === 'new-app'
        ? 'Open-Source App'
        : draft.categoryLabel ?? 'Category Leader'

  return (
    <FrameChrome kicker={kicker} date={draft.date}>
      <Sequence from={0} durationInFrames={70}>
        <div style={{ flex: 1, display: 'flex', alignItems: 'center' }}>
          <IntroSlide title={draft.title} subtitle={draft.subtitle} kicker={kicker} />
        </div>
      </Sequence>

      <Sequence from={65} durationInFrames={295}>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
          {item ? <SpotlightCard item={item} startFrame={0} rankLabel={rankLabel} /> : null}
        </div>
      </Sequence>

      <Sequence from={360} durationInFrames={90}>
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <EndCard topItem={item} date={draft.date} />
        </div>
      </Sequence>
    </FrameChrome>
  )
}
