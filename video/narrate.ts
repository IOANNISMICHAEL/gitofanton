// Kokoro TTS narration script builder and local WAV generator (Phase 6 sound).
// Strictly data-only: builds scripts from names, ranks, stars, and gains — NEVER untrusted descriptions.
import { existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DraftItem, PostDraft } from './src/types.ts'

export const KOKORO_MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX'
export const KOKORO_DTYPE = 'q8' as const
export const KOKORO_DEFAULT_VOICE = 'af_heart'
export const OUTRO_SENTENCE = 'More at git of anton dot com.'
export const MAX_NARRATION_WORDS = 45

const ONES = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
]

const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']

function underThousandToWords(n: number): string {
  const parts: string[] = []
  const hundreds = Math.floor(n / 100)
  const rem = n % 100
  if (hundreds > 0) {
    parts.push(`${ONES[hundreds]} hundred`)
  }
  if (rem > 0) {
    if (rem < 20) {
      parts.push(ONES[rem])
    } else {
      const t = Math.floor(rem / 10)
      const o = rem % 10
      parts.push(o > 0 ? `${TENS[t]} ${ONES[o]}` : TENS[t])
    }
  }
  return parts.join(' ')
}

/** Convert a non-negative integer into natural spoken English words (e.g. 12400 -> "twelve thousand four hundred"). */
export function numberToWords(value: number): string {
  if (!Number.isFinite(value)) return 'zero'
  const n = Math.max(0, Math.round(value))
  if (n === 0) return 'zero'

  const scales: readonly [number, string][] = [
    [1_000_000_000, 'billion'],
    [1_000_000, 'million'],
    [1_000, 'thousand'],
  ]

  const parts: string[] = []
  let rem = n
  for (const [unit, label] of scales) {
    if (rem >= unit) {
      const count = Math.floor(rem / unit)
      rem %= unit
      parts.push(`${underThousandToWords(count)} ${label}`)
    }
  }
  if (rem > 0) {
    parts.push(underThousandToWords(rem))
  }
  return parts.join(' ')
}

/**
 * Format a star count or gain for natural speech.
 * Numbers >= 1,000 are rounded to the nearest hundred so narration stays crisp and within ~45 words
 * (e.g. 12400 -> "twelve thousand four hundred", 1840 -> "one thousand eight hundred").
 */
export function speakNumber(value: number): string {
  if (!Number.isFinite(value)) return 'zero'
  const n = Math.max(0, Math.round(value))
  if (n >= 1_000_000) {
    const rounded = Math.round(n / 100_000) * 100_000
    return numberToWords(rounded)
  }
  if (n >= 1_000) {
    const rounded = Math.round(n / 100) * 100
    return numberToWords(rounded)
  }
  return numberToWords(n)
}

const SPOKEN_DOT_EXTENSIONS = new Set(['js', 'ts', 'py', 'rs', 'go', 'io', 'ai', 'sh', 'cpp', 'net'])

/**
 * Convert a GitHub "owner/repo" or app name into speakable text:
 * drops the owner prefix, turns hyphens/underscores into spaces,
 * and reads common tech extensions like ".js" as "dot js".
 */
