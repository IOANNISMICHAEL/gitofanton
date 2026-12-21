// Weekly private dump of the share counts (phase 1, 1.3): Analytics Engine keeps data for 3 months, the
// Phase 4 check needs it longer. The first data run of each week (Monday 00:00 UTC) writes the previous
// week's daily counts to KV ("counts:<monday>"), which is private. Nothing goes to web/public, the repo
// or the public Actions log (it prints row counts only).
import { kvPut } from './cf.ts'
import { addDays, env, gzipJson, log, readJson, utcDay } from './util.ts'

/** Must match wrangler.jsonc analytics_engine_datasets. */
export const EVENTS_DATASET = 'gitofanton_events'

export type CountRow = { day: string; event: string; path: string; detail: string; n: number }

/** Monday (UTC) of the week `now` is in. */
export function weekStart(now: Date): string {
  const day = utcDay(now)
  const dow = (now.getUTCDay() + 6) % 7 // Monday = 0
  return addDays(day, -dow)
}

/** Caps a week's dump (~100 bytes a row: ~5 MB of JSON, far under KV's 25 MiB value limit) if spam gets through. */
export const COUNTS_ROW_LIMIT = 50_000
/** Analytics Engine keeps 3 months: at most this many missed weeks are caught up. */
export const COUNTS_MAX_WEEKS = 12

/** Rows kept per day: a capped week keeps the top counts of all 7 days, never drops later days. */
export const COUNTS_DAY_LIMIT = Math.floor(COUNTS_ROW_LIMIT / 7)

export type EventScope = 'all' | 'core' | 'og'

/**
 * Counts per event, page and detail for one day, biggest first. Dates are YYYY-MM-DD (validated: they go into SQL).
 * `scope: 'core'` queries non-`og` events (badge, click, mcp, etc.) so high-cardinality `/og/` traffic can never evict them.
 */
export function countsSql(from: string, to: string, limit = COUNTS_DAY_LIMIT, scope: EventScope = 'all') {
  for (const d of [from, to]) if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`bad date ${d}`)
  if (!Number.isInteger(limit) || limit < 1 || limit > COUNTS_DAY_LIMIT) throw new Error(`bad limit ${limit}`)
  const scopeFilter = scope === 'core' ? " AND blob1 != 'og'" : scope === 'og' ? " AND blob1 = 'og'" : ''
  return `SELECT formatDateTime(timestamp, '%Y-%m-%d') AS day, blob1 AS event, blob2 AS path, blob3 AS detail, SUM(_sample_interval) AS n
FROM ${EVENTS_DATASET}
WHERE timestamp >= toDateTime('${from} 00:00:00') AND timestamp < toDateTime('${to} 00:00:00')${scopeFilter}
GROUP BY day, event, path, detail
ORDER BY n DESC
LIMIT ${limit}
FORMAT JSON`
}

async function query(sql: string): Promise<CountRow[]> {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env('CLOUDFLARE_ACCOUNT_ID')}/analytics_engine/sql`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env('CLOUDFLARE_API_TOKEN')}` },
    body: sql,
  })
  if (!res.ok) throw new Error(`Analytics Engine SQL API ${res.status} (the token needs Account Analytics: Read)`)
  const body = await readJson<{ data?: Record<string, unknown>[] }>(res, 'Analytics Engine SQL API')
  return (body.data ?? []).map((r) => ({ day: String(r.day), event: String(r.event), path: String(r.path), detail: String(r.detail ?? ''), n: Number(r.n) }))
}

/**
 * `lastWeek`: the Monday already dumped (KV state). Dumps every finished week after it (oldest first, at
 * most COUNTS_MAX_WEEKS back). Returns the last Monday stored, or `lastWeek` when nothing ran.
 */
export async function dumpCounts(now: Date, lastWeek: string | undefined, run = query, put = kvPut): Promise<string | undefined> {
  const thisWeek = weekStart(now)
  const oldest = addDays(thisWeek, -7 * COUNTS_MAX_WEEKS)
  let from = lastWeek && lastWeek >= oldest ? addDays(lastWeek, 7) : lastWeek ? oldest : addDays(thisWeek, -7)
  let done = lastWeek
  for (; from < thisWeek; from = addDays(from, 7)) {
    const to = addDays(from, 7)
    const rows: CountRow[] = []
    let truncated = false
    for (let d = from; d < to; d = addDays(d, 1)) {
      const next = addDays(d, 1)
      // Query non-og events (badge, click, mcp, etc.) first so crawler/high-cardinality og rows never evict them.
      const core = await run(countsSql(d, next, COUNTS_DAY_LIMIT, 'core'))
      rows.push(...core)
      const ogLimit = COUNTS_DAY_LIMIT - core.length
      if (core.length >= COUNTS_DAY_LIMIT || ogLimit <= 0) {
        truncated = true
      } else {
        const og = await run(countsSql(d, next, ogLimit, 'og'))
        if (og.length >= ogLimit) truncated = true
        rows.push(...og)
      }
    }
    await put(`counts:${from}`, gzipJson({ from, to, generatedAt: now.toISOString(), dataset: EVENTS_DATASET, rows, truncated }))
    log('counts dump', { week: from, rows: rows.length })
    if (truncated) console.log(`::warning::counts dump ${from} hit the ${COUNTS_DAY_LIMIT}-rows-a-day cap: the smallest counts of a day are cut`)
    done = from
  }
  return done
}
