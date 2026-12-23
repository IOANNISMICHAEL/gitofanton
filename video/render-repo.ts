// Renders one repo-explainer video (and/or its 1080x1920 cover still).
// Usage: node video/render-repo.ts --spec <spec.json> [--out <video.mp4>] [--cover <cover.jpg> --cover-image <img-file>]
// The look and sound are fixed here and in src/compositions/RepoVideo.tsx (owner-approved 2026-12-21).
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundle } from '@remotion/bundler'
import { ensureBrowser, renderMedia, renderStill, selectComposition } from '@remotion/renderer'
import { buildMasterAudio } from './audio-mix.ts'
import { captureRepoPage } from './capture.ts'
import { loadSpeaker } from './narrate.ts'
import {
  COVER_COMPOSITION_ID,
  REPO_BGM,
  REPO_COMPOSITION_ID,
  REPO_FPS,
  REPO_VOICE,
  repoScripts,
  repoTotalFrames,
  type RepoCoverProps,
  type RepoVideoProps,
  type RepoVideoSpec,
} from './src/repo.ts'

const MAX_VIDEO_BYTES = 20 * 1024 * 1024 // KV stops at 25 MiB
const MIN_COVER_BYTES = 10 * 1024
const MAX_COVER_BYTES = 8 * 1024 * 1024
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

const optArg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]) : undefined
}
const reqArg = (name: string): string => {
  const v = optArg(name)
  if (!v) throw new Error('Usage: node video/render-repo.ts --spec <spec.json> [--out <video.mp4>] [--cover <cover.jpg> --cover-image <img-file>]')
  return v
}

function detectImageExt(buf: Buffer): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg'
  if (buf.length >= 4 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'gif'
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  throw new Error('Cover source image is not a supported raster format (png/jpg/webp/gif)')
}

const specPath = reqArg('spec')
const outPath = optArg('out')
const coverPath = optArg('cover')
const coverImagePath = optArg('cover-image')
if (!outPath && !coverPath) {
  throw new Error('Pass --out <video.mp4>, --cover <cover.jpg>, or both')
}
if (coverPath && !coverImagePath) {
  throw new Error('--cover requires --cover-image <path>')
}

const input = JSON.parse(readFileSync(specPath, 'utf8')) as Omit<RepoVideoSpec, 'page'> & { slot: number }
const here = dirname(fileURLToPath(import.meta.url))
const publicDir = mkdtempSync(join(tmpdir(), 'goa-repo-video-'))

try {
  const browser = await ensureBrowser()
  if (!('path' in browser)) throw new Error(`No headless browser (${browser.type})`)

  let stagedImageFile: string | undefined
  if (coverImagePath) {
    const ext = detectImageExt(readFileSync(coverImagePath))
    stagedImageFile = `cover.${ext}`
    copyFileSync(coverImagePath, join(publicDir, stagedImageFile))
  }

  let videoInputProps: RepoVideoProps | undefined
  let seconds = 0
  let music = ''
  if (outPath) {
    const size = await captureRepoPage({ chrome: browser.path, repo: input.name, out: join(publicDir, 'page.png') })
    const spec: RepoVideoSpec = {
      ...input,
      page: { file: 'page.png', ...size },
      ...(stagedImageFile ? { heroImage: stagedImageFile } : {}),
    }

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
    seconds = repoTotalFrames(voice) / REPO_FPS
    if (seconds > MAX_SECONDS) throw new Error(`Video would be ${seconds.toFixed(0)} s; the limit is ${MAX_SECONDS} s. Shorten the script.`)

    music = REPO_BGM[input.slot] ?? ''
    if (!music) throw new Error(`No music for slot ${input.slot}`)
    const masterFile = buildMasterAudio({
      audioScriptsDir: join(here, 'audio'),
      publicDir,
      voice,
      slot: input.slot,
      totalDurationSec: seconds,
    })
    videoInputProps = { spec, voice, musicFile: masterFile, masteredAudio: true }
  }

  let coverProps: RepoCoverProps | undefined
  if (coverPath && stagedImageFile) {
    const tagline = input.tags?.length ? input.tags.join('  ·  ') : input.hook?.caption ?? ''
    coverProps = { name: input.name, tool: input.tool, tagline, imageFile: stagedImageFile }
  }

  const chromiumOptions = { enableMultiProcessOnLinux: true }
  const serveUrl = await bundle({ entryPoint: join(here, 'src/index.ts'), publicDir })

  if (outPath && videoInputProps) {
    const composition = await selectComposition({ serveUrl, id: REPO_COMPOSITION_ID, inputProps: videoInputProps, chromiumOptions })
    console.log(`Rendering ${input.name}: ${seconds.toFixed(1)} s, ${composition.durationInFrames} frames, ${music}`)
    await renderMedia({
      composition,
      serveUrl,
      inputProps: videoInputProps,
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
  }

  if (coverPath && coverProps) {
    const composition = await selectComposition({ serveUrl, id: COVER_COMPOSITION_ID, inputProps: coverProps, chromiumOptions })
    await renderStill({
      composition,
      serveUrl,
      inputProps: coverProps,
      chromiumOptions,
      imageFormat: 'jpeg',
      jpegQuality: 85,
      output: coverPath,
    })
    const bytes = statSync(coverPath).size
    console.log(`Rendered cover ${coverPath} (${(bytes / 1024).toFixed(0)} KB)`)
    if (bytes <= MIN_COVER_BYTES || bytes >= MAX_COVER_BYTES) {
      throw new Error(`Cover must be > 10 KB and < 8 MB (got ${bytes} bytes)`)
    }
  }
} finally {
  rmSync(publicDir, { recursive: true, force: true })
}
