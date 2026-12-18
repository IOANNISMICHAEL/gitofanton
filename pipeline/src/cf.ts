// Thin Cloudflare REST clients for D1 and KV, plus the D1 daily write-budget guard (PLAN 6.10).
import { D1_DAILY_WRITE_GUARD } from './config.ts'
import { chunk, env, log, sleep, readJson } from './util.ts'

const API = 'https://api.cloudflare.com/client/v4'

function headers(extra: Record<string, string> = {}) {
  return { authorization: `Bearer ${env('CLOUDFLARE_API_TOKEN')}`, ...extra }
}

async function cfFetch(url: string, init: RequestInit, attempt = 0): Promise<Response> {
  const res = await fetch(url, init)
  // Cloudflare's API answers in JSON; an HTML page means an edge or upstream error: retry it too.
  const html = /text\/html/i.test(res.headers.get('content-type') ?? '')
  if ((res.status === 429 || res.status >= 500 || html) && attempt < 4) {
    await sleep(1000 * 2 ** attempt)
    return cfFetch(url, init, attempt + 1)
  }
  return res
}

// ---------- D1 ----------

type D1Meta = { rows_read?: number; rows_written?: number }
type D1Result<T> = { results: T[]; meta: D1Meta }

let writtenThisRun = 0
let readThisRun = 0
let writtenTodayBefore = 0
let guard = D1_DAILY_WRITE_GUARD

/**
 * Seed the guard with the rows this job already wrote today (kept in KV). Each job has its own
 * share of the free 100k/day so they never need to coordinate: data.yml and discover.yml.
 */
export function initWriteBudget(alreadyWrittenToday: number, dailyGuard = D1_DAILY_WRITE_GUARD) {
  writtenTodayBefore = alreadyWrittenToday
  guard = dailyGuard
}

/** Rows that can still be written today under this job's guard. */
export const writeBudgetLeft = () => guard - writtenTodayBefore - writtenThisRun

/** Rows this run may read before D1 calls are refused (Infinity = no cap). D1 free tier: 5M reads/day for all jobs. */
let readCap = Infinity
export const setReadCap = (rows: number) => {
  readCap = rows
}

/** `readThisRun` at which the current step must stop. Each step gets its own share, so a heavy one can't starve the rest. */
let stepReadEnd = Infinity
export const startStepReads = (rows: number) => {
  stepReadEnd = readThisRun + rows
}

/** Rows the current step may still read (Infinity = no cap). */
export const readBudgetLeft = () => Math.min(readCap, stepReadEnd) - readThisRun

export const d1Usage = () => ({ writtenThisRun, readThisRun, writtenToday: writtenTodayBefore + writtenThisRun })

/** Today's write budget is used up: not a failure, the work resumes on the next day's run. */
export class WriteBudgetError extends Error {}

/** Cloudflare refused the query: the account's free daily D1 limit is used up until 00:00 UTC. */
export class D1LimitError extends WriteBudgetError {}

/**
 * The current step (or the whole run) used its read allowance: only this step stops.
 * Deliberately not a WriteBudgetError, which stops the run.
 */
export class ReadCapError extends Error {}

/**
 * Checked before a query, so a finished query's rows are never thrown away. A query's cost is only
 * known afterwards: one step can pass its allowance by at most one query.
 */
function assertReadBudget() {
  if (readThisRun >= readCap) throw new ReadCapError(`D1 read cap: ${readThisRun} rows read this run (cap ${readCap})`)
  if (readThisRun >= stepReadEnd) throw new ReadCapError(`D1 read cap: this step used its read allowance (${readThisRun} rows read this run)`)
}

/** Stop before writing if `estimatedRows` would push today's total past the guard. */
export function assertWriteBudget(estimatedRows: number) {
  const projected = writtenTodayBefore + writtenThisRun + estimatedRows
  if (projected > guard) {
    throw new WriteBudgetError(`D1 write guard: ${projected} rows today would exceed ${guard}`)
  }
}

export async function d1<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<D1Result<T>> {
  assertReadBudget()
  const url = `${API}/accounts/${env('CLOUDFLARE_ACCOUNT_ID')}/d1/database/${env('D1_DATABASE_ID')}/query`
  const res = await cfFetch(url, {
    method: 'POST',
    headers: headers({ 'content-type': 'application/json' }),
    body: JSON.stringify({ sql, params }),
  })
  const body = await readJson<{ success: boolean; errors?: unknown; result?: D1Result<T>[] }>(res, 'Cloudflare D1 API')
  // 7500: free tier daily rows read or written exceeded (resets at 00:00 UTC).
  if (JSON.stringify(body.errors ?? '').includes('"code":7500')) throw new D1LimitError(`Cloudflare D1 daily limit reached: ${JSON.stringify(body.errors).slice(0, 200)}`)
  if (!res.ok || !body.success || !body.result?.[0]) {
    throw new Error(`D1 query failed (${res.status}): ${JSON.stringify(body.errors)}: ${sql.slice(0, 120)}`)
  }
  const r = body.result[0]
  writtenThisRun += r.meta?.rows_written ?? 0
  readThisRun += r.meta?.rows_read ?? 0
  return r
}

/**
 * Write many rows with one statement per chunk: `sql` must read rows from `json_each(?1)`.
 * `writeFactor` = rows written per row: the table plus every index the statement touches.
 */
export async function d1BulkWrite(sql: string, rows: unknown[], rowsPerChunk = 500, writeFactor = 2, extraParams: unknown[] = []) {
  if (rows.length === 0) return
  assertWriteBudget(rows.length * writeFactor)
  for (const part of chunk(rows, rowsPerChunk)) await d1(sql, [JSON.stringify(part), ...extraParams])
}

// ---------- KV ----------

function kvUrl(key: string) {
  return `${API}/accounts/${env('CLOUDFLARE_ACCOUNT_ID')}/storage/kv/namespaces/${env('KV_NAMESPACE_ID')}/values/${encodeURIComponent(key)}`
}

export async function kvGet(key: string): Promise<Buffer | null> {
  const res = await cfFetch(kvUrl(key), { headers: headers() })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`KV get ${key} failed (${res.status}): ${await res.text()}`)
  return Buffer.from(await res.arrayBuffer())
}

export async function kvPut(key: string, value: Buffer) {
  const res = await cfFetch(kvUrl(key), {
    method: 'PUT',
    headers: headers({ 'content-type': 'application/octet-stream' }),
    body: new Uint8Array(value),
  })
  if (!res.ok) throw new Error(`KV put ${key} failed (${res.status}): ${await res.text()}`)
  log(`kv put ${key}`, { bytes: value.length })
}
