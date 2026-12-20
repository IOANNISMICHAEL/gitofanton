import React, { useState } from 'react'
import { Easing, Img, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion'
import { COLORS, FONTS, MILESTONE_TEXT, fmtNumber, splitRepoName } from '../theme'
import type { DraftItem } from '../types'
import { Sparkline } from './Sparkline'

type AvatarProps = {
  src: string | null | undefined
  name: string
  size: number
  isAppIcon?: boolean
}

export const RepoAvatar: React.FC<AvatarProps> = ({ src, name, size, isAppIcon = false }) => {
  const [failed, setFailed] = useState(false)
  const { repo } = splitRepoName(name)
  const initials = (repo || name).slice(0, 2).toUpperCase()
  const radius = isAppIcon ? Math.round(size * 0.24) : Math.round(size * 0.2)

  if (src && !failed) {
    return (
      <div
        style={{
          width: size,
          height: size,
          borderRadius: radius,
          overflow: 'hidden',
          border: `1px solid ${COLORS.borderStrong}`,
          backgroundColor: COLORS.surfaceRaised,
          flexShrink: 0,
        }}
      >
        <Img
          src={src}
          onError={() => setFailed(true)}
          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
        />
      </div>
    )
  }

  return (
    <div
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        border: `1px solid ${COLORS.borderStrong}`,
        backgroundColor: COLORS.surfaceRaised,
        color: COLORS.fg,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontFamily: FONTS.mono,
        fontWeight: 700,
        fontSize: Math.round(size * 0.36),
        flexShrink: 0,
      }}
    >
      {initials}
    </div>
  )
}

type RankBadgeProps = {
  rank: number | null
  label?: string
}

/** Two-tone rank badge matching worker/src/badge.ts dark theme. */
export const RankBadge: React.FC<RankBadgeProps> = ({ rank, label = 'Git of Anton' }) => (
  <div
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      borderRadius: 8,
      overflow: 'hidden',
      fontFamily: FONTS.mono,
      fontSize: 22,
      fontWeight: 600,
      lineHeight: 1,
    }}
  >
    <span style={{ backgroundColor: COLORS.badgeLeft, color: '#ffffff', padding: '10px 16px' }}>
      {label}
    </span>
    <span style={{ backgroundColor: COLORS.badgeRight, color: '#ffffff', padding: '10px 16px' }}>
      {rank !== null ? `#${rank}` : 'NEW'}
    </span>
  </div>
)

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

type SpotlightCardProps = {
  item: DraftItem
  startFrame?: number
  rankLabel?: string
}

/** Full-screen spotlight card for Hidden Gem, New App, and Category Leader. */
export const SpotlightCard: React.FC<SpotlightCardProps> = ({ item, startFrame = 0, rankLabel }) => {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  const local = Math.max(0, frame - startFrame)

  const enter = spring({ frame: local, fps, config: { damping: 18, stiffness: 120 } })
  const translateY = interpolate(enter, [0, 1], [48, 0])
  const opacity = interpolate(local, [0, 14], [0, 1], { extrapolateRight: 'clamp' })
  const { owner, repo } = splitRepoName(item.name)

  return (
    <div
      style={{
        opacity,
        transform: `translateY(${translateY}px)`,
        backgroundColor: COLORS.surface,
        border: `1px solid ${COLORS.border}`,
        borderRadius: 20,
        padding: '48px 44px',
        display: 'flex',
        flexDirection: 'column',
        gap: 36,
      }}
    >
      {/* Header row: avatar/icon + rank badge */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 24 }}>
        <RepoAvatar
          src={item.icon ?? item.avatar}
          name={item.name}
          size={112}
          isAppIcon={Boolean(item.icon)}
        />
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 12 }}>
          <RankBadge rank={item.rank} label={rankLabel ?? 'Git of Anton'} />
          {item.milestones && item.milestones.length > 0 ? (
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 18,
                color: COLORS.badgeRight,
                backgroundColor: COLORS.badgeBgSoft,
                border: `1px solid ${COLORS.badgeBorderSoft}`,
                padding: '6px 14px',
                borderRadius: 6,
                letterSpacing: '0.08em',
              }}
            >
              {MILESTONE_TEXT[item.milestones[0]]}
            </span>
          ) : null}
        </div>
      </div>

      {/* Repo name + description */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {owner ? (
          <div style={{ fontFamily: FONTS.mono, fontSize: 28, color: COLORS.muted }}>{owner} /</div>
        ) : null}
        <div
          style={{
            fontFamily: FONTS.sans,
            fontWeight: 700,
            fontSize: repo.length > 20 ? 52 : 66,
            lineHeight: 1.08,
            color: COLORS.fg,
            wordBreak: 'break-word',
          }}
        >
          {repo}
        </div>
        {item.untrusted_description ? (
          <div
            style={{
              fontFamily: FONTS.sans,
              fontSize: 30,
              lineHeight: 1.38,
              color: COLORS.muted,
              marginTop: 6,
            }}
          >
            {item.untrusted_description}
          </div>
        ) : null}
      </div>

      {/* Metrics row: stars + weekly gain */}
      <div
        style={{
          display: 'flex',
          gap: 32,
          paddingTop: 28,
          paddingBottom: 28,
          borderTop: `1px solid ${COLORS.border}`,
          borderBottom: `1px solid ${COLORS.border}`,
        }}
      >
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 18,
              letterSpacing: '0.14em',
              color: COLORS.dim,
              textTransform: 'uppercase',
            }}
          >
            TOTAL STARS
          </span>
          <div style={{ fontFamily: FONTS.display, fontSize: 64, lineHeight: 1, color: COLORS.fg }}>
            <AnimatedCounter value={item.stars} startFrame={startFrame + 8} durationFrames={42} />
          </div>
        </div>

        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            borderLeft: `1px solid ${COLORS.border}`,
            paddingLeft: 32,
          }}
        >
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 18,
              letterSpacing: '0.14em',
              color: COLORS.dim,
              textTransform: 'uppercase',
            }}
          >
            THIS WEEK
          </span>
          <div style={{ fontFamily: FONTS.display, fontSize: 64, lineHeight: 1, color: COLORS.badgeRight }}>
            <AnimatedCounter value={item.gain} startFrame={startFrame + 14} durationFrames={38} prefix="+" />
          </div>
        </div>
      </div>

      {/* Metadata pills (language / platforms / release tag) */}
      {(item.language || (item.platforms && item.platforms.length > 0) || item.tag) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
          {item.language ? (
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 22,
                color: COLORS.fg,
                backgroundColor: COLORS.surfaceRaised,
                border: `1px solid ${COLORS.borderStrong}`,
                padding: '8px 18px',
                borderRadius: 8,
              }}
            >
              {item.language}
            </span>
          ) : null}
          {item.platforms?.map((p) => (
            <span
              key={p}
              style={{
                fontFamily: FONTS.mono,
                fontSize: 22,
                color: COLORS.fg,
                backgroundColor: COLORS.surfaceRaised,
                border: `1px solid ${COLORS.borderStrong}`,
                padding: '8px 18px',
                borderRadius: 8,
                textTransform: 'uppercase',
              }}
            >
              {p}
            </span>
          ))}
          {item.tag ? (
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 22,
                color: COLORS.muted,
                border: `1px solid ${COLORS.border}`,
                padding: '8px 18px',
                borderRadius: 8,
              }}
            >
              {item.tag}
            </span>
          ) : null}
        </div>
      )}

      {/* Optional 30-day sparkline */}
      {item.sparkline && item.sparkline.length >= 2 ? (
        <div style={{ paddingTop: 8 }}>
          <Sparkline points={item.sparkline} width={784} height={210} startFrame={startFrame + 24} durationFrames={50} />
        </div>
      ) : null}
    </div>
  )
}

