import React, { useEffect, useState } from 'react'
import { Audio } from '@remotion/media'
import {
  AbsoluteFill,
  Easing,
  Img,
  Sequence,
  continueRender,
  delayRender,
  interpolate,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion'
import { MARK_SRC } from '../brand'
import { repoTimings, type CompareItem, type CompareVideoProps, type CompareVideoSpec } from '../repo'
import { FONTS } from '../theme'

// Strict black/bone-white/grey chrome; every compared repo's own media stays in full original color.
const INK = {
  bg: '#020203',
  surface: '#0a0b0e',
  surface2: '#12141a',
  border: 'rgba(237,235,230,0.14)',
  borderStrong: 'rgba(237,235,230,0.34)',
  fg: '#edebe6',
  muted: '#a09e98',
  dim: '#5d5c58',
} as const

const TEXT_GLOW = '0 0 40px rgba(237,235,230,0.28)'
const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const
const easeOut = { ...clamp, easing: Easing.out(Easing.cubic) }
const SAFE = { top: 138, bottom: 292, side: 64 }
const CONTENT_W = 1080 - SAFE.side * 2

const useProgress = (delayFrames: number, durationFrames = 18) =>
  interpolate(useCurrentFrame() - delayFrames, [0, durationFrames], [0, 1], easeOut)

const cleanCaptionDisplay = (s: string) =>
  s
    .replace(/\bA\.I\./g, 'AI')
    .replace(/\bC\.L\.I\./g, 'CLI')
    .replace(/\bA\.P\.I\./g, 'API')
    .replace(/\bS\.S\.H\./g, 'SSH')
    .replace(/\bU\.I\./g, 'UI')
    .replace(/\bdot com\b/gi, '.com')

const Corners: React.FC = () => {
  const corner = (pos: React.CSSProperties, edges: string[]) => (
    <div
      style={{
        position: 'absolute',
        width: 26,
        height: 26,
        ...pos,
        ...Object.fromEntries(edges.map((e) => [`border${e}`, `3px solid ${INK.fg}`])),
      }}
    />
  )
  return (
    <>
      {corner({ top: -10, left: -10 }, ['Top', 'Left'])}
      {corner({ top: -10, right: -10 }, ['Top', 'Right'])}
      {corner({ bottom: -10, left: -10 }, ['Bottom', 'Left'])}
      {corner({ bottom: -10, right: -10 }, ['Bottom', 'Right'])}
    </>
  )
}

const ColorFrame: React.FC<{
  children: React.ReactNode
  height: number
  background?: string
  style?: React.CSSProperties
}> = ({ children, height, background = '#0d1117', style }) => (
  <div style={{ position: 'relative', width: '100%', height, ...style }}>
    <div
      style={{
        width: '100%',
        height: '100%',
        borderRadius: 22,
        overflow: 'hidden',
        border: `2px solid ${INK.borderStrong}`,
        backgroundColor: background,
        boxShadow: '0 36px 90px rgba(0,0,0,0.78)',
        position: 'relative',
      }}
    >
      {children}
    </div>
    <Corners />
  </div>
)

const CaptionPill: React.FC<{ text: string; voiceFrom: number; durationSec: number; sceneFrames: number }> = ({
  text,
  voiceFrom,
  durationSec,
  sceneFrames,
}) => {
  const frame = useCurrentFrame()
  const { fps } = useVideoConfig()
  const words = cleanCaptionDisplay(text).trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return null

  const voiceFrames = Math.max(1, Math.ceil(durationSec * fps))
  const local = interpolate(frame - voiceFrom, [0, voiceFrames], [0, 1], clamp)
  const activeIdx = Math.min(words.length - 1, Math.floor(local * words.length))
  const CHUNK = 9
  const chunkStart = Math.floor(activeIdx / CHUNK) * CHUNK
  const slice = words.slice(chunkStart, chunkStart + CHUNK)

  const fadeIn = interpolate(frame - voiceFrom, [-2, 6], [0, 1], easeOut)
  const fadeOut = interpolate(frame, [sceneFrames - 8, sceneFrames - 1], [1, 0], easeOut)
  const opacity = frame < voiceFrom - 2 ? 0 : Math.min(fadeIn, fadeOut)

  return (
    <div
      style={{
        position: 'absolute',
        left: SAFE.side,
        right: SAFE.side,
        bottom: SAFE.bottom,
        display: 'flex',
        justifyContent: 'center',
        opacity,
        zIndex: 30,
      }}
    >
      <div
        style={{
          maxWidth: CONTENT_W,
          padding: '18px 28px',
          borderRadius: 20,
          backgroundColor: 'rgba(2,2,3,0.86)',
          border: '1px solid rgba(237,235,230,0.18)',
          fontFamily: FONTS.sans,
          fontSize: 33,
          fontWeight: 500,
          lineHeight: 1.32,
          textAlign: 'center',
          letterSpacing: '-0.01em',
          boxShadow: '0 24px 60px rgba(0,0,0,0.72)',
        }}
      >
        {slice.map((w, j) => {
          const gi = chunkStart + j
          const isCurrent = gi === activeIdx
          const isPast = gi < activeIdx
          return (
            <span
              key={gi}
              style={{
                color: isCurrent ? '#ffffff' : isPast ? INK.fg : 'rgba(237,235,230,0.38)',
                fontWeight: isCurrent ? 700 : 500,
              }}
            >
              {w}
              {j < slice.length - 1 ? ' ' : ''}
            </span>
          )
        })}
      </div>
    </div>
  )
}

/** Scene 0 — Split Hook: Tool A vs Tool B (or A vs B vs C) full-color cards stacked cleanly for 9:16. */
const CompareHookScene: React.FC<{ spec: CompareVideoSpec }> = ({ spec }) => {
  const p = useProgress(0, 18)
  const isThree = spec.items.length === 3
  const cardH = isThree ? 255 : 370
  const gap = isThree ? 18 : 26

  return (
    <div
      style={{
        position: 'absolute',
        inset: `228px ${SAFE.side}px 435px`,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 30,
        textAlign: 'center',
      }}
    >
      <div style={{ fontFamily: FONTS.mono, fontSize: 21, color: INK.muted, letterSpacing: '0.18em', opacity: p }}>
        {(spec.tags.length ? spec.tags.slice(0, 3).join(' · ') : 'HEAD TO HEAD').toUpperCase()}
      </div>
      <div
        style={{
          fontFamily: FONTS.display,
          fontSize: isThree ? 82 : 104,
          lineHeight: 0.96,
          letterSpacing: '-0.02em',
          color: INK.fg,
          textShadow: TEXT_GLOW,
          textWrap: 'balance',
          whiteSpace: 'pre-line',
          opacity: p,
          transform: `translateY(${(1 - p) * 24}px)`,
        }}
      >
        {spec.hook.title}
      </div>
      <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap }}>
        {spec.items.map((it, idx) => (
          <HookCard key={it.repo} item={it} height={cardH} delay={6 + idx * 7} index={idx} />
        ))}
      </div>
    </div>
  )
}

