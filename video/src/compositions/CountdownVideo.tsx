import React from 'react'
import { Sequence, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion'
import { AudioLayer } from '../components/AudioLayer'
import { EndCard } from '../components/EndCard'
import { FrameChrome } from '../components/FrameChrome'
import { AnimatedCounter, CompactItemRow, RankBadge } from '../components/ItemCard'
import { Sparkline } from '../components/Sparkline'
import { COLORS, FONTS, FORMAT_KICKER, fmtNumber } from '../theme'
import { END_CARD_FRAMES, type VideoProps } from '../types'

const ListIntro: React.FC<{ title: string; subtitle?: string; kicker: string; starsToday?: number; totalGain: number }> = ({
  title,
  subtitle,
  kicker,
  starsToday,
  totalGain,
}) => {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  const enter = spring({ frame, fps, config: { damping: 16, stiffness: 110 } })
  const y = interpolate(enter, [0, 1], [44, 0])
  const opacity = interpolate(frame, [0, 12, 58, 70], [0, 1, 1, 0], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  })

  return (
    <div style={{ opacity, transform: `translateY(${y}px)`, display: 'flex', flexDirection: 'column', gap: 28 }}>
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
          fontSize: 102,
          lineHeight: 1.03,
          fontWeight: 400,
          color: COLORS.fg,
        }}
      >
        {title}
      </h1>
      {subtitle ? (
        <p style={{ margin: 0, fontFamily: FONTS.sans, fontSize: 34, color: COLORS.muted }}>{subtitle}</p>
      ) : null}
      <div
        style={{
          display: 'flex',
          gap: 24,
          marginTop: 18,
          paddingTop: 28,
          borderTop: `1px solid ${COLORS.border}`,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ fontFamily: FONTS.mono, fontSize: 18, color: COLORS.dim, letterSpacing: '0.14em' }}>
            COMBINED WEEKLY GAIN
          </span>
          <span style={{ fontFamily: FONTS.mono, fontWeight: 700, fontSize: 40, color: COLORS.badgeRight }}>
            +{fmtNumber(totalGain)} ★
          </span>
        </div>
        {starsToday && starsToday > 0 ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              borderLeft: `1px solid ${COLORS.border}`,
              paddingLeft: 24,
            }}
          >
            <span style={{ fontFamily: FONTS.mono, fontSize: 18, color: COLORS.dim, letterSpacing: '0.14em' }}>
              TRACKED TODAY
            </span>
            <span style={{ fontFamily: FONTS.mono, fontWeight: 700, fontSize: 40, color: COLORS.fg }}>
              {fmtNumber(starsToday)} ★
            </span>
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** Vertical countdown composition for Top 5 Trending, Biggest Climbers, Weekly Recap, New Entries (15–30s). */
export const CountdownVideo: React.FC<VideoProps> = ({
  draft,
  voiceoverFile,
  voiceoverDurationSec,
  musicFile,
}) => {
  const { durationInFrames } = useVideoConfig()
  const endCardStart = Math.max(180, durationInFrames - END_CARD_FRAMES)
  const boardDuration = Math.max(120, endCardStart - 65)
  const kicker = FORMAT_KICKER[draft.format]
  const items = draft.items.slice(0, 5)
  const top = items[0]
  const headlineItem = (draft.headline ? items.find((it) => it.name === draft.headline) : undefined) ?? top
  const totalGain = items.reduce((sum, it) => sum + it.gain, 0)
  // Reveal in countdown order (#5 -> #1) so #1 lands last with maximum punch.
  const revealCount = items.length

  return (
    <FrameChrome kicker={kicker} date={draft.date}>
      <AudioLayer
        voiceoverFile={voiceoverFile}
        voiceoverDurationSec={voiceoverDurationSec}
        musicFile={musicFile}
      />

      {/* Intro: 0..70 */}
      <Sequence from={0} durationInFrames={70}>
        <div style={{ flex: 1, display: 'flex', alignItems: 'center' }}>
          <ListIntro
            title={draft.title}
            subtitle={draft.subtitle}
            kicker={kicker}
            starsToday={draft.format === 'weekly-recap' ? draft.starsToday : undefined}
            totalGain={totalGain}
          />
        </div>
      </Sequence>

      {/* Main countdown board: 65..endCardStart */}
      <Sequence from={65} durationInFrames={boardDuration}>
        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            paddingTop: 28,
            paddingBottom: 24,
            gap: 24,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 16 }}>
            <h2
              style={{
                margin: 0,
                fontFamily: FONTS.display,
                fontSize: 58,
                fontWeight: 400,
                lineHeight: 1.05,
                color: COLORS.fg,
              }}
            >
              {draft.title}
            </h2>
            {headlineItem && headlineItem.rank !== null ? (
              <RankBadge rank={headlineItem.rank} label="Top Pick" />
            ) : null}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            {items.map((item, idx) => {
              // Bottom-up stagger: last item enters at frame 0, #1 enters last at frame (n-1)*24.
              const revealOrder = revealCount - 1 - idx
              const startFrame = revealOrder * 24
              return (
                <CompactItemRow
                  key={item.name}
                  item={item}
                  index={idx}
                  startFrame={startFrame}
                  highlight={item.name === headlineItem?.name}
                />
              )
            })}
          </div>

          {/* Leader 30-day sparkline panel when available; otherwise summary bar */}
          {headlineItem?.sparkline && headlineItem.sparkline.length >= 2 ? (
            <div
              style={{
                backgroundColor: COLORS.surface,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 16,
                padding: '24px 28px',
                display: 'flex',
                flexDirection: 'column',
                gap: 14,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontFamily: FONTS.mono, fontSize: 20, color: COLORS.muted }}>
                  {headlineItem.rank !== null ? `#${headlineItem.rank} ${headlineItem.name}` : headlineItem.name}
                </span>
                <span style={{ fontFamily: FONTS.mono, fontSize: 20, color: COLORS.badgeRight, fontWeight: 700 }}>
                  +<AnimatedCounter value={headlineItem.gain} startFrame={revealCount * 24} durationFrames={30} /> / week
                </span>
              </div>
              <Sparkline
                points={headlineItem.sparkline}
                width={820}
                height={150}
                startFrame={revealCount * 24 + 6}
                durationFrames={45}
                caption="30-day daily star momentum"
              />
            </div>
          ) : (
            <div
              style={{
                backgroundColor: COLORS.surface,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 16,
                padding: '24px 28px',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <span style={{ fontFamily: FONTS.mono, fontSize: 22, color: COLORS.muted }}>
                COMBINED 7-DAY GAIN
              </span>
              <span style={{ fontFamily: FONTS.mono, fontSize: 32, fontWeight: 700, color: COLORS.badgeRight }}>
                +<AnimatedCounter value={totalGain} startFrame={revealCount * 24} durationFrames={36} /> stars
              </span>
            </div>
          )}
        </div>
      </Sequence>

      {/* End card: last 3s */}
      <Sequence from={endCardStart} durationInFrames={END_CARD_FRAMES}>
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <EndCard topItem={headlineItem} date={draft.date} />
        </div>
      </Sequence>
    </FrameChrome>
  )
}
