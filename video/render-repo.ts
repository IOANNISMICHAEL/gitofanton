// Renders one repo-explainer video: real GitHub page, voice, techno bed, MP4.
// Usage: node video/render-repo.ts --spec <spec.json> --out <video.mp4>
// The look and sound are fixed here and in src/compositions/RepoVideo.tsx (owner-approved 2026-12-21).
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundle } from '@remotion/bundler'
import { ensureBrowser, renderMedia, selectComposition } from '@remotion/renderer'
import { captureRepoPage } from './capture.ts'
import { loadSpeaker } from './narrate.ts'
import {
  REPO_COMPOSITION_ID,
  REPO_FPS,
  REPO_MUSIC,
  REPO_VOICE,
  repoScripts,
  repoTotalFrames,
  type RepoVideoProps,
  type RepoVideoSpec,
} from './src/repo.ts'

const MAX_VIDEO_BYTES = 20 * 1024 * 1024 // KV stops at 25 MiB
const MAX_SECONDS = 50
const TTS_TIMEOUT_MS = 3 * 60 * 1000

async function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  work.catch(() => {})
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`)
  if (i < 0 || !process.argv[i + 1]) throw new Error('Usage: node video/render-repo.ts --spec <spec.json> --out <video.mp4>')
  return resolve(process.argv[i + 1])
}

const outPath = arg('out')
const input = JSON.parse(readFileSync(arg('spec'), 'utf8')) as Omit<RepoVideoSpec, 'page'> & { slot: number }
const here = dirname(fileURLToPath(import.meta.url))
const publicDir = mkdtempSync(join(tmpdir(), 'goa-repo-video-'))

try {
  const browser = await ensureBrowser()
  if (!('path' in browser)) throw new Error(`No headless browser (${browser.type})`)
  const size = await captureRepoPage({ chrome: browser.path, repo: input.name, out: join(publicDir, 'page.png') })
  const spec: RepoVideoSpec = { ...input, page: { file: 'page.png', ...size } }

  // Unlike the old posts, a video without its voice is useless here: any failure or timeout stops the render.
  const voice = await withTimeout(
    (async (): Promise<RepoVideoProps['voice']> => {
      const speak = await loadSpeaker(REPO_VOICE)
      const out: RepoVideoProps['voice'] = []
      for (const [i, script] of repoScripts(spec).entries()) {
        const file = `voice-${i}.wav`
        out.push({ file, durationSec: await speak(script, join(publicDir, file)) })
      }
      return out
    })(),
    TTS_TIMEOUT_MS,
    'Kokoro TTS timed out after 3 minutes while loading the voice model or generating audio',
  )
  const seconds = repoTotalFrames(voice) / REPO_FPS
  if (seconds > MAX_SECONDS) throw new Error(`Video would be ${seconds.toFixed(0)} s; the limit is ${MAX_SECONDS} s. Shorten the script.`)

  const music = REPO_MUSIC[input.slot]
  if (!music) throw new Error(`No music for slot ${input.slot}`)
  copyFileSync(join(here, 'assets/music', music), join(publicDir, music))

  const inputProps: RepoVideoProps = { spec, voice, musicFile: music }
  const chromiumOptions = { enableMultiProcessOnLinux: true }
  const serveUrl = await bundle({ entryPoint: join(here, 'src/index.ts'), publicDir })
  const composition = await selectComposition({ serveUrl, id: REPO_COMPOSITION_ID, inputProps, chromiumOptions })
  console.log(`Rendering ${spec.name}: ${seconds.toFixed(1)} s, ${composition.durationInFrames} frames, ${music}`)
  await renderMedia({
    composition,
    serveUrl,
    inputProps,
    chromiumOptions,
    codec: 'h264',
    pixelFormat: 'yuv420p',
    crf: 25,
    audioCodec: 'aac',
    audioBitrate: '160k',
    outputLocation: outPath,
  })
  const bytes = statSync(outPath).size
  console.log(`Rendered ${outPath} (${(bytes / 1024 / 1024).toFixed(1)} MB)`)
  if (bytes > MAX_VIDEO_BYTES) throw new Error('Video is over 20 MB')
} finally {
  rmSync(publicDir, { recursive: true, force: true })
}
