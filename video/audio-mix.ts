// Builds a -14 LUFS mastered soundtrack (Kokoro voice + procedural BGM + synced Foley SFX + -9 dB ducking)
// using the MIT scripts vendored from doorlessai/explainer-video in video/audio/.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { REPO_BGM, REPO_FPS, repoTimings, type RepoVideoProps } from './src/repo.ts'

type SfxEvent = { t: number; sfx: string; gain: number; pan: number }

export function buildSfxEvents(voice: RepoVideoProps['voice'], fps = REPO_FPS): SfxEvent[] {
  const timings = repoTimings(voice, fps)
  const lastIdx = timings.length - 1
  const events: SfxEvent[] = []
  for (const [i, t] of timings.entries()) {
    const startSec = t.from / fps
    if (i === 0) {
      events.push({ t: startSec + 0.08, sfx: 'whoosh', gain: 0.34, pan: 0 })
      events.push({ t: startSec + 0.45, sfx: 'pop', gain: 0.24, pan: -0.2 })
    } else if (i === lastIdx) {
      events.push({ t: Math.max(0, startSec - 0.5), sfx: 'riser', gain: 0.24, pan: 0 })
      events.push({ t: startSec + 0.16, sfx: 'chime', gain: 0.32, pan: 0 })
    } else {
      events.push({ t: startSec + 0.05, sfx: 'whoosh', gain: 0.30, pan: i % 2 === 0 ? -0.15 : 0.15 })
      events.push({ t: startSec + 0.55, sfx: 'pop', gain: 0.20, pan: i % 2 === 0 ? 0.2 : -0.2 })
      events.push({ t: startSec + 1.1, sfx: 'data_tick', gain: 0.18, pan: 0 })
    }
  }
  return events
}

export function buildMasterAudio(opts: {
  audioScriptsDir: string
  publicDir: string
  voice: RepoVideoProps['voice']
  slot: number
  totalDurationSec: number
  outFile?: string
}): string {
  const outName = opts.outFile ?? 'master.wav'
  const outPath = join(opts.publicDir, outName)
  const voiceFullPath = join(opts.publicDir, 'voice-full.wav')
  const timings = repoTimings(opts.voice, REPO_FPS)

  // Combine per-scene Kokoro WAVs onto one stereo 48 kHz track at exact frame offsets.
  const inputs: string[] = []
  const filters: string[] = []
  const active = opts.voice
    .map((v, i) => ({ v, t: timings[i] }))
    .filter((x) => Boolean(x.v.file))
  if (active.length > 0) {
    active.forEach(({ v, t }, idx) => {
      inputs.push('-i', join(opts.publicDir, v.file!))
      const ms = Math.round(((t.from + t.voiceFrom) / REPO_FPS) * 1000)
      filters.push(`[${idx}:a]aresample=48000,adelay=${ms}|${ms}[a${idx}]`)
    })
    const mixIn = active.map((_, idx) => `[a${idx}]`).join('')
    filters.push(
      `${mixIn}amix=inputs=${active.length}:normalize=0:dropout_transition=0,apad=whole_dur=${opts.totalDurationSec.toFixed(3)}[out]`,
    )
    execFileSync('ffmpeg', [
      '-y', '-v', 'error',
      ...inputs,
      '-filter_complex', filters.join(';'),
      '-map', '[out]', '-ac', '2', '-ar', '48000',
      voiceFullPath,
    ])
  }

  const bgm = REPO_BGM[opts.slot] ?? 'editorial_pulse'
  const events = buildSfxEvents(opts.voice, REPO_FPS)
  const args = [
    join(opts.audioScriptsDir, 'mix_master.py'),
    '--duration', opts.totalDurationSec.toFixed(3),
    '--bgm', bgm,
    '--bgm-gain', bgm === 'cyber_grid' ? '0.15' : '0.14',
    '--events-json', JSON.stringify(events),
    '--out', outPath,
  ]
  if (active.length > 0) args.push('--voice', voiceFullPath)

  const pyBin = process.env.PYTHON_BIN || 'python3'
  execFileSync(pyBin, args, { stdio: ['ignore', 'inherit', 'inherit'] })
  return outName
}