const HookCard: React.FC<{ item: CompareItem; height: number; delay: number; index: number }> = ({ item, height, delay, index }) => {
  const p = useProgress(delay, 20)
  const barH = 44
  return (
    <ColorFrame
      height={height}
      background="#0e1015"
      style={{ opacity: p, transform: `translateY(${(1 - p) * 30}px) scale(${0.95 + 0.05 * p})` }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%' }}>
        <div
          style={{
            height: barH,
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 22px',
            borderBottom: `1.5px solid ${INK.border}`,
            backgroundColor: '#0e1015',
            fontFamily: FONTS.mono,
            fontSize: 19,
          }}
        >
          <span style={{ color: INK.fg, fontWeight: 700 }}>{`0${index + 1} · ${item.tool}`}</span>
          <span style={{ color: INK.muted }}>{item.language || 'Open Source'}</span>
        </div>
        <div style={{ flex: 1, minHeight: 0, backgroundColor: '#ffffff' }}>
          {item.heroImage ? (
            <Img src={staticFile(item.heroImage)} style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
          ) : (
            <div style={{ width: '100%', height: '100%', backgroundColor: INK.surface, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <span style={{ fontFamily: FONTS.display, fontSize: 72, color: INK.fg }}>{item.tool}</span>
            </div>
          )}
        </div>
      </div>
    </ColorFrame>
  )
}

/** Spotlight scene for one tool inside the comparison: full-color hero + Pick-if Bento + relative stat bars. */
const ToolCompareScene: React.FC<{
  item: CompareItem
  index: number
  allItems: readonly CompareItem[]
  frames: number
}> = ({ item, index, allItems, frames }) => {
  const frame = useCurrentFrame()
  const headP = useProgress(0, 16)
  const cardP = useProgress(4, 20)
  const barP = useProgress(10, 26)
  const maxStars = Math.max(1, ...allItems.map((x) => x.stars))
  const maxGain = Math.max(1, ...allItems.map((x) => x.gain))
  const zoom = interpolate(frame, [0, frames], [1, 1.06], clamp)

  return (
    <div
      style={{
        position: 'absolute',
        inset: `224px ${SAFE.side}px 435px`,
        display: 'flex',
        flexDirection: 'column',
        gap: 20,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'space-between',
          gap: 16,
          opacity: headP,
          transform: `translateY(${(1 - headP) * 18}px)`,
        }}
      >
        <div>
          <div style={{ fontFamily: FONTS.mono, fontSize: 18, color: INK.muted, letterSpacing: '0.16em', marginBottom: 8 }}>
            {`0${index + 1} / 0${allItems.length}  ·  ${item.repo.toUpperCase()}`}
          </div>
          <div style={{ fontFamily: FONTS.display, fontSize: 88, lineHeight: 0.95, color: INK.fg, textShadow: TEXT_GLOW }}>
            {item.tool}
          </div>
        </div>
        <div
          style={{
            fontFamily: FONTS.mono,
            fontSize: 19,
            color: INK.fg,
            border: `1.5px solid ${INK.borderStrong}`,
            borderRadius: 999,
            padding: '7px 16px',
            marginBottom: 8,
            whiteSpace: 'nowrap',
          }}
        >
          {item.language || 'Open Source'}
        </div>
      </div>

      <ColorFrame
        height={470}
        background="#ffffff"
        style={{ opacity: cardP, transform: `translateY(${(1 - cardP) * 24}px)` }}
      >
        {item.heroImage ? (
          <Img
            src={staticFile(item.heroImage)}
            style={{ width: '100%', height: '100%', objectFit: 'contain', transform: `scale(${zoom})` }}
          />
        ) : (
          <AbsoluteFill style={{ backgroundColor: INK.surface, alignItems: 'center', justifyContent: 'center' }}>
            <span style={{ fontFamily: FONTS.display, fontSize: 84, color: INK.fg }}>{item.tool}</span>
          </AbsoluteFill>
        )}
      </ColorFrame>

      {/* Relative comparison bars (against the other compared tools) */}
      <div
        style={{
          backgroundColor: INK.surface,
          border: `1.5px solid ${INK.borderStrong}`,
          borderRadius: 22,
          padding: '24px 26px',
          display: 'flex',
          flexDirection: 'column',
          gap: 18,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: FONTS.mono, fontSize: 21 }}>
            <span style={{ color: INK.muted }}>GITHUB STARS</span>
            <span style={{ color: INK.fg }}>{Math.round(item.stars * barP).toLocaleString('en-US')}</span>
          </div>
          <div style={{ height: 14, borderRadius: 999, backgroundColor: 'rgba(237,235,230,0.10)', overflow: 'hidden' }}>
            <div
              style={{
                height: '100%',
                borderRadius: 999,
                backgroundColor: INK.fg,
                width: `${(item.stars / maxStars) * 100 * barP}%`,
              }}
            />
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: FONTS.mono, fontSize: 21 }}>
            <span style={{ color: INK.muted }}>GAIN THIS WEEK</span>
            <span style={{ color: INK.fg }}>{`+${Math.round(item.gain * barP).toLocaleString('en-US')}`}</span>
          </div>
          <div style={{ height: 14, borderRadius: 999, backgroundColor: 'rgba(237,235,230,0.10)', overflow: 'hidden' }}>
            <div
              style={{
                height: '100%',
                borderRadius: 999,
                backgroundColor: INK.muted,
                width: `${(item.gain / maxGain) * 100 * barP}%`,
              }}
            />
          </div>
        </div>
      </div>

      {/* Pick-if highlight Bento */}
      <div
        style={{
          flex: 1,
          backgroundColor: INK.surface2,
          border: `2px solid ${INK.fg}`,
          borderRadius: 22,
          padding: '24px 28px',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          gap: 10,
          opacity: useProgress(14, 18),
        }}
      >
        <div style={{ fontFamily: FONTS.mono, fontSize: 18, color: INK.muted, letterSpacing: '0.14em', textTransform: 'uppercase' }}>
          {`Pick ${item.tool} if`}
        </div>
        <div style={{ fontFamily: FONTS.display, fontSize: 48, lineHeight: 1.08, color: INK.fg }}>{item.pickIf}</div>
        <div style={{ fontFamily: FONTS.sans, fontSize: 24, color: INK.muted, lineHeight: 1.32 }}>{item.caption}</div>
      </div>
    </div>
  )
}

/** Verdict scene — side-by-side head-to-head bar summary + "Pick X if" cards. */
const VerdictScene: React.FC<{ spec: CompareVideoSpec }> = ({ spec }) => {
  const headP = useProgress(0, 16)
  const barP = useProgress(8, 28)
  const maxStars = Math.max(1, ...spec.items.map((x) => x.stars))
  const maxGain = Math.max(1, ...spec.items.map((x) => x.gain))

  return (
    <div
      style={{
        position: 'absolute',
        inset: `228px ${SAFE.side}px 435px`,
        display: 'flex',
        flexDirection: 'column',
        gap: 22,
      }}
    >
      <div style={{ textAlign: 'center', opacity: headP, transform: `translateY(${(1 - headP) * 20}px)` }}>
        <div style={{ fontFamily: FONTS.mono, fontSize: 19, color: INK.muted, letterSpacing: '0.16em', marginBottom: 10 }}>
          SIDE BY SIDE
        </div>
        <div style={{ fontFamily: FONTS.display, fontSize: 88, lineHeight: 0.96, color: INK.fg, textShadow: TEXT_GLOW }}>
          {spec.verdict.title}
        </div>
        <div style={{ marginTop: 12, fontFamily: FONTS.sans, fontSize: 26, color: INK.muted }}>{spec.verdict.caption}</div>
      </div>

      {/* Head-to-head numbers card */}
      <div
        style={{
          backgroundColor: INK.surface,
          border: `1.5px solid ${INK.borderStrong}`,
          borderRadius: 22,
          padding: '24px 26px',
          display: 'flex',
          flexDirection: 'column',
          gap: 18,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontFamily: FONTS.mono, fontSize: 17, color: INK.muted, letterSpacing: '0.14em' }}>
          <span>STARS (WHITE)</span>
          <span>WEEKLY GAIN (GREY)</span>
        </div>
        {spec.items.map((it) => (
          <div key={it.repo} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: FONTS.mono, fontSize: 20 }}>
              <span style={{ color: INK.fg, fontWeight: 700 }}>{it.tool}</span>
              <span style={{ color: INK.muted }}>{`${it.stars.toLocaleString('en-US')} ★  ·  +${it.gain.toLocaleString('en-US')}/wk`}</span>
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              <div style={{ flex: 1, height: 12, borderRadius: 99, backgroundColor: 'rgba(237,235,230,0.1)', overflow: 'hidden' }}>
                <div style={{ height: '100%', backgroundColor: INK.fg, width: `${(it.stars / maxStars) * 100 * barP}%` }} />
              </div>
              <div style={{ flex: 1, height: 12, borderRadius: 99, backgroundColor: 'rgba(237,235,230,0.1)', overflow: 'hidden' }}>
                <div style={{ height: '100%', backgroundColor: INK.muted, width: `${(it.gain / maxGain) * 100 * barP}%` }} />
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Pick-if summary cards */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 16 }}>
        {spec.items.map((it, idx) => (
          <VerdictCard key={it.repo} item={it} delay={12 + idx * 8} />
        ))}
      </div>
    </div>
  )
}

