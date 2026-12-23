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
import { AnimatedCounter } from '../components/ItemCard'
import { musicVolume, repoTimings, type RepoScene, type RepoVideoProps, type RepoVideoSpec } from '../repo'
import { FONTS } from '../theme'

// Strict monochrome chrome: black, bone white and grey only.
// Repo media (heroImage, GitHub page screenshot) stays in full original color.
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

const UPPER_WORDS = new Set(['ai', 'ml', 'cli', 'api', 'ui', 'ux', 'llm', 'mcp', 'sdk', 'ide', 'gpu', 'sql', 'db', 'ci', 'cd', 'ios', 'macos'])
const formatCategory = (cat?: string) => {
  if (!cat) return 'Open Source'
  return cat
    .replace(/[-_]+/g, ' ')
    .split(' ')
    .map((w) => (UPPER_WORDS.has(w.toLowerCase()) ? w.toUpperCase() : w.replace(/^\w/, (c) => c.toUpperCase())))
    .join(' ')
}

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
        width: 28,
        height: 28,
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

/** Full-color media card inside strict monochrome frame + corner brackets. */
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

const BentoCard: React.FC<{
  label: string
  value: string
  sub?: string
  delay: number
  flex?: number
}> = ({ label, value, sub, delay, flex = 1 }) => {
  const p = useProgress(delay, 16)
  return (
    <div
      style={{
        flex,
        backgroundColor: INK.surface,
        border: `1.5px solid ${INK.borderStrong}`,
        borderRadius: 22,
        padding: '24px 26px',
        opacity: p,
        transform: `translateY(${(1 - p) * 24}px)`,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
      }}
    >
      <div
        style={{
          fontFamily: FONTS.mono,
          fontSize: 18,
          color: INK.muted,
          letterSpacing: '0.12em',
          textTransform: 'uppercase',
        }}
      >
        {label}
      </div>
      <div
        style={{
          fontFamily: FONTS.display,
          fontSize: 52,
          lineHeight: 1.06,
          color: INK.fg,
          marginTop: 8,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {value}
      </div>
      {sub ? (
        <div
          style={{
            fontFamily: FONTS.sans,
            fontSize: 21,
            color: INK.muted,
            marginTop: 6,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {sub}
        </div>
      ) : null}
    </div>
  )
}

/** Smoothly rolling word-by-word subtitle pill inside Instagram's safe zone. */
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

/** Scene 0 — Hook: crisp headline + full-color repo hero card. */
const HookScene: React.FC<{ spec: RepoVideoSpec }> = ({ spec }) => {
  const frame = useCurrentFrame()
  const p = useProgress(0, 20)
  const cardP = useProgress(8, 22)
  const zoom = interpolate(frame, [0, 180], [1, 1.05], clamp)
  const kicker = (spec.tags.length ? spec.tags.slice(0, 3) : [spec.name.split('/')[0], 'open source'])
    .join(' · ')
    .toUpperCase()
  const imgSrc = spec.heroImage ? staticFile(spec.heroImage) : staticFile(spec.page.file)

  return (
    <div
      style={{
        position: 'absolute',
        inset: `240px ${SAFE.side}px 440px`,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 38,
        textAlign: 'center',
      }}
    >
      <div
        style={{
          fontFamily: FONTS.mono,
          fontSize: 21,
          color: INK.muted,
          letterSpacing: '0.16em',
          opacity: p,
        }}
      >
        {kicker}
      </div>
      <div
        style={{
          fontFamily: FONTS.display,
          fontSize: 112,
          lineHeight: 0.96,
          letterSpacing: '-0.02em',
          color: INK.fg,
          textShadow: TEXT_GLOW,
          textWrap: 'balance',
          whiteSpace: 'pre-line',
          opacity: p,
          transform: `translateY(${(1 - p) * 28}px)`,
        }}
      >
        {spec.hook.title}
      </div>
      <div
        style={{
          fontFamily: FONTS.sans,
          fontSize: 31,
          lineHeight: 1.35,
          color: INK.muted,
          maxWidth: 840,
          textWrap: 'balance',
          opacity: p,
        }}
      >
        {spec.hook.caption}
      </div>
      <ColorFrame
        height={490}
        background={spec.heroImage ? '#ffffff' : '#0d1117'}
        style={{
          opacity: cardP,
          transform: `translateY(${(1 - cardP) * 34}px) scale(${0.94 + 0.06 * cardP})`,
        }}
      >
        <Img
          src={imgSrc}
          style={{
            width: '100%',
            height: '100%',
            objectFit: spec.heroImage ? 'cover' : 'cover',
            objectPosition: spec.heroImage ? 'center' : 'top center',
            transform: `scale(${zoom})`,
          }}
        />
      </ColorFrame>
    </div>
  )
}

/** Scene 1 — Bento Keynote Overview: full-color repo visual + 2x2 factual Bento grid. */
const OverviewBentoScene: React.FC<{ spec: RepoVideoSpec; scene: RepoScene; frames: number }> = ({
  spec,
  scene,
  frames,
}) => {
  const frame = useCurrentFrame()
  const headP = useProgress(0, 16)
  const cardP = useProgress(4, 20)
  const summaryP = useProgress(32, 18)
  const imgSrc = spec.heroImage ? staticFile(spec.heroImage) : staticFile(spec.page.file)
  const zoom = interpolate(frame, [0, frames], [1, 1.07], clamp)
  const topics = (spec.topics ?? []).slice(0, 3)
  const tagText = spec.tags.length ? spec.tags.slice(0, 2).join(' · ') : topics.slice(0, 2).join(' · ') || 'Open source'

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
          transform: `translateY(${(1 - headP) * 20}px)`,
        }}
      >
        <div
          style={{
            fontFamily: FONTS.display,
            fontSize: 84,
            lineHeight: 0.96,
            color: INK.fg,
            textShadow: TEXT_GLOW,
          }}
        >
          {spec.tool}
        </div>
        <div
          style={{
            fontFamily: FONTS.mono,
            fontSize: 21,
            color: INK.muted,
            paddingBottom: 10,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {spec.name}
        </div>
      </div>

      <ColorFrame
        height={500}
        background={spec.heroImage ? '#f8fafd' : '#0d1117'}
        style={{ opacity: cardP, transform: `translateY(${(1 - cardP) * 26}px)` }}
      >
        <Img
          src={imgSrc}
          style={{
            width: '100%',
            height: '100%',
            objectFit: spec.heroImage ? 'contain' : 'cover',
            objectPosition: spec.heroImage ? 'center' : 'top center',
            transform: `scale(${zoom})`,
          }}
        />
      </ColorFrame>

      <div style={{ display: 'flex', gap: 20 }}>
        <BentoCard
          label="Language"
          value={spec.language || 'Code'}
          sub="GitHub primary language"
          delay={10}
        />
        <BentoCard
          label="Category"
          value={formatCategory(spec.category)}
          sub={tagText}
          delay={16}
        />
      </div>

      <div style={{ display: 'flex', gap: 20 }}>
        <BentoCard
          label="Stars"
          value={spec.stars.toLocaleString('en-US')}
          sub="Total on GitHub"
          delay={22}
        />
        <BentoCard
          label="Momentum"
          value={`+${spec.gain.toLocaleString('en-US')}`}
          sub="Gained this week"
          delay={28}
        />
      </div>

      <div
        style={{
          flex: 1,
          backgroundColor: INK.surface,
          border: `1.5px solid ${INK.borderStrong}`,
          borderRadius: 22,
          padding: '22px 26px',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          gap: 10,
          opacity: summaryP,
        }}
      >
        <div style={{ fontFamily: FONTS.mono, fontSize: 18, color: INK.muted, letterSpacing: '0.12em', textTransform: 'uppercase' }}>
          Why it stands out
        </div>
        <div style={{ fontFamily: FONTS.sans, fontSize: 27, lineHeight: 1.32, color: INK.fg }}>
          {scene.caption}
        </div>
      </div>
    </div>
  )
}

/** Subsequent scenes — crisp serif heading, keypoint bento strip, and full-color GitHub page pan. */
const DetailBentoScene: React.FC<{
  spec: RepoVideoSpec
  scene: RepoScene
  index: number
  total: number
  frames: number
}> = ({ spec, scene, index, total, frames }) => {
  const frame = useCurrentFrame()
  const headP = useProgress(0, 18)
  const cardP = useProgress(8, 22)
  const chipsP = useProgress(14, 18)
  const imgHeight = (spec.page.height / spec.page.width) * CONTENT_W
  const viewportH = 740
  const maxScroll = Math.max(0, imgHeight - viewportH)
  // Start each detail scene at a distinct vertical region of the real full-color GitHub page.
  const bandStart = total > 1 ? ((index - 1) / Math.max(1, total - 1)) * 0.48 * maxScroll : 0
  const bandEnd = Math.min(maxScroll, bandStart + Math.min(maxScroll * 0.42, 720))
  const scrollY = interpolate(frame, [0, frames], [bandStart, bandEnd], clamp)

  const chips = [
    ...spec.tags.slice(0, 3),
    ...(spec.topics ?? []).slice(0, 2),
  ]
    .filter((v, i, arr) => v && arr.findIndex((x) => x.toLowerCase() === v.toLowerCase()) === i)
    .slice(0, 4)

  return (
    <div
      style={{
        position: 'absolute',
        inset: `228px ${SAFE.side}px 435px`,
        display: 'flex',
        flexDirection: 'column',
        gap: 24,
      }}
    >
      <div
        style={{
          textAlign: 'center',
          opacity: headP,
          transform: `translateY(${(1 - headP) * 24}px)`,
        }}
      >
        <div
          style={{
            fontFamily: FONTS.mono,
            fontSize: 19,
            letterSpacing: '0.16em',
            color: INK.muted,
            textTransform: 'uppercase',
            marginBottom: 14,
          }}
        >
          {`0${index + 1} · ${spec.tool}`}
        </div>
        <div
          style={{
            fontFamily: FONTS.display,
            fontSize: 92,
            lineHeight: 0.96,
            letterSpacing: '-0.02em',
            color: INK.fg,
            textShadow: TEXT_GLOW,
            textWrap: 'balance',
            whiteSpace: 'pre-line',
          }}
        >
          {scene.title}
        </div>
        <div
          style={{
            marginTop: 16,
            fontFamily: FONTS.sans,
            fontSize: 28,
            lineHeight: 1.32,
            color: INK.muted,
            textWrap: 'balance',
          }}
        >
          {scene.caption}
        </div>
      </div>

      <ColorFrame
        height={viewportH + 54}
        background="#0d1117"
        style={{ opacity: cardP, transform: `translateY(${(1 - cardP) * 28}px)` }}
      >
        <div
          style={{
            height: 54,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 22px',
            borderBottom: `1.5px solid ${INK.border}`,
            backgroundColor: '#0e1015',
            fontFamily: FONTS.mono,
            fontSize: 19,
            color: INK.muted,
          }}
        >
          <div style={{ display: 'flex', gap: 10 }}>
            {[0, 1, 2].map((d) => (
              <span
                key={d}
                style={{ width: 13, height: 13, borderRadius: 99, border: `1.5px solid ${INK.muted}` }}
              />
            ))}
          </div>
          <span>{`github.com/${spec.name}`}</span>
        </div>
        <div style={{ height: viewportH, overflow: 'hidden', position: 'relative' }}>
          <Img
            src={staticFile(spec.page.file)}
            style={{
              width: CONTENT_W,
              display: 'block',
              transform: `translateY(${-scrollY}px)`,
            }}
          />
        </div>
      </ColorFrame>

      {chips.length > 0 ? (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'center',
            gap: 12,
            opacity: chipsP,
          }}
        >
          {chips.map((c) => (
            <span
              key={c}
              style={{
                fontFamily: FONTS.mono,
                fontSize: 19,
                color: INK.fg,
                border: `1.5px solid ${INK.borderStrong}`,
                backgroundColor: INK.surface,
                borderRadius: 999,
                padding: '9px 18px',
              }}
            >
              {c}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** Outro — crisp monochrome mark, animated stars & weekly gain counters, CTA. */
const OutroScene: React.FC<{ spec: RepoVideoSpec }> = ({ spec }) => {
  const p = useProgress(2, 24)
  const stat = (label: string, value: number, prefix: string) => (
    <div
      style={{
        flex: 1,
        border: `2px solid ${INK.borderStrong}`,
        backgroundColor: 'rgba(10,11,14,0.92)',
        borderRadius: 22,
        padding: '34px 20px',
      }}
    >
      <div style={{ fontFamily: FONTS.display, fontSize: 96, lineHeight: 1, color: INK.fg }}>
        <AnimatedCounter value={value} startFrame={10} durationFrames={38} prefix={prefix} />
      </div>
      <div
        style={{
          fontFamily: FONTS.mono,
          fontSize: 20,
          letterSpacing: '0.14em',
          color: INK.muted,
          marginTop: 12,
        }}
      >
        {label}
      </div>
    </div>
  )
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
        gap: 36,
        opacity: p,
        transform: `translateY(${(1 - p) * 28}px)`,
      }}
    >
      <Img
        src={MARK_SRC}
        style={{
          width: 196,
          height: 196,
          filter: 'drop-shadow(0 0 38px rgba(237,235,230,0.25))',
        }}
      />
      <div
        style={{
          fontFamily: FONTS.display,
          fontSize: 118,
          lineHeight: 0.95,
          letterSpacing: '-0.02em',
          color: INK.fg,
          textShadow: TEXT_GLOW,
        }}
      >
        Git of Anton
      </div>
      <div style={{ display: 'flex', width: '100%', gap: 20 }}>
        {stat('GITHUB STARS', spec.stars, '')}
        {stat('THIS WEEK', spec.gain, '+')}
      </div>
      <div style={{ fontFamily: FONTS.mono, fontSize: 32, color: INK.fg, letterSpacing: '0.02em' }}>
        gitofanton.com
      </div>
      <div style={{ fontFamily: FONTS.mono, fontSize: 21, color: INK.muted, letterSpacing: '0.06em' }}>
        {`github.com/${spec.name}${spec.tags.length ? `  ·  ${spec.tags.slice(0, 2).join('  ·  ')}` : ''}`}
      </div>
    </div>
  )
}

/** Bento Keynote repo-explainer video: strict monochrome chrome, full-color repo media. */
export const RepoVideo: React.FC<RepoVideoProps> = ({ spec, voice, musicFile, masteredAudio }) => {
  const [handle] = useState(() => delayRender('Waiting for fonts'))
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
  const outroAt = timings.length - 1
  const scenes = [spec.hook, ...spec.scenes]
  const fade = interpolate(frame, [0, 8, durationInFrames - 14, durationInFrames - 1], [0, 1, 1, 0], clamp)
  const pillLabel = (spec.language || formatCategory(spec.category) || 'Open Source').toUpperCase()

  return (
    <AbsoluteFill style={{ backgroundColor: INK.bg, color: INK.fg }}>
      {musicFile ? (
        <Audio
          src={staticFile(musicFile)}
          volume={masteredAudio ? fade : musicVolume(frame, voice) * fade}
        />
      ) : null}

      <AbsoluteFill style={{ opacity: fade }}>
        {/* Faint drifting grid + top radial glow */}
        <AbsoluteFill
          style={{
            backgroundImage:
              'linear-gradient(rgba(237,235,230,0.045) 1px, transparent 1px), linear-gradient(90deg, rgba(237,235,230,0.045) 1px, transparent 1px)',
            backgroundSize: '72px 72px',
            backgroundPosition: `0px ${(frame * 0.53) % 72}px`,
          }}
        />
        <AbsoluteFill
          style={{
            background: 'radial-gradient(ellipse 80% 45% at 50% 0%, rgba(237,235,230,0.11), transparent 72%)',
          }}
        />

        {/* Progress track */}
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
          <div
            style={{
              height: '100%',
              width: `${((frame + 1) / durationInFrames) * 100}%`,
              backgroundColor: INK.fg,
              borderRadius: 999,
            }}
          />
        </div>

        {/* Brand bar */}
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
            <span style={{ fontFamily: FONTS.display, fontSize: 36, color: INK.fg, letterSpacing: '-0.01em' }}>
              Git of Anton
            </span>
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
            {pillLabel}
          </div>
        </div>

        {/* Scenes */}
        {timings.map((t, i) => {
          const isOutro = i === outroAt
          const sceneObj = isOutro ? spec.outro : scenes[i]
          return (
            <Sequence key={i} from={t.from} durationInFrames={t.frames}>
              {!masteredAudio && voice[i]?.file ? (
                <Audio src={staticFile(voice[i].file!)} from={t.voiceFrom} volume={1} />
              ) : null}
              <SceneFade frames={t.frames} isLast={isOutro}>
                {isOutro ? (
                  <OutroScene spec={spec} />
                ) : i === 0 ? (
                  <HookScene spec={spec} />
                ) : i === 1 ? (
                  <OverviewBentoScene spec={spec} scene={scenes[i]} frames={t.frames} />
                ) : (
                  <DetailBentoScene
                    spec={spec}
                    scene={scenes[i]}
                    index={i - 1}
                    total={spec.scenes.length}
                    frames={t.frames}
                  />
                )}
              </SceneFade>
              <CaptionPill
                text={sceneObj.say}
                voiceFrom={t.voiceFrom}
                durationSec={voice[i]?.durationSec ?? 2}
                sceneFrames={t.frames}
              />
            </Sequence>
          )
        })}
      </AbsoluteFill>
    </AbsoluteFill>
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
