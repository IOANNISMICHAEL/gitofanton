// Phase 0 step 7 (0.2d): repair days a missed run left wrong, from GitHub's daily star history.
// A rollover after missed runs books the whole gain to one "lump" day and records the missed days
// (rollover.ts). Here each affected repo's real per-day counts replace the lump and fill the missed days:
// one REST call per repo, a capped number per run, resumed from KV state until the queue is empty.
import { DAILY_MIN_STARS, GAP_FILL_CAP, GAP_FILL_CONCURRENCY, GAP_FILL_RESERVE_WRITES, GAP_FILL_REST_RESERVE } from './config.ts'
import { d1, d1BulkWrite, writeBudgetLeft } from './cf.ts'
import { RateLimited, restGet, restStats } from './github.ts'
import type { GapJob, State } from './state.ts'
import { DAY_MS, addDays, chunk, log, mapLimit } from './util.ts'

/** One week of `GET /repos/{owner}/{repo}/stargazers/history`: `week` is a Sunday 00:00 UTC in unix seconds. */
export type HistoryWeek = { week: number; total: number; days: number[] }

/** The one-time repair of 29 Nov-3 Dec 2026 (no successful full run on 30 Nov, 2 Dec, 3 Dec; 29 Nov and 1 Dec hold the lumps). */
export const BACKFILL_ID = 'backfill-2026-11-29'
export const BACKFILL_DAYS = ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']
export const BACKFILL_MISSED = ['2026-11-30', '2026-12-02', '2026-12-03']
/** A response that is not a history array (GitHub still computing it) is retried this many runs. */
export const MAX_TRIES = 3
/** Jobs whose repos have no history are kept (their days show as gaps) until they leave the chart window. */
export const KEEP_FAILED_DAYS = 90

const UPSERT_STARS = `
INSERT INTO daily_stats (repo_id, day, stars, forks, pushes, issues)
SELECT value->>0, value->>1, value->>2, 0, 0, 0 FROM json_each(?1) WHERE true
ON CONFLICT(repo_id, day) DO UPDATE SET stars = excluded.stars`
// Days under DAILY_MIN_STARS are never stored, so a lump replaced by a small true count is removed.
const DELETE_DAYS = `
DELETE FROM daily_stats WHERE (repo_id, day) IN (SELECT value->>0, value->>1 FROM json_each(?1))`

/** UTC day → stars from a history response; null when the body is not a history array. */
export function historyByDay(body: unknown): Map<string, number> | null {
  if (!Array.isArray(body)) return null
  const out = new Map<string, number>()
  for (const w of body as HistoryWeek[]) {
    if (typeof w?.week !== 'number' || !Array.isArray(w.days)) return null
    w.days.forEach((v, i) => {
      if (typeof v === 'number') out.set(new Date(w.week * 1000 + i * DAY_MS).toISOString().slice(0, 10), v)
    })
  }
  return out
}

/** The job's days with their true counts, or null when the history does not cover every one of them. */
export function jobValues(job: GapJob, byDay: Map<string, number>): [string, number][] | null {
  const vals: [string, number][] = []
  for (const d of job.days) {
    const v = byDay.get(d)
    if (v === undefined) return null
    vals.push([d, v])
  }
  return vals
}

/** Unfilled gap days for a repo (oldest first, from `since`): missed days of jobs still waiting on it or without history for it. */
export function gapDaysFor(jobs: State['gapFill'], repoId: number, since = ''): string[] {
  const days = new Set<string>()
  for (const j of Object.values(jobs ?? {})) {
    if (!j.queue?.includes(repoId) && !j.failed.includes(repoId)) continue
    for (const d of j.missed) if (d >= since) days.add(d)
  }
  return [...days].sort()
}

/**
 * Jobs to work on: rollovers since this code shipped create theirs (rollover.ts); gaps recorded before
 * (`state.gaps` without a job) and the 29 Nov-3 Dec backfill get one with `queue: null`, built on first use.
 */
export function ensureJobs(state: State) {
  const jobs = (state.gapFill ??= {})
  for (const [day, missed] of Object.entries(state.gaps ?? {})) {
    if (!jobs[day] && missed.length) jobs[day] = { days: [day, ...missed], missed, queue: null, failed: [] }
  }
  if (state.backfill1129 !== 'done') {
    jobs[BACKFILL_ID] ??= { days: BACKFILL_DAYS, missed: BACKFILL_MISSED, queue: null, failed: [] }
    state.backfill1129 = 'done'
  }
  return jobs
}

/**
 * Queue for a job without one: repos with an item page that have a stored row in the job's days
 * (a repo without a row gained under DAILY_MIN_STARS on every one of them, so nothing is wrong).
 * PK-indexed: one bounded query per 2000 ids, largest stored total first.
 */
async function buildQueue(job: GapJob, pageRepoIds: number[]): Promise<number[]> {
  const found: [number, number][] = []
  const first = job.days[0]
  const last = job.days[job.days.length - 1]
  for (const ids of chunk(pageRepoIds, 2000)) {
    const r = await d1<{ repo_id: number; s: number }>(
      'SELECT repo_id, SUM(stars) AS s FROM daily_stats WHERE repo_id IN (SELECT value FROM json_each(?1)) AND day BETWEEN ?2 AND ?3 GROUP BY repo_id',
      [JSON.stringify(ids), first, last],
    )
    for (const row of r.results) found.push([row.repo_id, row.s])
  }
  return found.sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([id]) => id)
}

type Outcome = { kind: 'filled'; vals: [string, number][] } | { kind: 'failed' } | { kind: 'retry' } | { kind: 'stop' } | { kind: 'drop' }

