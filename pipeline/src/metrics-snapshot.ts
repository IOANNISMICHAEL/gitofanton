// Monthly Phase 4 metrics snapshot: the numbers the go/no-go decision reads, stored privately in KV
// ("snapshot:<label>"). Nothing goes to web/public, the repo or the public Actions log (it prints the key
// and which sources worked, never the numbers).
//
// Sources: D1 (confirmed signups), Analytics Engine (badge loads, distinct badged items, preview loads,
// outbound clicks, MCP calls), Cloudflare Web Analytics RUM (human visits, page loads, top referrers with
// bot: 0), and Cloudflare zone analytics (raw edge requests/page views). Any unavailable source is stored
// as { error } so one failure never loses the others.
import { pathToFileURL } from 'node:url'
import { d1, kvPut } from './cf.ts'
import { EVENTS_DATASET } from './counts-dump.ts'
import { addDays, env, log, readJson, utcDay } from './util.ts'

const API = 'https://api.cloudflare.com/client/v4'
export const SITE_HOST = 'gitofanton.com'

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

/** The 20th the Phase 4 clock runs on (Phase 1 went live 2026-12-20). */
export const SNAPSHOT_DAY = 20

const monthBefore = (day: string) => `${addDays(`${day.slice(0, 7)}-01`, -1).slice(0, 7)}${day.slice(7)}`

/** The last finished window [20th, next 20th): run on the 21st, it covers the month just ended. Label = end month. */
export function lastWindow(now: Date): { from: string; to: string; label: string } {
  const today = utcDay(now)
  let to = `${today.slice(0, 8)}${SNAPSHOT_DAY}`
  if (today <= to) to = monthBefore(to)
  return { from: monthBefore(to), to, label: to.slice(0, 7) }
}

/** Period from inputs: both dates given (baseline) or the last window. Validated: dates go into SQL. */
export function period(now: Date, from?: string, to?: string) {
  if (!from && !to) return lastWindow(now)
  if (!from || !to || !DAY_RE.test(from) || !DAY_RE.test(to) || from >= to) throw new Error(`bad period ${from}..${to}`)
  return { from, to, label: `${from}_${to}` }
}

const range = (from: string, to: string) =>
  `timestamp >= toDateTime('${from} 00:00:00') AND timestamp < toDateTime('${to} 00:00:00')`

export function eventTotalsSql(from: string, to: string) {
  return `SELECT blob1 AS event, SUM(_sample_interval) AS n FROM ${EVENTS_DATASET} WHERE ${range(from, to)} GROUP BY event FORMAT JSON`
}

/** Per value of one blob for one event, biggest first (badge paths, MCP tool names). */
export function breakdownSql(event: 'badge' | 'mcp', blob: 'blob2' | 'blob3', from: string, to: string, limit: number) {
  return `SELECT ${blob} AS key, SUM(_sample_interval) AS n FROM ${EVENTS_DATASET} WHERE ${range(from, to)} AND blob1 = '${event}' GROUP BY key ORDER BY n DESC LIMIT ${limit} FORMAT JSON`
}

type Row = Record<string, unknown>
export type Runner = {
  sql(q: string): Promise<Row[]>
  graphql(q: string, vars: Record<string, unknown>): Promise<Row>
  /** D1 query (signups). */
  d1(q: string, params: unknown[]): Promise<Row[]>
}

export async function collectSignups(run: Runner, from: string, to: string) {
  const [r] = await run.d1(
    `SELECT
      SUM(CASE WHEN status = 'confirmed' AND COALESCE(confirmed_at, created_at) >= ?1 AND COALESCE(confirmed_at, created_at) < ?2 THEN 1 ELSE 0 END) AS period,
      SUM(CASE WHEN status = 'confirmed' AND COALESCE(confirmed_at, created_at) < ?2 THEN 1 ELSE 0 END) AS total,
      SUM(CASE WHEN status = 'pending' AND created_at < ?2 THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status = 'unsubscribed' AND created_at < ?2 THEN 1 ELSE 0 END) AS unsubscribed
    FROM subscribers
    WHERE created_at < ?2`,
    [`${from}T00:00:00.000Z`, `${to}T00:00:00.000Z`],
  )
  return {
    period: Number(r?.period ?? 0),
    totalAtEnd: Number(r?.total ?? 0),
    pending: Number(r?.pending ?? 0),
    unsubscribed: Number(r?.unsubscribed ?? 0),
  }
}

/** Cap on distinct badged items counted (one row each). */
export const BADGE_PATH_LIMIT = 10_000

