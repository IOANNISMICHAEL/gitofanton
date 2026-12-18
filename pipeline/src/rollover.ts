// Pure day-rollover calculation and rolling 24-hour gain formula (extracted from run.ts for unit tests).
import { DAILY_MIN_STARS } from './config.ts'
import type { State } from './state.ts'
import { DAY_MS, addDays, daysBetween, utcDay } from './util.ts'

export type DailyStatsRow = [number, string, number, number, number, number]

/**
 * Finalize `state.day` when rolling over to `today`:
 * - writes the full accumulated gain onto `state.day` so 7d/30d sums lose no stars;
 * - divides `prevDay` by `elapsed` days so a multi-day catch-up lump does not inflate rolling "today";
 * - records any missed intermediate UTC days under `state.gaps[state.day]`, queues their star-history repair
 *   under `state.gapFill[state.day]`, and resets day baselines.
 */
export function prepareRollover(state: State, today: string): {
  day: string
  elapsed: number
  missed: string[]
  rows: DailyStatsRow[]
  prevDay: Record<string, number>
} {
  const day = state.day
  const elapsed = daysBetween(day, today)
  const missed: string[] = []
  for (let i = 1; i < elapsed; i++) missed.push(addDays(day, i))

  const act = state.activity[day] ?? {}
  const rows: DailyStatsRow[] = []
  const prevDay: Record<string, number> = {}
  for (const [id, t] of Object.entries(state.repos)) {
    const stars = t[1] - t[3]
    const perDay = elapsed > 0 && stars > 0 ? Math.round(stars / elapsed) : 0
    if (perDay > 0) prevDay[id] = perDay
    if (stars >= DAILY_MIN_STARS) {
      const a = act[id] ?? [0, 0, 0, 0]
      rows.push([Number(id), day, stars, Math.max(0, t[2] - t[4]), a[3], a[2]])
    }
    t[3] = t[1]
    t[4] = t[2]
  }
  state.prevDay = prevDay
  if (missed.length) {
    (state.gaps ??= {})[day] = missed
    // Star-history repair (gap-fill.ts): only repos with a lump row can be wrong; the rest gained under
    // DAILY_MIN_STARS on every one of these days. Biggest lumps first.
    const queue = [...rows].sort((a, b) => b[2] - a[2] || a[0] - b[0]).map((r) => r[0])
    ;(state.gapFill ??= {})[day] = { days: [day, ...missed], missed, queue, failed: [] }
  }
  return { day, elapsed, missed, rows, prevDay }
}

/** Share of yesterday still inside the rolling 24-hour window at `now` on UTC `today`. */
export function prevDayShare(now: Date, today = utcDay(now)): number {
  return 1 - (now.getTime() - Date.parse(`${today}T00:00:00Z`)) / DAY_MS
}

/** Rolling 24-hour star gain: stars since 00:00 UTC plus the remaining share of `prevDay`. */
export function rollingTodayGain(sinceMidnight: number, prevDayGain: number, share: number): number {
  return Math.max(0, sinceMidnight) + Math.round(prevDayGain * share)
}
