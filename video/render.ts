// Programmatic headless Remotion renderer (Phase 6 step 4).
// Usage: node video/render.ts --draft <draft.json> --out <output.mp4>
//    or: node video/render.ts <draft.json> <output.mp4>
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundle } from '@remotion/bundler'
import { renderMedia, selectComposition } from '@remotion/renderer'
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

  console.log(`Bundling Remotion project from ${entryPoint}...`)
  const serveUrl = await bundle({
    entryPoint,
    webpackOverride: (config) => config,
  })

  const inputProps: VideoProps = { draft }
  const browserExecutable = process.env.REMOTION_BROWSER_EXECUTABLE || null
  const chromiumOptions = {
    enableMultiProcessOnLinux: true,
  }
  const browserOpts = browserExecutable
    ? { browserExecutable, chromeMode: 'chrome-for-testing' as const }
    : {}

  const composition = await selectComposition({
    serveUrl,
    id: compositionId,
    inputProps,
    chromiumOptions,
    ...browserOpts,
  })

  console.log(
    `Rendering ${composition.id} (${composition.width}x${composition.height} @ ${composition.fps}fps, ${composition.durationInFrames} frames) -> ${outPath}`,
  )

  await renderMedia({
    composition,
    serveUrl,
    codec: 'h264',
    pixelFormat: 'yuv420p',
    crf: 23,
    muted: true,
    outputLocation: outPath,
    inputProps,
    chromiumOptions,
    ...browserOpts,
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
}

await main()
