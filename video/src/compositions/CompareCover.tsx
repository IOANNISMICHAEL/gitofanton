import React, { useEffect, useState } from 'react'
import { AbsoluteFill, Img, continueRender, delayRender, staticFile } from 'remotion'
import { MARK_SRC } from '../brand'
import type { CompareCoverProps } from '../repo'
import { FONTS } from '../theme'

const INK = { bg: '#020203', surface: '#0a0b0e', borderStrong: 'rgba(237,235,230,0.34)', fg: '#edebe6', muted: '#a09e98' } as const
const TEXT_GLOW = '0 0 42px rgba(237,235,230,0.30)'
const SIDE = 64

/** 1080x1920 Reel cover still for 2–3 repo comparisons: split full-color images inside monochrome chrome. */
export const CompareCover: React.FC<CompareCoverProps> = ({ title, tagline, items }) => {
  const [handle] = useState(() => delayRender('Waiting for compare cover fonts'))
  useEffect(() => {
    const done = () => requestAnimationFrame(() => continueRender(handle))
    Promise.all([
      document.fonts.load("110px 'Instrument Serif'"),
      document.fonts.load("26px 'JetBrains Mono Variable'"),
    ]).then(done, done)
  }, [handle])

  const isThree = items.length === 3
  return (
    <AbsoluteFill style={{ backgroundColor: INK.bg, color: INK.fg }}>
      <AbsoluteFill
        style={{
          backgroundImage:
            'linear-gradient(rgba(237,235,230,0.045) 1px, transparent 1px), linear-gradient(90deg, rgba(237,235,230,0.045) 1px, transparent 1px)',
          backgroundSize: '72px 72px',
        }}
      />
      <AbsoluteFill
        style={{ background: 'radial-gradient(ellipse 80% 45% at 50% 0%, rgba(237,235,230,0.14), transparent 72%)' }}
      />
      <AbsoluteFill
        style={{
          padding: `190px ${SIDE}px 180px`,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'space-between',
          textAlign: 'center',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
          <Img src={MARK_SRC} style={{ width: 64, height: 64 }} />
          <span style={{ fontFamily: FONTS.display, fontSize: 52, color: INK.fg }}>Git of Anton</span>
        </div>

        <div style={{ width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 40 }}>
          <div style={{ fontFamily: FONTS.mono, fontSize: 22, letterSpacing: '0.18em', color: INK.muted }}>
            HEAD TO HEAD
          </div>
          <div style={{ fontFamily: FONTS.display, fontSize: isThree ? 88 : 112, lineHeight: 0.96, textShadow: TEXT_GLOW, textWrap: 'balance' }}>
            {title}
          </div>

          <div
            style={{
              width: '100%',
              display: 'flex',
              flexDirection: 'column',
              gap: isThree ? 20 : 28,
            }}
          >
            {items.map((it, idx) => (
              <div
                key={it.repo}
                style={{
                  position: 'relative',
                  borderRadius: 20,
                  overflow: 'hidden',
                  border: `2px solid ${INK.borderStrong}`,
                  backgroundColor: INK.surface,
                  boxShadow: '0 30px 80px rgba(0,0,0,0.8)',
                }}
              >
                <div
                  style={{
                    height: 48,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '0 22px',
                    borderBottom: `1.5px solid rgba(237,235,230,0.16)`,
                    backgroundColor: '#0e1015',
                    fontFamily: FONTS.mono,
                    fontSize: 20,
                  }}
                >
                  <span style={{ color: INK.fg, fontWeight: 700 }}>{`0${idx + 1} · ${it.tool}`}</span>
                  <span style={{ color: INK.muted }}>{it.repo}</span>
                </div>
                <div style={{ height: isThree ? 255 : 420, backgroundColor: '#ffffff' }}>
                  <Img src={staticFile(it.imageFile)} style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
                </div>
              </div>
            ))}
          </div>

          {tagline ? (
            <div style={{ fontFamily: FONTS.mono, fontSize: 26, color: INK.muted, letterSpacing: '0.06em' }}>{tagline}</div>
          ) : null}
        </div>

        <div style={{ fontFamily: FONTS.mono, fontSize: 30, color: INK.fg, letterSpacing: '0.04em' }}>gitofanton.com</div>
      </AbsoluteFill>
    </AbsoluteFill>
  )
}
