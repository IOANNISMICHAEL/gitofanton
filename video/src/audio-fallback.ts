// Audio timeout and renderMedia fallback helpers (Phase 6 sound).
// Kept dependency-free so pipeline tests can exercise them without loading Remotion.

export const TTS_TIMEOUT_MS = 180_000

export type AudioAttempt = {
  voiceoverFile?: string
  voiceoverDurationSec?: number
  musicFile?: string
}

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TimeoutError'
  }
}

/**
 * Race a promise against a timeout, rejecting with TimeoutError if it stalls.
 * Attaches a no-op catch handler when the timeout fires so a later rejection
 * from the abandoned promise never causes an unhandledRejection crash.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          promise.catch(() => {})
          reject(new TimeoutError(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Execute a render attempt with audio fallback stages:
 *   1. initial audio (e.g. voiceover + music)
 *   2. music-only (if narration was present and music is available)
 *   3. no audio (muted)
 * Returns the AudioAttempt configuration that succeeded, or rethrows the final error.
 */
export async function renderWithAudioFallback(
  initial: AudioAttempt,
  attempt: (audio: AudioAttempt) => Promise<void>,
  warn: (msg: string) => void = (msg) => console.warn(msg),
): Promise<AudioAttempt> {
  const stages: AudioAttempt[] = [initial]
  if (initial.voiceoverFile && initial.musicFile) {
    stages.push({ musicFile: initial.musicFile })
  }
  if (initial.voiceoverFile || initial.musicFile) {
    stages.push({})
  }

  let lastErr: unknown
  for (let i = 0; i < stages.length; i++) {
    const stage = stages[i]
    try {
      await attempt(stage)
      return stage
    } catch (err) {
      lastErr = err
      const next = stages[i + 1]
      if (!next) break
      const msg = err instanceof Error ? err.message : String(err)
      const label = stage.voiceoverFile
        ? 'narration audio'
        : stage.musicFile
          ? 'music audio'
          : 'no audio'
      const nextLabel = next.musicFile ? 'music-only audio' : 'no audio'
      warn(`Warning: renderMedia failed with ${label} (${msg}); retrying with ${nextLabel}.`)
    }
  }
  throw lastErr
}