export async function collectEvents(run: Runner, from: string, to: string) {
  const totals: Record<string, number> = {}
  for (const r of await run.sql(eventTotalsSql(from, to))) totals[String(r.event)] = Number(r.n)
  const badgePaths = await run.sql(breakdownSql('badge', 'blob2', from, to, BADGE_PATH_LIMIT))
  const mcpTools = await run.sql(breakdownSql('mcp', 'blob3', from, to, 20))
  return {
    totals,
    badgeLoads: totals.badge ?? 0,
    badgedItems: badgePaths.length,
    badgedItemsCapped: badgePaths.length >= BADGE_PATH_LIMIT,
    topBadged: badgePaths.slice(0, 10).map((r) => ({ path: String(r.key), n: Number(r.n) })),
    previewLoads: totals.og ?? 0,
    outboundClicks: totals.click ?? 0,
    mcpCalls: totals.mcp ?? 0,
    mcpByTool: Object.fromEntries(mcpTools.map((r) => [String(r.key), Number(r.n)])),
  }
}

const DAILY_Q = `query($zone: string!, $from: Date!, $to: Date!) { viewer { zones(filter: { zoneTag: $zone }) {
  httpRequests1dGroups(limit: 62, filter: { date_geq: $from, date_lt: $to }) { dimensions { date } sum { requests pageViews } uniq { uniques } }
} } }`

const rumTrafficQuery = (bySiteTag: boolean) =>
  bySiteTag
    ? `query($account: string!, $from: Time!, $to: Time!, $siteTag: string!) { viewer { accounts(filter: { accountTag: $account }) {
  totals: rumPageloadEventsAdaptiveGroups(limit: 1, filter: { datetime_geq: $from, datetime_lt: $to, bot: 0, siteTag: $siteTag }) { count sum { visits } }
  byDay: rumPageloadEventsAdaptiveGroups(limit: 62, filter: { datetime_geq: $from, datetime_lt: $to, bot: 0, siteTag: $siteTag }) { dimensions { date } }
} } }`
    : `query($account: string!, $from: Time!, $to: Time!, $host: string!) { viewer { accounts(filter: { accountTag: $account }) {
  totals: rumPageloadEventsAdaptiveGroups(limit: 1, filter: { datetime_geq: $from, datetime_lt: $to, bot: 0, requestHost: $host }) { count sum { visits } }
  byDay: rumPageloadEventsAdaptiveGroups(limit: 62, filter: { datetime_geq: $from, datetime_lt: $to, bot: 0, requestHost: $host }) { dimensions { date } }
} } }`

const rumReferrersQuery = (bySiteTag: boolean) =>
  bySiteTag
    ? `query($account: string!, $from: Time!, $to: Time!, $siteTag: string!) { viewer { accounts(filter: { accountTag: $account }) {
  rumPageloadEventsAdaptiveGroups(limit: 15, filter: { datetime_geq: $from, datetime_lt: $to, bot: 0, siteTag: $siteTag }, orderBy: [sum_visits_DESC]) { count sum { visits } dimensions { refererHost } }
} } }`
    : `query($account: string!, $from: Time!, $to: Time!, $host: string!) { viewer { accounts(filter: { accountTag: $account }) {
  rumPageloadEventsAdaptiveGroups(limit: 15, filter: { datetime_geq: $from, datetime_lt: $to, bot: 0, requestHost: $host }, orderBy: [sum_visits_DESC]) { count sum { visits } dimensions { refererHost } }
} } }`

function zoneData(body: Row, field: string): Row[] {
  const zones = (body.viewer as { zones?: Row[] } | undefined)?.zones
  return (zones?.[0]?.[field] as Row[] | undefined) ?? []
}

function accountData(body: Row, field: string): Row[] {
  const accounts = (body.viewer as { accounts?: Row[] } | undefined)?.accounts
  return (accounts?.[0]?.[field] as Row[] | undefined) ?? []
}

export async function collectTraffic(run: Runner, zone: string, from: string, to: string) {
  const days = zoneData(await run.graphql(DAILY_Q, { zone, from, to }), 'httpRequests1dGroups')
  let requests = 0
  let pageViews = 0
  let dailyUniquesSum = 0
  for (const d of days) {
    const sum = d.sum as { requests?: number; pageViews?: number }
    requests += sum.requests ?? 0
    pageViews += sum.pageViews ?? 0
    dailyUniquesSum += (d.uniq as { uniques?: number }).uniques ?? 0
  }
  return { days: days.length, requests, pageViews, dailyUniquesSum }
}

/** Human visits and page loads from Cloudflare Web Analytics RUM (bot: 0). */
export async function collectRum(run: Runner, account: string, from: string, to: string, siteTag?: string | null) {
  const bySiteTag = Boolean(siteTag)
  const vars = bySiteTag
    ? { account, from: `${from}T00:00:00Z`, to: `${to}T00:00:00Z`, siteTag }
    : { account, from: `${from}T00:00:00Z`, to: `${to}T00:00:00Z`, host: SITE_HOST }
  const data = await run.graphql(rumTrafficQuery(bySiteTag), vars)
  const totals = accountData(data, 'totals')
  const byDay = accountData(data, 'byDay')
  const first = totals[0]
  return {
    days: byDay.length,
    visits: Number((first?.sum as { visits?: number } | undefined)?.visits ?? 0),
    pageLoads: Number(first?.count ?? 0),
  }
}

