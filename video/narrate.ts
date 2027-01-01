// Kokoro TTS local WAV generator (Phase 6 sound).
import { existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

export const KOKORO_MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX'
export const KOKORO_DTYPE = 'q8' as const
export const KOKORO_DEFAULT_VOICE = 'af_heart'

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

  const prevUncaught = new Set(process.listeners('uncaughtException'))
  const prevUnhandled = new Set(process.listeners('unhandledRejection'))
  const { KokoroTTS } = await import('kokoro-js')
  const tts = await KokoroTTS.from_pretrained(modelId, {
    dtype,
    device: 'cpu',
  })
  // phonemizer@1.2.1 (Emscripten) registers global handlers that re-throw inside the handler,
  // turning any later Error into Node exit code 7 with 65 KB of minified JS instead of the real message.
  for (const fn of process.listeners('uncaughtException')) {
    if (!prevUncaught.has(fn)) process.removeListener('uncaughtException', fn)
  }
  for (const fn of process.listeners('unhandledRejection')) {
    if (!prevUnhandled.has(fn)) process.removeListener('unhandledRejection', fn)
  }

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