const VerdictCard: React.FC<{ item: CompareItem; delay: number }> = ({ item, delay }) => {
  const p = useProgress(delay, 18)
  return (
    <div
      style={{
        flex: 1,
        backgroundColor: INK.surface,
        border: `1.5px solid ${INK.borderStrong}`,
        borderRadius: 20,
        padding: '22px 26px',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        gap: 6,
        opacity: p,
        transform: `translateY(${(1 - p) * 20}px)`,
      }}
    >
      <div style={{ fontFamily: FONTS.mono, fontSize: 18, color: INK.muted, letterSpacing: '0.12em' }}>
        {`PICK ${item.tool.toUpperCase()} IF`}
      </div>
      <div style={{ fontFamily: FONTS.display, fontSize: 44, lineHeight: 1.06, color: INK.fg }}>{item.pickIf}</div>
    </div>
  )
}

const CompareOutroScene: React.FC<{ spec: CompareVideoSpec }> = ({ spec }) => {
  const p = useProgress(2, 22)
  return (
    <div
      style={{
        position: 'absolute',
        inset: '260px 64px 420px',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        gap: 34,
        opacity: p,
        transform: `translateY(${(1 - p) * 26}px)`,
      }}
    >
      <Img src={MARK_SRC} style={{ width: 184, height: 184, filter: 'drop-shadow(0 0 38px rgba(237,235,230,0.25))' }} />
      <div style={{ fontFamily: FONTS.display, fontSize: 112, lineHeight: 0.96, color: INK.fg, textShadow: TEXT_GLOW }}>
        Git of Anton
      </div>
      <div style={{ fontFamily: FONTS.display, fontSize: 64, color: INK.fg }}>
        {spec.items.map((x) => x.tool).join(' vs ')}
      </div>
      <div
        style={{
          fontFamily: FONTS.mono,
          fontSize: 22,
          color: INK.muted,
          border: `1.5px solid ${INK.borderStrong}`,
          borderRadius: 999,
          padding: '12px 26px',
          backgroundColor: INK.surface,
        }}
      >
        Which one would you pick?
      </div>
      <div style={{ fontFamily: FONTS.mono, fontSize: 32, color: INK.fg }}>gitofanton.com</div>
      <div style={{ fontFamily: FONTS.mono, fontSize: 20, color: INK.muted }}>
        {spec.items.map((x) => x.repo).join('  ·  ')}
      </div>
    </div>
  )
}