/** Top external referrers from Cloudflare Web Analytics RUM (bot: 0). */
export async function collectReferrers(run: Runner, account: string, from: string, to: string, siteTag?: string | null) {
  const bySiteTag = Boolean(siteTag)
  const vars = bySiteTag
    ? { account, from: `${from}T00:00:00Z`, to: `${to}T00:00:00Z`, siteTag }
    : { account, from: `${from}T00:00:00Z`, to: `${to}T00:00:00Z`, host: SITE_HOST }
  const rows = accountData(await run.graphql(rumReferrersQuery(bySiteTag), vars), 'rumPageloadEventsAdaptiveGroups')
  return rows
    .map((r) => ({
      host: String((r.dimensions as Row | undefined)?.refererHost ?? ''),
      visits: Number((r.sum as { visits?: number } | undefined)?.visits ?? 0),
      pageLoads: Number(r.count ?? 0),
    }))
    .filter((r) => r.host && r.host !== SITE_HOST && r.host !== `www.${SITE_HOST}` && r.visits > 0)
    .slice(0, 10)
}

/** One failed source never loses the others. */
async function attempt<T>(name: string, fn: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await fn()
  } catch (e) {
    const error = (e instanceof Error ? e.message : String(e)).slice(0, 300)
    console.log(`::warning::snapshot ${name} unavailable`)
    return { error }
  }
}

export type SnapshotScope = {
  account: string | null
  zone: string | null
  siteTag?: string | null
}

export async function buildSnapshot(now: Date, p: { from: string; to: string }, run: Runner, scope: SnapshotScope) {
  return {
    from: p.from,
    to: p.to,
    generatedAt: now.toISOString(),
    events: await attempt('events', () => collectEvents(run, p.from, p.to)),
    rum: scope.account ? await attempt('rum', () => collectRum(run, scope.account!, p.from, p.to, scope.siteTag)) : { error: 'no account id' },
    referrers: scope.account ? await attempt('referrers', () => collectReferrers(run, scope.account!, p.from, p.to, scope.siteTag)) : { error: 'no account id' },
    traffic: scope.zone ? await attempt('traffic', () => collectTraffic(run, scope.zone!, p.from, p.to)) : { error: 'no zone id' },
    signups: await attempt('signups', () => collectSignups(run, p.from, p.to)),
  }
}

// ---------- live runner ----------

const auth = () => ({ authorization: `Bearer ${env('CLOUDFLARE_API_TOKEN')}` })

const liveRunner: Runner = {
  async d1(q, params) {
    return (await d1(q, params)).results ?? []
  },
  async sql(q) {
    const res = await fetch(`${API}/accounts/${env('CLOUDFLARE_ACCOUNT_ID')}/analytics_engine/sql`, { method: 'POST', headers: auth(), body: q })
    if (!res.ok) throw new Error(`Analytics Engine SQL API ${res.status}`)
    return (await readJson<{ data?: Row[] }>(res, 'Analytics Engine SQL API')).data ?? []
  },
  async graphql(query, variables) {
    const res = await fetch(`${API}/graphql`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    })
    const body = await readJson<{ data?: Row; errors?: { message?: string }[] }>(res, 'GraphQL Analytics API')
    if (!res.ok || body.errors?.length || !body.data) throw new Error(`GraphQL ${res.status}: ${body.errors?.[0]?.message ?? 'no data'}`)
    return body.data
  },
}

async function zoneId(): Promise<string | null> {
  if (process.env.CLOUDFLARE_ZONE_ID) return process.env.CLOUDFLARE_ZONE_ID
  try {
    const res = await fetch(`${API}/zones?name=${SITE_HOST}`, { headers: auth() })
    const body = await readJson<{ result?: { id: string }[] }>(res, 'zones API')
    return body.result?.[0]?.id ?? null
  } catch {
    return null
  }
}

export async function runSnapshot(now = new Date()) {
  const p = period(now, process.env.SNAPSHOT_FROM || undefined, process.env.SNAPSHOT_TO || undefined)
  const snap = await buildSnapshot(now, p, liveRunner, {
    account: process.env.CLOUDFLARE_ACCOUNT_ID || null,
    zone: await zoneId(),
    siteTag: process.env.CLOUDFLARE_RUM_SITE_TAG || null,
  })
  const key = `snapshot:${p.label}`
  await kvPut(key, Buffer.from(JSON.stringify(snap)))
  const ok = (v: unknown) => (v && typeof v === 'object' && 'error' in v ? 'unavailable' : 'ok')
  log('snapshot stored', {
    key,
    events: ok(snap.events),
    rum: ok(snap.rum),
    referrers: ok(snap.referrers),
    traffic: ok(snap.traffic),
    signups: ok(snap.signups),
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runSnapshot()
}