type CompactRowProps = {
  item: DraftItem
  index: number
  startFrame: number
  highlight?: boolean
}

/** Row card used in 5-item countdown / recap compositions. */
export const CompactItemRow: React.FC<CompactRowProps> = ({ item, startFrame, highlight = false }) => {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  const local = Math.max(0, frame - startFrame)
  const enter = spring({ frame: local, fps, config: { damping: 18, stiffness: 130 } })
  const translateX = interpolate(enter, [0, 1], [-48, 0])
  const opacity = interpolate(local, [0, 10], [0, 1], { extrapolateRight: 'clamp' })
  const { owner, repo } = splitRepoName(item.name)

  return (
    <div
      style={{
        opacity,
        transform: `translateX(${translateX}px)`,
        backgroundColor: highlight ? COLORS.surfaceRaised : COLORS.surface,
        border: `1px solid ${highlight ? COLORS.borderStrong : COLORS.border}`,
        borderRadius: 16,
        padding: '24px 28px',
        display: 'flex',
        alignItems: 'center',
        gap: 22,
      }}
    >
      <div
        style={{
          width: 58,
          height: 58,
          borderRadius: 12,
          backgroundColor: item.rank !== null && item.rank <= 3 ? COLORS.badgeRight : COLORS.badgeLeft,
          color: '#ffffff',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontFamily: FONTS.mono,
          fontWeight: 700,
          fontSize: item.rank !== null ? 26 : 16,
          flexShrink: 0,
        }}
      >
        {item.rank !== null ? `#${item.rank}` : 'NEW'}
      </div>

      <RepoAvatar src={item.icon ?? item.avatar} name={item.name} size={64} isAppIcon={Boolean(item.icon)} />

      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
        {owner ? (
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 19,
              color: COLORS.muted,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {owner}
          </span>
        ) : null}
        <span
          style={{
            fontFamily: FONTS.sans,
            fontWeight: 700,
            fontSize: 32,
            color: COLORS.fg,
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {repo}
        </span>
      </div>

      <div style={{ textAlign: 'right', flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 4 }}>
        <span style={{ fontFamily: FONTS.mono, fontWeight: 700, fontSize: 28, color: COLORS.fg }}>
          <AnimatedCounter value={item.stars} startFrame={startFrame + 4} durationFrames={28} /> ★
        </span>
        <span style={{ fontFamily: FONTS.mono, fontWeight: 600, fontSize: 22, color: COLORS.badgeRight }}>
          <AnimatedCounter value={item.gain} startFrame={startFrame + 8} durationFrames={26} prefix="+" suffix="/wk" />
        </span>
      </div>
    </div>
  )
}