const SceneFade: React.FC<{ frames: number; isLast: boolean; children: React.ReactNode }> = ({
  frames,
  isLast,
  children,
}) => {
  const frame = useCurrentFrame()
  const aIn = interpolate(frame, [0, 8], [0, 1], easeOut)
  const aOut = isLast ? 1 : interpolate(frame, [frames - 8, frames - 1], [1, 0], easeOut)
  return <AbsoluteFill style={{ opacity: Math.min(aIn, aOut) }}>{children}</AbsoluteFill>
}

export const CompareVideo: React.FC<CompareVideoProps> = ({ spec, voice, musicFile, masteredAudio }) => {
  const [handle] = useState(() => delayRender('Waiting for compare fonts'))
  useEffect(() => {
    const done = () => requestAnimationFrame(() => continueRender(handle))
    Promise.all([
      document.fonts.load("100px 'Instrument Serif'"),
      document.fonts.load("500 32px 'Instrument Sans Variable'"),
      document.fonts.load("24px 'JetBrains Mono Variable'"),
    ]).then(done, done)
  }, [handle])

  const frame = useCurrentFrame()
  const { durationInFrames } = useVideoConfig()
  const timings = repoTimings(voice)
  const verdictIdx = 1 + spec.items.length
  const outroIdx = timings.length - 1
  const fade = interpolate(frame, [0, 8, durationInFrames - 14, durationInFrames - 1], [0, 1, 1, 0], clamp)

  const getSay = (i: number) => {
    if (i === 0) return spec.hook.say
    if (i <= spec.items.length) return spec.items[i - 1].say
    if (i === verdictIdx) return spec.verdict.say
    return spec.outro.say
  }

  return (
    <AbsoluteFill style={{ backgroundColor: INK.bg, color: INK.fg }}>
      {musicFile ? <Audio src={staticFile(musicFile)} volume={masteredAudio ? fade : fade * 0.4} /> : null}
      <AbsoluteFill style={{ opacity: fade }}>
        <AbsoluteFill
          style={{
            backgroundImage:
              'linear-gradient(rgba(237,235,230,0.045) 1px, transparent 1px), linear-gradient(90deg, rgba(237,235,230,0.045) 1px, transparent 1px)',
            backgroundSize: '72px 72px',
            backgroundPosition: `0px ${(frame * 0.53) % 72}px`,
          }}
        />
        <AbsoluteFill
          style={{ background: 'radial-gradient(ellipse 80% 45% at 50% 0%, rgba(237,235,230,0.11), transparent 72%)' }}
        />

        <div
          style={{
            position: 'absolute',
            top: 112,
            left: SAFE.side,
            right: SAFE.side,
            height: 4,
            backgroundColor: 'rgba(237,235,230,0.12)',
            borderRadius: 999,
            overflow: 'hidden',
            zIndex: 20,
          }}
        >
          <div style={{ height: '100%', width: `${((frame + 1) / durationInFrames) * 100}%`, backgroundColor: INK.fg, borderRadius: 999 }} />
        </div>

        <div
          style={{
            position: 'absolute',
            top: SAFE.top,
            left: SAFE.side,
            right: SAFE.side,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            zIndex: 20,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <Img src={MARK_SRC} style={{ width: 44, height: 44 }} />
            <span style={{ fontFamily: FONTS.display, fontSize: 36, color: INK.fg, letterSpacing: '-0.01em' }}>Git of Anton</span>
          </div>
          <div
            style={{
              fontFamily: FONTS.mono,
              fontSize: 19,
              color: INK.muted,
              border: `1px solid ${INK.borderStrong}`,
              borderRadius: 999,
              padding: '8px 18px',
              backgroundColor: 'rgba(10,11,14,0.75)',
              letterSpacing: '0.06em',
            }}
          >
            COMPARE
          </div>
        </div>

        {timings.map((t, i) => {
          const isOutro = i === outroIdx
          return (
            <Sequence key={i} from={t.from} durationInFrames={t.frames}>
              {!masteredAudio && voice[i]?.file ? <Audio src={staticFile(voice[i].file!)} from={t.voiceFrom} volume={1} /> : null}
              <SceneFade frames={t.frames} isLast={isOutro}>
                {i === 0 ? (
                  <CompareHookScene spec={spec} />
                ) : i <= spec.items.length ? (
                  <ToolCompareScene item={spec.items[i - 1]} index={i - 1} allItems={spec.items} frames={t.frames} />
                ) : i === verdictIdx ? (
                  <VerdictScene spec={spec} />
                ) : (
                  <CompareOutroScene spec={spec} />
                )}
              </SceneFade>
              <CaptionPill text={getSay(i)} voiceFrom={t.voiceFrom} durationSec={voice[i]?.durationSec ?? 2} sceneFrames={t.frames} />
            </Sequence>
          )
        })}
      </AbsoluteFill>
    </AbsoluteFill>
  )
}
