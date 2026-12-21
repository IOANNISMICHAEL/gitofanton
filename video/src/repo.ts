// One-repo explainer video: what the tool is, what it does, then its live numbers.

export type RepoScene = {
  /** Tool name drawn as white particles (the site's hero effect) in place of the title. */
  particle?: string
  /** Big on-screen line. */
  title: string
  /** Smaller line under it, readable with the sound off. */
  caption: string
  /** Voiceover sentence(s), numbers and names written the way they should be spoken. */
  say: string
}

export type RepoVideoSpec = {
  date: string
  name: string
  /** Display name of the tool, e.g. "HyperFrames". */
  tool: string
  stars: number
  gain: number
  /** Long screenshot of the real GitHub page, staged in the publicDir; it scrolls behind the whole explanation. */
  page: { file: string; width: number; height: number }
  /** Short tags, e.g. platform, licence. */
  tags: string[]
  hook: RepoScene
  scenes: RepoScene[]
  outro: { say: string }
}

export type RepoVideoProps = {
  spec: RepoVideoSpec
  /** Voiceover per scene (hook, scenes, outro): file in the publicDir and its length. */
  voice: { file?: string; durationSec: number }[]
  musicFile?: string
}

export type RepoCoverProps = {
  name: string
  tool: string
  tagline: string
  /** Cover source image staged in the publicDir. */
  imageFile: string
}

export const REPO_COMPOSITION_ID = 'RepoExplainer'
export const COVER_COMPOSITION_ID = 'RepoCover'
export const REPO_FPS = 30
const LEAD_FRAMES = 6
const GAP_FRAMES = 16
const OUTRO_HOLD_FRAMES = 50

export type RepoTiming = { from: number; frames: number; voiceFrom: number }

/** Each scene lasts as long as its sentence, so picture and voice always match. */
export function repoTimings(voice: readonly { durationSec: number }[], fps = REPO_FPS): RepoTiming[] {
  let from = 0
  return voice.map((v, i) => {
    const last = i === voice.length - 1
    const frames = LEAD_FRAMES + Math.ceil(v.durationSec * fps) + GAP_FRAMES + (last ? OUTRO_HOLD_FRAMES : 0)
    const t = { from, frames, voiceFrom: LEAD_FRAMES }
    from += frames
    return t
  })
}

export const repoTotalFrames = (voice: readonly { durationSec: number }[], fps = REPO_FPS) =>
  repoTimings(voice, fps).reduce((n, t) => n + t.frames, 0)

export const repoScripts = (spec: RepoVideoSpec): string[] => [
  spec.hook.say,
  ...spec.scenes.map((s) => s.say),
  spec.outro.say,
]

/** Warm, natural male voice at normal pace. */
export const REPO_VOICE = { voice: 'am_michael', speed: 1.02 } as const

/** Techno beds, one per daily slot, so the day's two videos never sound the same. */
export const REPO_MUSIC: Record<number, string> = { 1: 'techno-126.mp3', 2: 'techno-132.mp3' }

/** Music level at a frame: full between sentences, about 7 dB lower while the voice speaks. */
export function musicVolume(frame: number, voice: readonly { durationSec: number }[], fps = REPO_FPS): number {
  const FULL = 0.5
  const DUCKED = 0.22
  const RAMP = 8
  let gap = Infinity // frames to the nearest spoken sentence
  for (const [i, t] of repoTimings(voice, fps).entries()) {
    const start = t.from + t.voiceFrom
    const end = start + voice[i].durationSec * fps
    gap = Math.min(gap, frame < start ? start - frame : frame > end ? frame - end : 0)
  }
  return DUCKED + (FULL - DUCKED) * Math.min(1, gap / RAMP)
}
