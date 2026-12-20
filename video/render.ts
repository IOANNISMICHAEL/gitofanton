// Programmatic headless Remotion renderer (Phase 6 steps 4 & sound).
// Usage: node video/render.ts --draft <draft.json> --out <output.mp4>
//    or: node video/render.ts <draft.json> <output.mp4>
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundle } from '@remotion/bundler'
import { renderMedia, selectComposition } from '@remotion/renderer'
import { generateNarrationWav } from './narrate.ts'
import {
  TTS_TIMEOUT_MS,
  TimeoutError,
  renderWithAudioFallback,
  withTimeout,
  type AudioAttempt,
} from './src/audio-fallback.ts'
import { pickMusicTrack } from './src/music.ts'
import { COMPOSITION_ID, type PostDraft, type VideoProps } from './src/types.ts'

const MAX_VIDEO_BYTES = 20 * 1024 * 1024 // 20 MB target (KV hard limit is 25 MiB)

function parseArgs(argv: string[]): { draftPath: string; outPath: string } {
  let draftPath = ''
  let outPath = ''
  const positional: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--draft' && argv[i + 1]) {
      draftPath = argv[++i]
    } else if (a === '--out' && argv[i + 1]) {
      outPath = argv[++i]
    } else if (!a.startsWith('--')) {
      positional.push(a)
    }
  }
  draftPath = draftPath || positional[0] || ''
  outPath = outPath || positional[1] || ''
  if (!draftPath || !outPath) {
    throw new Error('Usage: node video/render.ts --draft <draft.json> --out <output.mp4>')
  }
  return { draftPath: resolve(draftPath), outPath: resolve(outPath) }
}

async function main() {
  const { draftPath, outPath } = parseArgs(process.argv.slice(2))
  const draft = JSON.parse(readFileSync(draftPath, 'utf8')) as PostDraft
  const compositionId = COMPOSITION_ID[draft.format]
  if (!compositionId) {
    throw new Error(`Unsupported post format in ${draftPath}: ${String(draft.format)}`)
  }
  if (!Array.isArray(draft.items) || draft.items.length === 0) {
    throw new Error(`Draft ${draftPath} contains no items`)
  }

  const here = dirname(fileURLToPath(import.meta.url))
  const entryPoint = resolve(here, 'src/index.ts')
  mkdirSync(dirname(outPath), { recursive: true })

  // Stage per-render audio assets (voiceover WAV + selected CC0 music bed) in a temp publicDir
  // so Remotion serves them cleanly over HTTP via staticFile() without dirtying the repo.
  const publicDir = mkdtempSync(join(tmpdir(), 'goa-video-audio-'))

  let ttsTimedOut = false

  try {
    let voiceoverFile: string | undefined
    let voiceoverDurationSec: number | undefined
    let musicFile: string | undefined

    // 1. Pick and stage deterministic CC0 music bed for draft.date
    const trackName = pickMusicTrack(draft.date)
    const trackSrc = resolve(here, 'assets/music', trackName)
    if (existsSync(trackSrc)) {
      try {
        copyFileSync(trackSrc, join(publicDir, 'music.mp3'))
        musicFile = 'music.mp3'
        console.log(`Selected CC0 music bed: ${trackName}`)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.warn(`Warning: failed to stage music track ${trackSrc} (${msg}); rendering without music bed.`)
      }
    } else {
      console.warn(`Warning: music track missing at ${trackSrc}; rendering without music bed.`)
    }

    // 2. Generate Kokoro TTS voiceover WAV with a hard timeout; never fail the daily post on audio.
    if (process.env.SKIP_TTS !== '1') {
      try {
        const wavPath = join(publicDir, 'voiceover.wav')
        const result = await withTimeout(
          generateNarrationWav(draft, wavPath),
          TTS_TIMEOUT_MS,
          'Kokoro TTS',
        )
        voiceoverFile = 'voiceover.wav'
        voiceoverDurationSec = result.durationSec
        console.log(
          `Generated voiceover (${result.durationSec.toFixed(2)}s): "${result.script}"`,
        )
      } catch (err) {
        if (err instanceof TimeoutError) {
          ttsTimedOut = true
        }
        const msg = err instanceof Error ? err.message : String(err)
        console.warn(`Warning: Kokoro TTS failed (${msg}); continuing with music-only audio.`)
      }
    } else {
      console.log('SKIP_TTS=1 set; rendering with music bed only.')
    }

    console.log(`Bundling Remotion project from ${entryPoint}...`)
    const serveUrl = await bundle({
      entryPoint,
      publicDir,
      webpackOverride: (config) => config,
    })

    const browserExecutable = process.env.REMOTION_BROWSER_EXECUTABLE || null
    const chromiumOptions = {
      enableMultiProcessOnLinux: true,
    }
    const browserOpts = browserExecutable
      ? { browserExecutable, chromeMode: 'chrome-for-testing' as const }
      : {}

    const initialAudio: AudioAttempt = {
      ...(voiceoverFile ? { voiceoverFile } : {}),
      ...(voiceoverDurationSec ? { voiceoverDurationSec } : {}),
      ...(musicFile ? { musicFile } : {}),
    }

    await renderWithAudioFallback(initialAudio, async (audio) => {
      const inputProps: VideoProps = {
        draft,
        ...(audio.voiceoverFile ? { voiceoverFile: audio.voiceoverFile } : {}),
        ...(audio.voiceoverDurationSec ? { voiceoverDurationSec: audio.voiceoverDurationSec } : {}),
        ...(audio.musicFile ? { musicFile: audio.musicFile } : {}),
      }

      const composition = await selectComposition({
        serveUrl,
        id: compositionId,
        inputProps,
        chromiumOptions,
        ...browserOpts,
      })

      const hasAudio = Boolean(audio.voiceoverFile || audio.musicFile)
      console.log(
        `Rendering ${composition.id} (${composition.width}x${composition.height} @ ${composition.fps}fps, ${composition.durationInFrames} frames, audio=${hasAudio ? 'aac' : 'muted'}) -> ${outPath}`,
      )

      await renderMedia({
        composition,
        serveUrl,
        codec: 'h264',
        pixelFormat: 'yuv420p',
        crf: 23,
        ...(hasAudio
          ? { audioCodec: 'aac' as const, audioBitrate: '128k' }
          : { muted: true }),
        outputLocation: outPath,
        inputProps,
        chromiumOptions,
        ...browserOpts,
      })
    })

    const size = statSync(outPath).size
    const mb = (size / (1024 * 1024)).toFixed(2)
    console.log(`Rendered ${outPath} (${mb} MB)`)
    if (size === 0) {
      throw new Error(`Rendered video is empty: ${outPath}`)
    }
    if (size > MAX_VIDEO_BYTES) {
      throw new Error(`Rendered video (${mb} MB) exceeds 20 MB limit`)
    }
  } finally {
    rmSync(publicDir, { recursive: true, force: true })
  }

  // An abandoned Kokoro download socket could keep Node's event loop alive past render completion.
  if (ttsTimedOut) {
    process.exit(0)
  }
}

await main()
