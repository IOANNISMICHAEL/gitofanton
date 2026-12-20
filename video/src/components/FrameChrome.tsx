import React, { useEffect, useState } from 'react'
import { AbsoluteFill, continueRender, delayRender, interpolate, useCurrentFrame, useVideoConfig } from 'remotion'
import { COLORS, FONTS } from '../theme'

type FrameChromeProps = {
  kicker: string
  date: string
  children: React.ReactNode
}

/** Shared 9:16 editorial frame matching web/public/og-base.png and worker/src/og.ts. */
export const FrameChrome: React.FC<FrameChromeProps> = ({ kicker, date, children }) => {
  const [fontsHandle] = useState(() =>
    typeof document !== 'undefined' && 'fonts' in document ? delayRender('Waiting for fonts') : null,
  )
  useEffect(() => {
    if (fontsHandle === null) return
    let done = false
    const finish = () => {
      if (done) return
      done = true
      continueRender(fontsHandle)
    }
    document.fonts.ready.then(finish, finish)
    return finish
  }, [fontsHandle])

  const frame = useCurrentFrame()
  const { durationInFrames } = useVideoConfig()
  const progress = interpolate(frame, [0, durationInFrames - 1], [0, 100], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  })

  return (
    <AbsoluteFill
      style={{
        backgroundColor: COLORS.bg,
        color: COLORS.fg,
        fontFamily: FONTS.sans,
        padding: 48,
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {/* Subtle outer hairline border matching og-base.png */}
      <div
        style={{
          flex: 1,
          border: `1px solid ${COLORS.border}`,
          display: 'flex',
          flexDirection: 'column',
          position: 'relative',
          overflow: 'hidden',
          padding: '56px 52px',
          background: `radial-gradient(ellipse 90% 40% at 50% 0%, rgba(236,235,231,0.045) 0%, rgba(9,10,13,0) 70%)`,
        }}
      >
        {/* Top bar */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            paddingBottom: 28,
            borderBottom: `1px solid ${COLORS.border}`,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <div
              style={{
                width: 10,
                height: 10,
                borderRadius: 999,
                backgroundColor: COLORS.badgeRight,
              }}
            />
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 22,
                letterSpacing: '0.18em',
                color: COLORS.muted,
                textTransform: 'uppercase',
              }}
            >
              {kicker}
            </span>
          </div>
          <span
            style={{
              fontFamily: FONTS.mono,
              fontSize: 22,
              color: COLORS.dim,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            {date}
          </span>
        </div>

        {/* Main stage */}
        <div
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            position: 'relative',
          }}
        >
          {children}
        </div>

        {/* Footer brand + progress bar */}
        <div style={{ paddingTop: 28, borderTop: `1px solid ${COLORS.border}` }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 16,
            }}
          >
            <span
              style={{
                fontFamily: FONTS.sans,
                fontWeight: 700,
                fontSize: 24,
                color: COLORS.muted,
              }}
            >
              gitofanton.com
            </span>
            <span
              style={{
                fontFamily: FONTS.mono,
                fontSize: 20,
                color: COLORS.dim,
              }}
            >
              LIVE GITHUB DATA
            </span>
          </div>
          <div
            style={{
              height: 4,
              width: '100%',
              backgroundColor: COLORS.border,
              borderRadius: 2,
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                height: '100%',
                width: `${progress}%`,
                backgroundColor: COLORS.fg,
              }}
            />
          </div>
        </div>
      </div>
    </AbsoluteFill>
  )
}
