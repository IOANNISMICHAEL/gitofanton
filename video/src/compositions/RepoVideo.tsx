import React, { useEffect, useMemo, useState } from 'react'
import { Audio } from '@remotion/media'
import {
  AbsoluteFill,
  Easing,
  Img,
  Sequence,
  continueRender,
  delayRender,
  interpolate,
  random,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion'
import { MARK_SRC } from '../brand'
import { AnimatedCounter } from '../components/ItemCard'
import { Particles } from '../components/Particles'
import { musicVolume, repoTimings, type RepoScene, type RepoVideoProps, type RepoVideoSpec } from '../repo'
import { FONTS } from '../theme'

// The site's dark theme: black, bone white, grey. No other colour, screenshots included.
const INK = { bg: '#020203', card: '#08090b', fg: '#edebe6', muted: '#a09e98', dim: '#5d5c58' } as const
const HAIRLINE = '0 0 0 2px rgba(255,255,255,0.34), 0 0 60px -6px rgba(255,255,255,0.34), 0 50px 140px rgba(0,0,0,0.9)'
const TEXT_GLOW = '0 0 46px rgba(255,255,255,0.38), 0 0 4px rgba(255,255,255,0.45)'
const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' } as const
const ease = { ...clamp, easing: Easing.out(Easing.cubic) }
// Instagram and LinkedIn cover the top and bottom of a 9:16 video with their own buttons.
const SAFE = { top: 170, bottom: 320, side: 64 }
const WIDTH = 1080 - SAFE.side * 2

const useIn = (delay: number, frames = 16) => interpolate(useCurrentFrame() - delay, [0, frames], [0, 1], ease)

/** Light rays, faint grid, drifting dust and a slow orbit: the homepage hero, moving. */
const Backdrop: React.FC = () => {
  const frame = useCurrentFrame()
  const breathe = 0.5 + 0.5 * Math.sin(frame / 42)
  const dust = useMemo(
    () =>
      Array.from({ length: 90 }, (_, i) => ({
        x: random(`dx${i}`) * 1080,
        y: random(`dy${i}`) * 1920,
        r: 1.5 + random(`dr${i}`) * 3.5,
        v: 0.25 + random(`dv${i}`) * 0.9,
        p: random(`dp${i}`) * 6.28,
      })),
    [],
  )
  return (
    <AbsoluteFill style={{ backgroundColor: INK.bg }}>
      <AbsoluteFill
        style={{
          backgroundImage:
            'linear-gradient(rgba(255,255,255,0.04) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,0.04) 1px, transparent 1px)',
          backgroundSize: '72px 72px',
          backgroundPosition: `0 ${(frame * 0.5) % 72}px`,
        }}
      />
      <AbsoluteFill
        style={{
          background: `repeating-conic-gradient(from ${180 + frame * 0.045}deg at 50% -12%, rgba(255,255,255,${0.075 + breathe * 0.035}) 0deg 0.7deg, transparent 0.7deg 6deg)`,
          maskImage: 'radial-gradient(ellipse 95% 78% at 50% 0%, #000 20%, transparent 78%)',
        }}
      />
      <AbsoluteFill
        style={{ background: `radial-gradient(ellipse 75% 42% at 50% 0%, rgba(255,255,255,${0.12 + breathe * 0.06}), transparent 72%)` }}
      />
      <svg width={1080} height={1920} style={{ position: 'absolute', inset: 0 }}>
        <g transform={`rotate(${frame * 0.12} 540 960)`} fill="none" stroke="#fff">
          <circle cx={540} cy={960} r={720} strokeWidth={2} strokeDasharray="2 26" opacity={0.28} />
          <path d="M540 340 A620 620 0 1 1 5 648" strokeWidth={2} opacity={0.12} />
        </g>
        {dust.map((d, i) => (
          <circle
            key={i}
            cx={d.x + Math.sin(frame / 50 + d.p) * 22}
            cy={(((d.y - frame * d.v) % 1920) + 1920) % 1920}
            r={d.r}
            fill="#fff"
            opacity={0.1 + 0.28 * (0.5 + 0.5 * Math.sin(frame / 20 + d.p))}
          />
        ))}
      </svg>
      <AbsoluteFill style={{ background: 'radial-gradient(ellipse 80% 65% at 50% 46%, transparent 45%, rgba(0,0,0,0.85) 100%)' }} />
    </AbsoluteFill>
  )
}

/** CRT texture over everything, with one slow bright band. */
const Scanlines: React.FC = () => {
  const frame = useCurrentFrame()
  const y = ((frame * 9) % 2700) - 400
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ background: 'repeating-linear-gradient(to bottom, rgba(0,0,0,0.26) 0 2px, transparent 2px 6px)' }} />
      <div style={{ position: 'absolute', left: 0, right: 0, top: y, height: 340, background: 'linear-gradient(to bottom, transparent, rgba(255,255,255,0.045), transparent)' }} />
    </AbsoluteFill>
  )
}

