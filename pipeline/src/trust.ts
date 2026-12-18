// Trust layer (PLAN v2 §7): content blocklist and the fake-star burst check.
//
// GitHub restricts stargazer lists to repo admins (FORBIDDEN), so the check uses only data the pipeline
// already has: each finalized day's star and fork gain (snapshots) and GH Archive issue/PR/push counts.
// Evidence is recorded at the day rollover and judged again on every run (see config.ts BURST_*).
import { readFileSync } from 'node:fs'
import {
  BURST_BASELINE_MULTIPLE, BURST_KEEP_DAYS, BURST_LATE_ROLLOVER_HOURS, BURST_MIN_DAY_GAIN, BURST_STARS_PER_ACTIVITY, BURST_STARS_PER_FORK,
} from './config.ts'
import type { DailyStatsRow } from './rollover.ts'
import type { State, Windows } from './state.ts'
import { addDays } from './util.ts'

// ---------- blocklist ----------

type Blocklist = { terms: string[]; repos: string[] }

export function loadBlocklist(): Blocklist {
  return JSON.parse(readFileSync(new URL('../../config/blocklist.json', import.meta.url), 'utf8')) as Blocklist
}

export function makeBlocker(b: Blocklist) {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?<![a-z0-9])(?:${b.terms.map(escape).join('|')})(?![a-z0-9])`, 'i')
  const repos = new Set(b.repos.map((r) => r.toLowerCase()))
  return (r: { fullName: string; description: string | null }) =>
    repos.has(r.fullName.toLowerCase()) || re.test(r.fullName.replace(/[-_./]/g, ' ')) || (!!r.description && re.test(r.description))
}

// ---------- burst check (pure) ----------

/** One finalized day on which a repo gained far more stars than usual. Kept in state.trust by repo id. */
export type Spike = {
  d: string // UTC day
  s: number // stars gained that day
  f: number // forks gained that day
  a: number // GH Archive issues, PRs and pushes that day
  b: number // average daily stars over the 30 days before
}

/** Days whose totals are not one real day: catch-up (lump) days and the missed days before them (which may be filled late). */
export function excludedDays(gaps: Record<string, string[]> | undefined): Set<string> {
  const out = new Set<string>()
  for (const [day, missed] of Object.entries(gaps ?? {})) {
    out.add(day)
    for (const m of missed) out.add(m)
  }
  return out
}

/**
 * Called right after prepareRollover with the rows it returned. Records spikes on the finalized day,
 * unless that day's totals cover more than one day: a rollover after missed days (elapsed > 1), a
 * rollover late in the next day (its snapshot already counts hours of the next day), or a gap day.
 */
export function recordSpikes(
  trust: Record<string, Spike[]>,
  rows: DailyStatsRow[],
  sums: Windows['sums'],
  opts: { day: string; elapsed: number; hoursAfterMidnight: number; excluded: Set<string> },
): number {
  if (opts.elapsed !== 1 || opts.hoursAfterMidnight > BURST_LATE_ROLLOVER_HOURS || opts.excluded.has(opts.day)) return 0
  let recorded = 0
  for (const [id, day, stars, forks, pushes, issues] of rows) {
    if (day !== opts.day || stars < BURST_MIN_DAY_GAIN) continue
    const baseline = (sums[id]?.[1] ?? 0) / 30
    if (stars < BURST_BASELINE_MULTIPLE * baseline) continue
    // State from before step 9 may still hold an old verdict object here: replace it.
    if (!Array.isArray(trust[id])) trust[id] = []
    const list = trust[id]
    const spike: Spike = { d: day, s: stars, f: forks, a: pushes + issues, b: Math.round(baseline * 10) / 10 }
    const i = list.findIndex((x) => x.d === day)
    if (i >= 0) list[i] = spike
    else list.push(spike)
    recorded++
  }
  return recorded
}

/** GH Archive activity that arrived after the rollover still counts while its day is held in state. */
export function refreshActivity(trust: Record<string, Spike[]>, activity: State['activity']) {
  for (const [id, list] of Object.entries(trust)) {
    if (!Array.isArray(list)) continue
    for (const sp of list) {
      const a = activity[sp.d]?.[id]
      if (a) sp.a = Math.max(sp.a, a[2] + a[3])
    }
  }
}

/** Why a spike is a burst, or null. Explainable: big jump, almost no forks, almost no activity. */
export function judgeSpike(sp: Spike): string | null {
  if (sp.s < BURST_MIN_DAY_GAIN || sp.s < BURST_BASELINE_MULTIPLE * sp.b) return null
  if (sp.f * BURST_STARS_PER_FORK >= sp.s || sp.a * BURST_STARS_PER_ACTIVITY >= sp.s) return null
  const usual = sp.b >= 1 ? ` (${Math.round(sp.s / sp.b)}× its usual day)` : ''
  return `Burst: +${sp.s} stars on ${sp.d}${usual} with ${sp.f} new fork${sp.f === 1 ? '' : 's'} and ${sp.a} issues, PRs or pushes`
}

/**
 * Runs every run. Prunes state.trust (old stargazer-check verdicts, spikes older than BURST_KEEP_DAYS,
 * spikes on gap or catch-up days) and returns repo id → reason for repos flagged now. A spike is judged
 * only once GH Archive has processed its whole day, so late activity can't make it look idle.
 */
export function burstVerdicts(
  trust: Record<string, unknown>,
  opts: { today: string; excluded: Set<string>; lastHour: string | null },
): { flags: Map<string, string>; spikes: number; pending: number } {
  const oldest = addDays(opts.today, -BURST_KEEP_DAYS)
  const flags = new Map<string, string>()
  let spikes = 0
  let pending = 0
  for (const [id, value] of Object.entries(trust)) {
    if (!Array.isArray(value)) {
      delete trust[id] // verdict of the removed stargazer checks
      continue
    }
    const list = (value as Spike[]).filter((sp) => sp.d >= oldest && !opts.excluded.has(sp.d)).sort((a, b) => a.d.localeCompare(b.d))
    if (!list.length) {
      delete trust[id]
      continue
    }
    trust[id] = list
    spikes += list.length
    for (const sp of list) {
      if (!opts.lastHour || opts.lastHour < `${sp.d}T23`) {
        pending++
        continue
      }
      const reason = judgeSpike(sp)
      if (reason) flags.set(id, reason) // sorted by day, so the most recent flagged spike wins
    }
  }
  return { flags, spikes, pending }
}
