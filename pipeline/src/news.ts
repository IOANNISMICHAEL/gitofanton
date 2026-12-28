// Curated AI, engineering & open-source news feeds for /news/ and the weekly newsletter.
// Title, source, date and link only (never the post body).
// A feed that fails keeps its items from the last good run, so one broken feed never empties the page.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { log } from './util.ts'

export const PER_FEED = 12

export type FeedConfig = {
  id: string
  name: string
  category?: string
  url: string
  hosts?: string[]
}

export const FEEDS: FeedConfig[] = (
  JSON.parse(readFileSync(new URL('../../config/feeds.json', import.meta.url), 'utf8')) as { feeds: FeedConfig[] }
).feeds

export type NewsItem = {
  t: string
  u: string
  d: string
  s: string
  sc?: number
  sum?: string
  tg?: string[]
} // title, link, ISO date, source id, optional Horizon score (0-10), summary, tags

export type NewsSource = { id: string; name: string; category?: string }
export type NewsPayload = {
  engine?: string
  generatedAt?: string
  sources: NewsSource[]
  total: number
  items: NewsItem[]
}

const decode = (s: string) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()

const tag = (block: string, name: string) => block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'))?.[1]

const normTitle = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

const TITLE_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'after', 'before',
  'new', 'how', 'why', 'what', 'when', 'where', 'who', 'are', 'was', 'were', 'has', 'have',
  'had', 'its', 'our', 'your', 'their', 'will', 'can', 'now', 'out', 'off', 'not', 'but',
  'about', 'more', 'all', 'just', 'than', 'also', 'via',
])

const titleTokens = (t: string): Set<string> =>
  new Set(normTitle(t).split(' ').filter((w) => w.length >= 3 && !TITLE_STOPWORDS.has(w)))

const tokenJaccard = (a: Set<string>, b: Set<string>): number => {
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const w of a) if (b.has(w)) shared++
  return shared / (a.size + b.size - shared)
}

/** Remove duplicate URLs, identical titles, and near-duplicate cross-source headlines (keeping highest score, then newest). */
export function dedupeNews(items: NewsItem[]): NewsItem[] {
  const sorted = [...items].sort((a, b) => (b.sc ?? -1) - (a.sc ?? -1) || b.d.localeCompare(a.d))
  const seenUrls = new Set<string>()
  const seenTitles = new Set<string>()
  const seenTokenSets: Array<Set<string>> = []
  const out: NewsItem[] = []
  for (const it of sorted) {
    const uKey = it.u.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase()
    const tKey = normTitle(it.t)
    if (seenUrls.has(uKey) || (tKey.length >= 16 && seenTitles.has(tKey))) continue
    const tokens = titleTokens(it.t)
    if (tokens.size >= 4 && seenTokenSets.some((prev) => tokenJaccard(prev, tokens) >= 0.65)) continue
    seenUrls.add(uKey)
    if (tKey.length >= 16) seenTitles.add(tKey)
    if (tokens.size >= 4) seenTokenSets.push(tokens)
    out.push(it)
  }
  return out
}

/** RSS <item> or Atom <entry>: title, link, date. Items without a usable link or date are skipped. */
export function parseFeed(xml: string, source: string): NewsItem[] {
  const blocks = [...xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi)].map((m) => m[0])
  const out: NewsItem[] = []
  for (const b of blocks) {
    const title = decode(tag(b, 'title') ?? '')
    const atomLink = b.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/i)?.[1] ?? b.match(/<link[^>]*href="([^"]+)"/i)?.[1]
    const link = decode(tag(b, 'link') ?? '') || atomLink || ''
    const date = decode(tag(b, 'pubDate') ?? tag(b, 'published') ?? tag(b, 'updated') ?? tag(b, 'dc:date') ?? '')
    const t = Date.parse(date)
    if (!title || !/^https?:\/\//.test(link) || Number.isNaN(t)) continue
    out.push({ t: title.slice(0, 200), u: link, d: new Date(t).toISOString(), s: source })
  }
  return dedupeNews(out).slice(0, PER_FEED)
}

export async function writeNews(
  outDir: string,
  lastGood: string,
  opts?: { loadHorizon?: () => Promise<NewsPayload | null> },
) {
  const p = join(outDir, 'data', 'news.json')
  mkdirSync(dirname(p), { recursive: true })

  // Prefer Horizon-curated (scored, cross-source deduped, summarized) feed from KV when fresh.
  const hasCfEnv = Boolean(
    process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID && process.env.KV_NAMESPACE_ID,
  )
  if (opts?.loadHorizon || hasCfEnv) {
    try {
      const loader =
        opts?.loadHorizon ??
        (async () => {
          const { loadHorizonNewsFromKv } = await import('./horizon-news.ts')
          return loadHorizonNewsFromKv(new Date())
        })
      const horizon = await loader()
      if (horizon && Array.isArray(horizon.items) && horizon.items.length >= 3) {
        const deduped = dedupeNews(horizon.items)
        writeFileSync(
          p,
          JSON.stringify({
            engine: horizon.engine ?? 'horizon',
            ...(horizon.generatedAt ? { generatedAt: horizon.generatedAt } : {}),
            sources: horizon.sources,
            total: deduped.length,
            items: deduped,
          }),
        )
        log('news', { engine: horizon.engine ?? 'horizon', total: deduped.length, sources: horizon.sources.length })
        return deduped.length
      }
    } catch (e) {
      log('news horizon fallback', { error: e instanceof Error ? e.message : String(e) })
    }
  }

  const previous: NewsItem[] = existsSync(lastGood) ? ((JSON.parse(readFileSync(lastGood, 'utf8')) as { items?: NewsItem[] }).items ?? []) : []
  const items: NewsItem[] = []
  const status: Record<string, number | string> = {}
  await Promise.all(
    FEEDS.map(async (f) => {
      try {
        const res = await fetch(f.url, { headers: { 'user-agent': 'git-of-anton (+https://gitofanton.com)' }, signal: AbortSignal.timeout(15_000) })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const got = parseFeed(await res.text(), f.id)
        if (!got.length) throw new Error('no items')
        items.push(...got)
        status[f.id] = got.length
      } catch (e) {
        const kept = previous.filter((x) => x.s === f.id).slice(0, PER_FEED)
        items.push(...kept)
        status[f.id] = `failed (${e instanceof Error ? e.message : e}), kept ${kept.length}`
      }
    }),
  )
  const deduped = dedupeNews(items)
  writeFileSync(
    p,
    JSON.stringify({
      sources: FEEDS.map((f) => ({ id: f.id, name: f.name, ...(f.category ? { category: f.category } : {}) })),
      total: deduped.length,
      items: deduped,
    }),
  )
  log('news', status)
  return deduped.length
}