/** Light signal shimmer on every cut: slices of the scene slip sideways for four frames. */
const Glitch: React.FC<{ seed: string; children: React.ReactNode }> = ({ seed, children }) => {
  const frame = useCurrentFrame()
  const t = frame < 4 ? frame : -1
  if (t < 0) return <>{children}</>
  const cuts = 7
  return (
    <>
      {Array.from({ length: cuts }, (_, i) => {
        const shift = (random(`${seed}-${frame}-${i}`) - 0.5) * 90
        const show = random(`${seed}-o-${frame}-${i}`) > 0.08
        return (
          <AbsoluteFill
            key={i}
            style={{
              clipPath: `inset(${(i / cuts) * 100}% 0 ${100 - ((i + 1) / cuts) * 100}% 0)`,
              transform: `translateX(${shift}px)`,
              opacity: show ? 1 : 0.15,
              filter: 'brightness(1.5)',
            }}
          >
            {children}
          </AbsoluteFill>
        )
      })}
    </>
  )
}

const GLYPHS = '01/<>#*+=-:{}[]'
/** Terminal text that decrypts from left to right. */
const Decode: React.FC<{ text: string; delay?: number }> = ({ text, delay = 0 }) => {
  const frame = useCurrentFrame()
  const solved = Math.floor((frame - delay) * 1.5)
  return (
    <>
      {[...text].map((c, i) =>
        i < solved || c === ' ' ? c : i < solved + 9 ? GLYPHS[Math.floor(random(`${i}-${frame}`) * GLYPHS.length)] : '\u00a0',
      )}
    </>
  )
}

const Frame: React.FC<{ children: React.ReactNode; pad?: string }> = ({ children, pad }) => {
  const frame = useCurrentFrame()
  const trace = interpolate(frame, [6, 44], [1, 0], { ...clamp, easing: Easing.inOut(Easing.cubic) })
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
    <div style={{ position: 'relative' }}>
      <div style={{ borderRadius: 14, overflow: 'hidden', backgroundColor: INK.card, boxShadow: HAIRLINE, padding: pad, position: 'relative' }}>
        {children}
      </div>
      <svg style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', overflow: 'visible' }}>
        <rect
          width="100%"
          height="100%"
          rx={14}
          pathLength={1}
          fill="none"
          stroke="#fff"
          strokeWidth={4}
          strokeDasharray={1}
          strokeDashoffset={trace}
          opacity={interpolate(frame, [6, 44, 70], [1, 1, 0.25], clamp)}
          style={{ filter: 'drop-shadow(0 0 12px #fff)' }}
        />
      </svg>
      {corner({ top: -22, left: -22 }, ['Top', 'Left'])}
      {corner({ top: -22, right: -22 }, ['Top', 'Right'])}
      {corner({ bottom: -22, left: -22 }, ['Bottom', 'Left'])}
      {corner({ bottom: -22, right: -22 }, ['Bottom', 'Right'])}
    </div>
  )
}

const PAGE = { top: 672, height: 930, bar: 74, pxPerFrame: 3.6 }