async function fetchOne(fullName: string, job: GapJob): Promise<Outcome> {
  let body: unknown
  try {
    body = await restGet<unknown>(`/repos/${fullName}/stargazers/history`)
  } catch (e) {
    if (e instanceof RateLimited) return { kind: 'stop' }
    return { kind: 'retry' } // 5xx after retries, HTML error page: try again on a later run
  }
  if (body === null) return { kind: 'failed' } // 404: no history page for this repo
  const byDay = historyByDay(body)
  if (!byDay) return { kind: 'retry' }
  const vals = jobValues(job, byDay)
  return vals ? { kind: 'filled', vals } : { kind: 'failed' }
}

async function writeValues(filled: [number, [string, number][]][]) {
  const upserts: [number, string, number][] = []
  const deletes: [number, string][] = []
  for (const [id, vals] of filled) {
    for (const [day, v] of vals) {
      if (v >= DAILY_MIN_STARS) upserts.push([id, day, v])
      else deletes.push([id, day])
    }
  }
  await d1BulkWrite(UPSERT_STARS, upserts, 1000, 1)
  await d1BulkWrite(DELETE_DAYS, deletes, 1000, 1)
  return upserts.length + deletes.length
}

export type FillOptions = {
  today: string
  names: Map<number, string> // repo id → owner/name for every tracked repo (from the repos read this run)
  pageRepoIds: number[] // repos with an item page: queues for jobs built on first use
  cap?: number
  concurrency?: number
  restReserve?: number
}

/**
 * Work through the gap jobs, oldest first, for at most `cap` repos. Stops early, leaving the rest queued,
 * when GitHub's REST budget runs low or D1's write guard has no room. Returns the repos whose rows changed.
 */
export async function fillGaps(state: State, opts: FillOptions) {
  const cap = opts.cap ?? GAP_FILL_CAP
  const reserve = opts.restReserve ?? GAP_FILL_REST_RESERVE
  const jobs = ensureJobs(state)
  const changed = new Set<number>()
  const stats = { jobs: Object.keys(jobs).length, fetched: 0, filled: 0, failed: 0, left: 0, rowsWritten: 0, restRemaining: -1 }
  let budget = cap
  let stopped = false
  const lowRest = () => restStats.remaining >= 0 && restStats.remaining < reserve

  // Every job gets its queue at once, even with no budget left, so its repos' days show as gaps until filled.
  for (const job of Object.values(jobs)) job.queue ??= await buildQueue(job, opts.pageRepoIds)
  // Oldest days first (the backfill id sorts by its own first day).
  for (const [key, job] of Object.entries(jobs).sort((a, b) => a[1].days[0].localeCompare(b[1].days[0]))) {
    if (!job.queue) continue
    while (job.queue.length && budget > 0 && !stopped) {
      if (lowRest()) {
        stopped = true
        break
      }
      // Each repo can need one row per job day: never fetch more than the write guard can store.
      const room = Math.floor((writeBudgetLeft() - GAP_FILL_RESERVE_WRITES) / job.days.length)
      const n = Math.min(budget, room, 100, job.queue.length)
      if (n <= 0) {
        stopped = true
        break
      }
      const batch = job.queue.slice(0, n)
      const outcomes = await mapLimit(batch, opts.concurrency ?? GAP_FILL_CONCURRENCY, async (id): Promise<Outcome> => {
        const name = opts.names.get(id)
        if (!name) return { kind: 'drop' } // no longer tracked: no page to show it on
        return fetchOne(name, job)
      })
      const filled: [number, [string, number][]][] = []
      const done = new Set<number>()
      outcomes.forEach((o, i) => {
        const id = batch[i]
        if (o.kind === 'stop') {
          stopped = true
          return
        }
        if (o.kind === 'drop') {
          done.add(id)
          return
        }
        stats.fetched++
        if (o.kind === 'filled') filled.push([id, o.vals])
        else if (o.kind === 'failed') {
          job.failed.push(id)
          done.add(id)
          stats.failed++
        } else {
          const tries = (job.tries ??= {})
          tries[id] = (tries[id] ?? 0) + 1
          if (tries[id] >= MAX_TRIES) {
            delete tries[id]
            job.failed.push(id)
            done.add(id)
            stats.failed++
          }
        }
      })
      stats.rowsWritten += await writeValues(filled)
      for (const [id] of filled) {
        done.add(id)
        changed.add(id)
        if (job.tries) delete job.tries[id]
      }
      stats.filled += filled.length
      budget -= batch.length
      // Retries go to the back of the queue so one slow repo can't block the rest.
      const retry = batch.filter((id, i) => !done.has(id) && outcomes[i].kind === 'retry')
      const untouched = batch.filter((id, i) => !done.has(id) && outcomes[i].kind === 'stop')
      job.queue = [...untouched, ...job.queue.slice(n), ...retry]
      if (retry.length === batch.length) break // nothing progresses on this job this run
    }
    finishJob(state, key, opts.today)
  }
  for (const j of Object.values(jobs)) stats.left += j.queue?.length ?? 0
  stats.restRemaining = restStats.remaining
  log('gap-fill', stats)
  return changed
}

/** Drop a job once every repo is filled (and its `state.gaps` record), or once its unfillable days leave the chart. */
function finishJob(state: State, key: string, today: string) {
  const job = state.gapFill![key]
  if (job.queue === null || job.queue.length) return
  const expired = job.missed[job.missed.length - 1] < addDays(today, -KEEP_FAILED_DAYS)
  if (job.failed.length && !expired) return
  delete state.gapFill![key]
  if (state.gaps) delete state.gaps[key]
}
