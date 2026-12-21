import React, { useEffect, useState } from 'react'
import { AbsoluteFill, Img, continueRender, delayRender, staticFile } from 'remotion'
import { MARK_SRC } from '../brand'
import type { RepoCoverProps } from '../repo'
import { FONTS } from '../theme'

// Same dark palette as RepoVideo: black, bone white and grey only.
const INK = { bg: '#020203', card: '#08090b', fg: '#edebe6', muted: '#a09e98', dim: '#5d5c58' } as const
const HAIRLINE = '0 0 0 2px rgba(255,255,255,0.34), 0 0 60px -6px rgba(255,255,255,0.34), 0 50px 140px rgba(0,0,0,0.9)'
const TEXT_GLOW = '0 0 46px rgba(255,255,255,0.38), 0 0 4px rgba(255,255,255,0.45)'
const SIDE = 64

const CoverFrame: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const corner = (pos: React.CSSProperties, edges: string[]) => (
    <div
      style={{
        position: 'absolute',
        width: 44,
        height: 44,
        ...pos,
        ...Object.fromEntries(edges.map((e) => [`border${e}`, `4px solid ${INK.fg}`])),
      }}
    />
  )
  return (
    <div style={{ position: 'relative', width: '100%' }}>
      <div
        style={{
          borderRadius: 14,
          overflow: 'hidden',
          backgroundColor: INK.card,
          boxShadow: HAIRLINE,
          position: 'relative',
        }}
      >
        {children}
      </div>
      <svg style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', overflow: 'visible' }}>
        <rect
          width="100%"
          height="100%"
          rx={14}
          fill="none"
          stroke="#fff"
          strokeWidth={3}
          opacity={0.35}
          style={{ filter: 'drop-shadow(0 0 10px rgba(255,255,255,0.6))' }}
        />
      </svg>
      {corner({ top: -22, left: -22 }, ['Top', 'Left'])}
      {corner({ top: -22, right: -22 }, ['Top', 'Right'])}
      {corner({ bottom: -22, left: -22 }, ['Bottom', 'Left'])}
      {corner({ bottom: -22, right: -22 }, ['Bottom', 'Right'])}
    </div>
  )
}

/** 1080x1920 Reel cover still: tool name, repo image in the browser frame, tag line, gitofanton.com. */
export const RepoCover: React.FC<RepoCoverProps> = ({ name, tool, tagline, imageFile }) => {
  const [handle] = useState(() => delayRender('Waiting for cover fonts'))
  useEffect(() => {
    const done = () => requestAnimationFrame(() => continueRender(handle))
    Promise.all([
      document.fonts.load("120px 'Instrument Serif'"),
      document.fonts.load("30px 'JetBrains Mono Variable'"),
    ]).then(done, done)
  }, [handle])

  return (
    <AbsoluteFill style={{ backgroundColor: INK.bg, color: INK.fg }}>
      {/* Faint grid */}
      <AbsoluteFill
        style={{
          backgroundImage:
            'linear-gradient(rgba(255,255,255,0.04) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.04) 1px, transparent 1px)',
          backgroundSize: '72px 72px',
        }}
      />
      {/* Light rays from top */}
      <AbsoluteFill
        style={{
          background:
            'repeating-conic-gradient(from 180deg at 50% -12%, rgba(255,255,255,0.09) 0deg 0.7deg, transparent 0.7deg 6deg)',
          maskImage: 'radial-gradient(ellipse 95% 78% at 50% 0%, #000 20%, transparent 78%)',
        }}
      />
      {/* Top radial glow */}
      <AbsoluteFill
        style={{
          background: 'radial-gradient(ellipse 75% 42% at 50% 0%, rgba(255,255,255,0.14), transparent 72%)',
        }}
      />
      {/* Faint orbit */}
      <svg width={1080} height={1920} style={{ position: 'absolute', inset: 0 }}>
        <g fill="none" stroke="#fff">
          <circle cx={540} cy={960} r={720} strokeWidth={2} strokeDasharray="2 26" opacity={0.22} />
          <path d="M540 340 A620 620 0 1 1 5 648" strokeWidth={2} opacity={0.1} />
        </g>
      </svg>
      {/* Vignette */}
      <AbsoluteFill
        style={{
          background: 'radial-gradient(ellipse 80% 65% at 50% 46%, transparent 45%, rgba(0,0,0,0.84) 100%)',
        }}
      />

      {/* Brand header */}
      <div
        style={{
          position: 'absolute',
          top: 170,
          left: 0,
          right: 0,
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          gap: 18,
        }}
      >
        <Img src={MARK_SRC} style={{ width: 58, height: 58 }} />
        <span style={{ fontFamily: FONTS.display, fontSize: 46, color: INK.fg, textShadow: TEXT_GLOW }}>
          Git of Anton
        </span>
      </div>

      {/* Main vertical stack centered inside 9:16 & profile-grid safe area */}
      <div
        style={{
          position: 'absolute',
          top: 300,
          bottom: 280,
          left: SIDE,
          right: SIDE,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 54,
        }}
      >
        <div
          style={{
            fontFamily: FONTS.display,
            fontSize: 132,
            lineHeight: 0.98,
            letterSpacing: '-0.015em',
            color: INK.fg,
            textShadow: TEXT_GLOW,
            textAlign: 'center',
            textWrap: 'balance',
          }}
        >
          {tool}
        </div>

        <CoverFrame>
          <div
            style={{
              height: 66,
              display: 'flex',
              alignItems: 'center',
              gap: 13,
              padding: '0 26px',
              borderBottom: '2px solid rgba(255,255,255,0.16)',
              backgroundColor: '#0c0d10',
            }}
          >
            {[0, 1, 2].map((i) => (
              <div
                key={i}
                style={{ width: 16, height: 16, borderRadius: 8, border: '2px solid rgba(255,255,255,0.4)' }}
              />
            ))}
            <div
              style={{
                marginLeft: 14,
                fontFamily: FONTS.mono,
                fontSize: 25,
                color: INK.fg,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              github.com/{name}
            </div>
          </div>
          <div
            style={{
              height: 640,
              width: '100%',
              backgroundColor: '#050608',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 18,
              boxSizing: 'border-box',
            }}
          >
            <Img
              src={staticFile(imageFile)}
              style={{
                width: '100%',
                height: '100%',
                objectFit: 'contain',
                display: 'block',
              }}
            />
          </div>
        </CoverFrame>

        {tagline ? (
          <div
            style={{
              fontFamily: FONTS.mono,
              fontSize: 30,
              lineHeight: 1.4,
              color: INK.muted,
              textAlign: 'center',
              textWrap: 'balance',
              maxWidth: '94%',
            }}
          >
            {tagline}
          </div>
        ) : null}
      </div>

      {/* Small domain footer */}
      <div
        style={{
          position: 'absolute',
          bottom: 170,
          left: 0,
          right: 0,
          textAlign: 'center',
          fontFamily: FONTS.mono,
          fontSize: 28,
          letterSpacing: '0.1em',
          color: INK.muted,
        }}
      >
        gitofanton.com
      </div>

      {/* Subtle CRT scanlines */}
      <AbsoluteFill
        style={{
          background: 'repeating-linear-gradient(to bottom, rgba(0,0,0,0.22) 0 2px, transparent 2px 6px)',
          pointerEvents: 'none',
        }}
      />
    </AbsoluteFill>
  )
}
