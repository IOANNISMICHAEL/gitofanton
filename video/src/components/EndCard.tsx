import React from 'react'
import { interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion'
import { COLORS, FONTS } from '../theme'
import type { DraftItem } from '../types'

type EndCardProps = {
  topItem?: DraftItem
  date: string
}

/** Final 3-second CTA card: "gitofanton.com — get your badge". */
export const EndCard: React.FC<EndCardProps> = ({ topItem, date }) => {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  const pop = spring({ frame, fps, config: { damping: 16, stiffness: 120 } })
  const scale = interpolate(pop, [0, 1], [0.92, 1])
  const opacity = interpolate(frame, [0, 12], [0, 1], { extrapolateRight: 'clamp' })

  return (
    <div
      style={{
        opacity,
        transform: `scale(${scale})`,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        gap: 36,
        padding: '0 24px',
      }}
    >
      <div
        style={{
          fontFamily: FONTS.display,
          fontSize: 96,
          lineHeight: 1.02,
          color: COLORS.fg,
          letterSpacing: '-0.02em',
        }}
      >
        gitofanton.com
      </div>

      <div
        style={{
          fontFamily: FONTS.sans,
          fontSize: 40,
          fontWeight: 500,
          color: COLORS.muted,
          lineHeight: 1.3,
        }}
      >
        gitofanton.com — get your badge
      </div>

      {/* Live-style README badge preview */}
      <div
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          borderRadius: 10,
          overflow: 'hidden',
          border: `1px solid ${COLORS.borderStrong}`,
          fontFamily: FONTS.mono,
          fontSize: 24,
          fontWeight: 600,
          marginTop: 8,
        }}
      >
        <span style={{ backgroundColor: COLORS.badgeLeft, color: '#ffffff', padding: '16px 24px' }}>
          Git of Anton
        </span>
        <span style={{ backgroundColor: COLORS.badgeRight, color: '#ffffff', padding: '16px 24px' }}>
          {topItem
            ? topItem.rank !== null
              ? `#${topItem.rank} ${topItem.name}`
              : topItem.name
            : 'Tracked on Git of Anton'}
        </span>
      </div>

      <div
        style={{
          fontFamily: FONTS.mono,
          fontSize: 22,
          color: COLORS.dim,
          marginTop: 12,
        }}
      >
        Updated every 4 hours · {date}
      </div>
    </div>
  )
}