/** The real GitHub page, scrolling slowly from the top while the voice explains it. */
const RepoPage: React.FC<{ spec: RepoVideoSpec; frames: number }> = ({ spec, frames }) => {
  const frame = useCurrentFrame()
  const show = useIn(4, 26)
  const imgHeight = (spec.page.height / spec.page.width) * WIDTH
  const view = PAGE.height - PAGE.bar
  const y = Math.min(Math.max(0, frame - 30) * PAGE.pxPerFrame, imgHeight - view)
  const thumb = Math.max(60, (view / imgHeight) * view)
  return (
    <div style={{ position: 'absolute', top: PAGE.top, left: SAFE.side, width: WIDTH, perspective: 1700, opacity: show }}>
      <div style={{ transform: `rotateX(${interpolate(show, [0, 1], [24, 3])}deg) rotateY(${interpolate(frame, [0, frames], [-2.5, 2.5])}deg)` }}>
        <Frame>
          <div style={{ height: PAGE.bar, display: 'flex', alignItems: 'center', gap: 13, padding: '0 28px', borderBottom: '2px solid rgba(255,255,255,0.16)', backgroundColor: '#0c0d10' }}>
            {[0, 1, 2].map((i) => (
              <div key={i} style={{ width: 17, height: 17, borderRadius: 9, border: '2px solid rgba(255,255,255,0.4)' }} />
            ))}
            <div style={{ marginLeft: 16, fontFamily: FONTS.mono, fontSize: 27, color: INK.fg }}>
              <Decode text={`github.com/${spec.name}`} delay={14} />
            </div>
          </div>
          <div style={{ height: view, overflow: 'hidden', position: 'relative' }}>
            <Img src={staticFile(spec.page.file)} style={{ width: WIDTH, display: 'block', filter: 'grayscale(1) contrast(1.12) brightness(1.08)', transform: `translateY(${-y}px)` }} />
            <div style={{ position: 'absolute', right: 6, top: (y / Math.max(1, imgHeight - view)) * (view - thumb), width: 7, height: thumb, borderRadius: 4, backgroundColor: 'rgba(255,255,255,0.55)' }} />
          </div>
        </Frame>
      </div>
    </div>
  )
}

const SceneView: React.FC<{ scene: RepoScene; ready: boolean }> = ({ scene, ready }) => {
  const title = useIn(2, 18)
  return (
    <div style={{ position: 'absolute', top: 268, left: SAFE.side, right: SAFE.side, height: PAGE.top - 268 - 40, display: 'flex', flexDirection: 'column', justifyContent: 'center', textAlign: 'center' }}>
      {scene.particle ? (
        <Particles shape={{ kind: 'text', text: scene.particle }} width={WIDTH} height={230} gap={6} dot={3.9} ready={ready} assembleFrames={28} />
      ) : (
        <div
          style={{
            opacity: title,
            filter: `blur(${(1 - title) * 18}px)`,
            fontFamily: FONTS.display,
            fontSize: 112,
            lineHeight: 1,
            letterSpacing: '-0.015em',
            color: INK.fg,
            textShadow: TEXT_GLOW,
            textWrap: 'balance',
            whiteSpace: 'pre-line',
          }}
        >
          {scene.title}
        </div>
      )}
      <div style={{ marginTop: 26, fontFamily: FONTS.mono, fontSize: 33, lineHeight: 1.4, color: INK.muted, textWrap: 'balance' }}>
        <Decode text={scene.caption} delay={6} />
      </div>
    </div>
  )
}

const Outro: React.FC<{ spec: RepoVideoSpec; mark: HTMLImageElement | null; ready: boolean }> = ({ spec, mark, ready }) => {
  const show = useIn(18, 20)
  const stat = (label: string, value: number, prefix: string) => (
    <div style={{ flex: 1, padding: '44px 10px' }}>
      <div style={{ fontFamily: FONTS.display, fontSize: 112, lineHeight: 1, color: INK.fg, textShadow: TEXT_GLOW }}>
        <AnimatedCounter value={value} startFrame={14} durationFrames={34} prefix={prefix} />
      </div>
      <div style={{ fontFamily: FONTS.mono, fontSize: 25, letterSpacing: '0.16em', color: INK.muted, marginTop: 16 }}>{label}</div>
    </div>
  )
  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', textAlign: 'center' }}>
      <Particles shape={{ kind: 'image', img: mark }} width={420} height={420} gap={5} dot={3} ready={ready && mark !== null} />
      <Particles shape={{ kind: 'text', text: 'Git of Anton' }} width={WIDTH} height={240} ready={ready} />
      <div style={{ opacity: show, width: '100%', marginTop: 50 }}>
        <Frame>
          <div style={{ display: 'flex' }}>
            {stat('GITHUB STARS', spec.stars, '')}
            <div style={{ width: 2, backgroundColor: 'rgba(255,255,255,0.16)' }} />
            {stat('THIS WEEK', spec.gain, '+')}
          </div>
        </Frame>
      </div>
      <div style={{ opacity: show, marginTop: 58, fontFamily: FONTS.display, fontSize: 72, color: INK.fg, textShadow: TEXT_GLOW }}>gitofanton.com</div>
      <div style={{ marginTop: 26, fontFamily: FONTS.mono, fontSize: 30, color: INK.muted }}>
        <Decode text={`github.com/${spec.name}`} delay={20} />
      </div>
      <div style={{ opacity: show, marginTop: 18, fontFamily: FONTS.mono, fontSize: 26, color: INK.muted }}>{spec.tags.join('  ·  ')}</div>
    </div>
  )
}

