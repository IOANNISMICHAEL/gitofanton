// IndexNow (Bing, Yandex, Seznam, Naver and others share submissions): after each deploy, tell them
// which pages are new, plus the main pages once a day, so they are crawled within hours.
// The key is public by design: search engines check it at https://gitofanton.com/{key}.txt.
//
//   node pipeline/src/indexnow.ts web/out/sitemap.xml
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { kvGet, kvPut } from './cf.ts'
import { chunk, gunzipJson, gzipJson } from './util.ts'

export const INDEXNOW_KEY = '08bb884e89f8bdeb6bc74e756618fb6b'
export const INDEXNOW_BATCH = 500 // small batches so partial progress is saved on rate-limit/failure
export const INDEXNOW_DAILY_CAP = 5_000 // max new URLs per UTC day (never dump 150k at once)
const HOST = 'gitofanton.com'
const ENDPOINT = 'https://api.indexnow.org/indexnow'
const KV_KEY = 'indexnow'

export type IndexNowState = { day: string; sent: string[]; sentToday?: number }
export type SitemapEntry = { loc: string; lastmod: string }

/** Pages whose content changes every run: resubmitted once a day, not every 4 hours. */
export const isMainPage = (url: string) => new URL(url).pathname.split('/').filter(Boolean).length <= 1

/**
 * Selects URLs to submit this run:
 * - Main pages already sent: once per UTC day.
 * - Unsent URLs: newest `lastmod` first, capped at `dailyCap` per UTC day (tracking `sentToday`).
 */
export function toSubmit(
  all: readonly (string | SitemapEntry)[],
  state: IndexNowState | null,
  today: string,
  dailyCap = INDEXNOW_DAILY_CAP,
) {
  const entries: SitemapEntry[] = all.map((u) => (typeof u === 'string' ? { loc: u, lastmod: '' } : u))
  const sent = new Set(state?.sent ?? [])
  const alreadyToday = state?.day === today ? (state.sentToday ?? 0) : 0
  const remaining = Math.max(0, dailyCap - alreadyToday)
  const fresh = entries
    .filter((e) => !sent.has(e.loc))
    .sort((a, b) => b.lastmod.localeCompare(a.lastmod))
    .slice(0, remaining)
    .map((e) => e.loc)
  const daily = state?.day === today ? [] : entries.filter((e) => isMainPage(e.loc) && sent.has(e.loc)).map((e) => e.loc)
  return [...new Set([...daily, ...fresh])]
}

function parseUrlSetEntries(xml: string, out: Map<string, string>) {
  for (const m of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const loc = m[1].match(/<loc>([^<]+)<\/loc>/)?.[1]
    if (!loc) continue
    const lastmod = m[1].match(/<lastmod>([^<]+)<\/lastmod>/)?.[1] ?? ''
    const prev = out.get(loc)
    if (prev === undefined || lastmod > prev) out.set(loc, lastmod)
  }
}

/**
 * Extracts every page `{ loc, lastmod }` from a sitemap file. Supports both a `<sitemapindex>`
 * (resolving local child sitemaps under the same directory) and a plain `<urlset>`.
 */
export function readSitemapEntries(sitemapPath: string, host = HOST): SitemapEntry[] {
  const xml = readFileSync(sitemapPath, 'utf8')
  const out = new Map<string, string>()
  if (!/<sitemapindex[\s>]/.test(xml)) {
    parseUrlSetEntries(xml, out)
    return [...out.entries()].map(([loc, lastmod]) => ({ loc, lastmod }))
  }
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])
  const root = resolve(dirname(sitemapPath))
  const prefix = `https://${host}/`
  for (const childUrl of locs) {
    if (!childUrl.startsWith(prefix)) continue
    const rel = childUrl.slice(prefix.length)
    const childPath = resolve(join(root, rel))
    if (!childPath.startsWith(`${root}/`) || !existsSync(childPath)) continue
    parseUrlSetEntries(readFileSync(childPath, 'utf8'), out)
  }
  return [...out.entries()].map(([loc, lastmod]) => ({ loc, lastmod }))
}

export function readSitemapUrls(sitemapPath: string, host = HOST): string[] {
  return readSitemapEntries(sitemapPath, host).map((e) => e.loc)
}

export type BatchPost = (urlList: string[]) => Promise<{ ok: boolean; status: number; detail?: string }>

/**
 * Submits `urls` in small batches (`batchSize`), recording each accepted batch as it succeeds.
 * Stops on the first failed batch so later runs resume from what was not yet accepted.
 */
export async function submitBatches(
  urls: string[],
  post: BatchPost,
  batchSize = INDEXNOW_BATCH,
): Promise<{ accepted: string[]; failedStatus?: number }> {
  const accepted: string[] = []
  for (const urlList of chunk(urls, batchSize)) {
    const res = await post(urlList)
    if (res.ok) {
      accepted.push(...urlList)
    } else {
      console.log(`::warning::IndexNow returned ${res.status} for ${urlList.length} URLs: ${(res.detail ?? '').slice(0, 300)}`)
      return { accepted, failedStatus: res.status }
    }
  }
  return { accepted }
}

async function postBatch(urlList: string[]): Promise<{ ok: boolean; status: number; detail?: string }> {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host: HOST, key: INDEXNOW_KEY, keyLocation: `https://${HOST}/${INDEXNOW_KEY}.txt`, urlList }),
  })
  // 200 = accepted, 202 = accepted, key check pending (first submissions).
  if (res.status === 200 || res.status === 202) return { ok: true, status: res.status }
  return { ok: false, status: res.status, detail: await res.text() }
}

async function main() {
  const sitemap = process.argv[2]
  if (!sitemap) throw new Error('usage: indexnow.ts <sitemap.xml>')
  const entries = readSitemapEntries(sitemap)
  const buf = await kvGet(KV_KEY)
  const state = buf ? gunzipJson<IndexNowState>(buf) : null
  const today = new Date().toISOString().slice(0, 10)
  const prevSent = new Set(state?.sent ?? [])
  const urls = toSubmit(entries, state, today)
  const { accepted } = await submitBatches(urls, postBatch, INDEXNOW_BATCH)
  const newlySent = accepted.filter((u) => !prevSent.has(u)).length
  const live = new Set(entries.map((e) => e.loc))
  const sent = [...new Set([...(state?.sent ?? []).filter((u) => live.has(u)), ...accepted])]
  const sentToday = (state?.day === today ? (state.sentToday ?? 0) : 0) + newlySent
  await kvPut(KV_KEY, gzipJson({ day: accepted.length ? today : (state?.day ?? ''), sent, sentToday } satisfies IndexNowState))
  console.log(`::notice::IndexNow: ${urls.length} URLs queued (${entries.length} in sitemap), ${accepted.length} accepted`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    // Never fail the deploy over IndexNow.
    console.log(`::warning::IndexNow: ${String(e instanceof Error ? e.message : e).slice(0, 300)}`)
  })
}
