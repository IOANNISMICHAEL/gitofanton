// Deterministic CC0 background music rotation (Phase 6 sound).
// Tracks live in video/assets/music/ and are documented in video/assets/music/LICENSES.md.

export const MUSIC_TRACKS = [
  '01-crystal-cave.mp3',
  '03-next-to-you.mp3',
  '04-eye-of-the-storm.mp3',
] as const

export type MusicTrack = (typeof MUSIC_TRACKS)[number]

const DAY_MS = 86_400_000

/**
 * Pick a CC0 music track deterministically from a UTC date (`YYYY-MM-DD`).
 * Consecutive dates always rotate to a different track.
 */
export function pickMusicTrack(date: string, tracks: readonly string[] = MUSIC_TRACKS): string {
  if (!tracks.length) {
    throw new Error('MUSIC_TRACKS must not be empty')
  }
  const ms = Date.parse(`${date}T00:00:00Z`)
  const dayIndex = Number.isFinite(ms) ? Math.floor(ms / DAY_MS) : 0
  const idx = ((dayIndex % tracks.length) + tracks.length) % tracks.length
  return tracks[idx]
}