/** One repo per video: hook, what it is, what it does, live numbers. */
export const RepoVideo: React.FC<RepoVideoProps> = ({ spec, voice, musicFile }) => {
  const [handle] = useState(() => delayRender('Waiting for fonts and logo'))
  const [mark, setMark] = useState<HTMLImageElement | null>(null)
  useEffect(() => {
    const img = new Image()
    img.src = MARK_SRC
    const done = () => {
      setMark(img)
      requestAnimationFrame(() => continueRender(handle))
    }
    Promise.all([document.fonts.load("100px 'Instrument Serif'"), document.fonts.load("30px 'JetBrains Mono Variable'"), img.decode()]).then(done, done)
  }, [handle])

  const frame = useCurrentFrame()
  const { durationInFrames } = useVideoConfig()
  const timings = repoTimings(voice)
  const outroAt = timings.length - 1
  const scenes = [spec.hook, ...spec.scenes]
  const ready = mark !== null
  const fade = interpolate(frame, [0, 10, durationInFrames - 16, durationInFrames - 1], [0, 1, 1, 0], clamp)

  return (
    <AbsoluteFill style={{ backgroundColor: '#000', color: INK.fg }}>
      {musicFile ? <Audio src={staticFile(musicFile)} volume={musicVolume(frame, voice) * fade} /> : null}
      <AbsoluteFill style={{ opacity: fade }}>
        <Backdrop />
        {frame < timings[outroAt].from ? (
          <div style={{ position: 'absolute', top: SAFE.top, left: 0, right: 0, display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 20 }}>
            <Img src={MARK_SRC} style={{ width: 66, height: 66 }} />
            <span style={{ fontFamily: FONTS.display, fontSize: 50, color: INK.fg, textShadow: TEXT_GLOW }}>
              Git of Anton{Math.floor(frame / 16) % 2 === 0 ? '▍' : '\u2003'}
            </span>
          </div>
        ) : null}
        <Sequence from={0} durationInFrames={timings[outroAt].from}>
          <RepoPage spec={spec} frames={timings[outroAt].from} />
        </Sequence>
        {timings.map((t, i) => (
          <Sequence key={i} from={t.from} durationInFrames={t.frames}>
            {voice[i].file ? <Audio src={staticFile(voice[i].file!)} from={t.voiceFrom} volume={1} /> : null}
            <Glitch seed={`s${i}`}>
              {i === outroAt ? (
                <AbsoluteFill style={{ padding: `${SAFE.top - 50}px ${SAFE.side}px ${SAFE.bottom - 40}px`, display: 'flex', flexDirection: 'column' }}>
                  <Outro spec={spec} mark={mark} ready={ready} />
                </AbsoluteFill>
              ) : (
                <SceneView scene={scenes[i]} ready={ready} />
              )}
            </Glitch>
          </Sequence>
        ))}
        <Scanlines />
        <div style={{ position: 'absolute', bottom: 0, left: 0, height: 6, width: `${((frame + 1) / durationInFrames) * 100}%`, backgroundColor: '#fff', boxShadow: '0 0 20px #fff' }} />
      </AbsoluteFill>
    </AbsoluteFill>
  )
}