export function speakableName(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return 'this project'
  const slashIdx = trimmed.lastIndexOf('/')
  const repoPart = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed
  const base = repoPart.trim() || trimmed.replace(/\//g, ' ')

  const withDots = base.replace(/\.([a-zA-Z0-9]+)/g, (_m, ext: string) =>
    SPOKEN_DOT_EXTENSIONS.has(ext.toLowerCase()) ? ` dot ${ext}` : ` ${ext}`,
  )

  return (
    withDots
      .replace(/[-_/]+/g, ' ')
      .replace(/[^a-zA-Z0-9\s+]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'this project'
  )
}

function speakableCategory(draft: PostDraft): string {
  const raw = (draft.categoryLabel || draft.category || 'open source').trim()
  return raw
    .replace(/&/g, ' and ')
    .replace(/[-_/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length
}

function pickHeadline(draft: PostDraft): DraftItem {
  const items = draft.items
  if (draft.headline) {
    const match = items.find((it) => it.name === draft.headline)
    if (match) return match
  }
  return items[0]
}

function otherTopNames(draft: PostDraft, headline: DraftItem): string[] {
  return draft.items
    .filter((it) => it.name !== headline.name)
    .slice(0, 2)
    .map((it) => speakableName(it.name))
}

function joinWithBudget(parts: readonly string[], optionalParts: readonly string[]): string {
  const full = [...parts.slice(0, -1), ...optionalParts, parts[parts.length - 1]]
    .filter(Boolean)
    .join(' ')
  if (wordCount(full) <= MAX_NARRATION_WORDS) {
    return full
  }
  // Drop optional runner-up sentence(s) first to stay within the ~45 word cap.
  const core = parts.filter(Boolean).join(' ')
  if (wordCount(core) <= MAX_NARRATION_WORDS) {
    return core
  }
  // Last-resort trim of the middle while always preserving the exact outro.
  const outro = parts[parts.length - 1]
  const outroWords = wordCount(outro)
  const budget = Math.max(5, MAX_NARRATION_WORDS - outroWords)
  const leadWords = parts
    .slice(0, -1)
    .join(' ')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, budget)
  const lead = leadWords.join(' ').replace(/[,;:\-]+$/, '')
  const punctuated = /[.!?]$/.test(lead) ? lead : `${lead}.`
  return `${punctuated} ${outro}`
}

/**
 * Build a concise (~<=45 words) English voiceover script from a PostDraft.
 * Uses only trusted numeric/name fields — never untrusted_description.
 */
export function buildNarrationScript(draft: PostDraft): string {
  if (!draft.items.length) {
    return `Daily open-source update. ${OUTRO_SENTENCE}`
  }

  const top = pickHeadline(draft)
  const name = speakableName(top.name)
  const stars = speakNumber(top.stars)
  const gain = speakNumber(top.gain)
  const others = otherTopNames(draft, top)
  const othersPhrase =
    others.length === 2
      ? `${others[0]} and ${others[1]}`
      : others.length === 1
        ? others[0]
        : ''

  const gainClause = top.gain > 0 ? `, up ${gain} this week` : ''
  const shortGainClause = top.gain > 0 ? `, up ${gain}` : ''

  switch (draft.format) {
    case 'top5-trending': {
      const rankPhrase = top.rank === 1 ? 'At number one' : top.rank ? `At number ${speakNumber(top.rank)}` : 'Leading the chart'
      return joinWithBudget(
        [
          `This week's top trending open-source repos. ${rankPhrase}, ${name} with ${stars} stars${gainClause}.`,
          OUTRO_SENTENCE,
        ],
        othersPhrase ? [`Also climbing: ${othersPhrase}.`] : [],
      )
    }

    case 'hidden-gem': {
      return joinWithBudget(
        [
          `Hidden gem of the week: ${name}, with ${stars} stars${gainClause}.`,
          OUTRO_SENTENCE,
        ],
        [],
      )
    }

    case 'new-app': {
      return joinWithBudget(
        [
          `Open-source app spotlight: ${name}, at ${stars} stars${gainClause}.`,
          OUTRO_SENTENCE,
        ],
        [],
      )
    }

    case 'category-leader': {
      const cat = speakableCategory(draft)
      return joinWithBudget(
        [
          `Top ${cat} repo this week: ${name}, with ${stars} stars${gainClause}.`,
          OUTRO_SENTENCE,
        ],
        [],
      )
    }

    case 'biggest-climbers': {
      const surge =
        top.gain > 0
          ? `Leading the surge, ${name}, up ${gain} stars to ${stars} total.`
          : `Leading the chart, ${name}, at ${stars} stars.`
      return joinWithBudget(
        [`Biggest open-source climbers this week. ${surge}`, OUTRO_SENTENCE],
        othersPhrase ? [`Also rising: ${othersPhrase}.`] : [],
      )
    }

    case 'weekly-recap': {
      return joinWithBudget(
        [
          `Weekly open-source recap. Number one is ${name} with ${stars} stars${shortGainClause}.`,
          OUTRO_SENTENCE,
        ],
        othersPhrase ? [`Also trending: ${othersPhrase}.`] : [],
      )
    }

    case 'new-entries': {
      return joinWithBudget(
        [
          `Fresh entries on the open-source chart. Leading the debuts, ${name}, with ${stars} stars${shortGainClause}.`,
          OUTRO_SENTENCE,
        ],
        othersPhrase ? [`Also new: ${othersPhrase}.`] : [],
      )
    }
  }
}

export type NarrationResult = {
  script: string
  wavPath: string
  durationSec: number
}

export type GenerateNarrationOptions = {
  voice?: string
  /** 1 = normal pace, below 1 = slower. */
  speed?: number
  dtype?: 'fp32' | 'fp16' | 'q8' | 'q4' | 'q4f16'
  modelId?: string
}

/** Load Kokoro TTS once; the returned function writes one WAV per call and returns its length in seconds. */
export async function loadSpeaker(
  opts: GenerateNarrationOptions = {},
): Promise<(script: string, outPath: string) => Promise<number>> {
  const modelId = opts.modelId ?? KOKORO_MODEL_ID
  const dtype = opts.dtype ?? KOKORO_DTYPE
  const voice = opts.voice ?? KOKORO_DEFAULT_VOICE

  // Configure HuggingFace cache directory on kokoro-js's own ESM @huggingface/transformers instance
  // (never importing the repo root's transformers v4, which loads a conflicting onnxruntime-node binary).
  // Verified against kokoro-js 1.2.1; warns clearly and falls back to the default cache if layout changes.
  const cacheDir = process.env.KOKORO_CACHE_DIR || process.env.HF_HOME
  if (cacheDir) {
    try {
      mkdirSync(cacheDir, { recursive: true })
      const localRequire = createRequire(import.meta.url)
      const kokoroEntry = localRequire.resolve('kokoro-js')
      const kokoroRequire = createRequire(kokoroEntry)
      const transformersCjs = kokoroRequire.resolve('@huggingface/transformers')
      const transformersMjs = transformersCjs.replace(/\.cjs$/, '.mjs')
      const transformersEntry = existsSync(transformersMjs) ? transformersMjs : transformersCjs
      const mod = (await import(pathToFileURL(transformersEntry).href)) as {
        env?: { cacheDir: string }
        default?: { env?: { cacheDir: string } }
      }
      const env = mod.env ?? mod.default?.env
      if (env) {
        env.cacheDir = cacheDir
      } else {
        console.warn(
          `Warning: Kokoro cache override failed (missing env.cacheDir on ${transformersEntry}); continuing with default cache.`,
        )
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(
        `Warning: Kokoro cache override failed for "${cacheDir}" (${msg}); continuing with default cache.`,
      )
    }
  }

  const { KokoroTTS } = await import('kokoro-js')
  const tts = await KokoroTTS.from_pretrained(modelId, {
    dtype,
    device: 'cpu',
  })

  return async (script, outPath) => {
    const audio = await tts.generate(script, {
      voice: voice as Parameters<typeof tts.generate>[1] extends { voice?: infer V } ? V : never,
      ...(opts.speed ? { speed: opts.speed } : {}),
    })
    mkdirSync(dirname(outPath), { recursive: true })
    await audio.save(outPath)
    return audio.audio.length / audio.sampling_rate
  }
}

/**
 * Generate a local WAV voiceover using Kokoro TTS (kokoro-js, CPU).
 * Returns the script text, output WAV path, and audio duration in seconds.
 */
export async function generateNarrationWav(
  draft: PostDraft,
  outPath: string,
  opts: GenerateNarrationOptions = {},
): Promise<NarrationResult> {
  const script = buildNarrationScript(draft)
  const speak = await loadSpeaker(opts)
  return { script, wavPath: outPath, durationSec: await speak(script, outPath) }
}
