// Adapter for Thysrael/Horizon scored news exports -> Git of Anton's news.json schema in Cloudflare KV.
//   node pipeline/src/horizon-news.ts publish --in horizon-raw.json
// Stores gzipped JSON under KV key `news:horizon`, which pipeline/src/news.ts reads on each data run.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { kvGet, kvPut } from './cf.ts'
import { FEEDS, dedupeNews, type NewsItem } from './news.ts'
import { cleanDescription } from './posts.ts'
import { gzipJson, log } from './util.ts'

export const HORIZON_KV_KEY = 'news:horizon'
export const HORIZON_MAX_AGE_MS = 48 * 60 * 60 * 1000
export const HORIZON_MIN_ITEMS = 3
export const HORIZON_MAX_ITEMS = 80

export type RawHorizonItem = {
  title?: unknown
  url?: unknown
  published_at?: unknown
  source_type?: unknown
  author?: unknown
  metadata?: Record<string, unknown> | null
  score?: unknown
  summary?: unknown
  tags?: unknown
}

export type RawHorizonExport = {
  generatedAt?: unknown
  fetched?: unknown
  analyzed?: unknown
  selected?: unknown
  items?: RawHorizonItem[]
}

export type HorizonNewsPayload = {
  engine: 'horizon'
  generatedAt: string
  sources: Array<{ id: string; name: string; category?: string }>
  total: number
  items: NewsItem[]
}

const FEED_BY_NAME = new Map<string, string>(FEEDS.map((f) => [f.name.toLowerCase(), f.id]))
const FEED_BY_HOST = new Map<string, string>()
for (const f of FEEDS) {
  for (const h of f.hosts ?? []) {
    if (!FEED_BY_HOST.has(h.toLowerCase())) FEED_BY_HOST.set(h.toLowerCase(), f.id)
  }
}

export function resolveHorizonSourceId(item: RawHorizonItem, url: string): string {
  const st = typeof item.source_type === 'string' ? item.source_type.toLowerCase() : ''
  if (st === 'hackernews') return 'hackernews'
  const metaName =
    typeof item.metadata?.source_name === 'string'
      ? item.metadata.source_name
      : typeof item.metadata?.feed_name === 'string'
        ? item.metadata.feed_name
        : ''
  if (metaName && FEED_BY_NAME.has(metaName.trim().toLowerCase())) {
    return FEED_BY_NAME.get(metaName.trim().toLowerCase())!
  }
  try {
    const host = new URL(url).hostname.toLowerCase()
    if (FEED_BY_HOST.has(host)) return FEED_BY_HOST.get(host)!
  } catch {
    // ignore malformed URL (filtered by caller)
  }
  return st || 'news'
}

export function convertHorizonExport(raw: RawHorizonExport, now = new Date()): HorizonNewsPayload {
  const rawItems = Array.isArray(raw?.items) ? raw.items : []
  const converted: NewsItem[] = []

  for (const it of rawItems) {
    if (!it || typeof it.title !== 'string' || typeof it.url !== 'string') continue
    const title = cleanDescription(it.title, 200)
    if (!title) continue
    let parsedUrl: URL
    try {
      parsedUrl = new URL(it.url)
    } catch {
      continue
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') continue
    const tMs = typeof it.published_at === 'string' ? Date.parse(it.published_at) : NaN
    if (!Number.isFinite(tMs)) continue

    const scoreNum = typeof it.score === 'number' && Number.isFinite(it.score) ? Math.max(0, Math.min(10, Math.round(it.score * 10) / 10)) : undefined
    const summary = typeof it.summary === 'string' ? cleanDescription(it.summary, 240) : null
    const tags = Array.isArray(it.tags)
      ? it.tags
          .filter((x): x is string => typeof x === 'string')
          .map((x) => cleanDescription(x, 28))
          .filter((x): x is string => Boolean(x))
          .slice(0, 4)
      : []

    converted.push({
      t: title,
      u: parsedUrl.toString(),
      d: new Date(tMs).toISOString(),
      s: resolveHorizonSourceId(it, parsedUrl.toString()),
      ...(scoreNum !== undefined ? { sc: scoreNum } : {}),
      ...(summary ? { sum: summary } : {}),
      ...(tags.length ? { tg: tags } : {}),
    })
  }

  const deduped = dedupeNews(converted)
    .sort((a, b) => (b.sc ?? -1) - (a.sc ?? -1) || b.d.localeCompare(a.d))
    .slice(0, HORIZON_MAX_ITEMS)

  const usedSources = new Set(deduped.map((i) => i.s))
  const sources: HorizonNewsPayload['sources'] = FEEDS.filter((f) => usedSources.has(f.id)).map((f) => ({
    id: f.id,
    name: f.name,
    ...(f.category ? { category: f.category } : {}),
  }))
  if (usedSources.has('hackernews')) {
    sources.push({ id: 'hackernews', name: 'Hacker News', category: 'community' })
  }

  const generatedAt =
    typeof raw?.generatedAt === 'string' && Number.isFinite(Date.parse(raw.generatedAt))
      ? new Date(Date.parse(raw.generatedAt)).toISOString()
      : now.toISOString()

  return {
    engine: 'horizon',
    generatedAt,
    sources,
    total: deduped.length,
    items: deduped,
  }
}

export async function loadHorizonNewsFromKv(
  now = new Date(),
  getter: (key: string) => Promise<Buffer | null> = kvGet,
): Promise<HorizonNewsPayload | null> {
  const buf = await getter(HORIZON_KV_KEY)
  if (!buf) return null
  const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
  const parsed = JSON.parse((isGzip ? gunzipSync(buf) : buf).toString('utf8')) as Partial<HorizonNewsPayload>
  if (!parsed || !Array.isArray(parsed.items) || parsed.items.length < HORIZON_MIN_ITEMS) return null
  const genMs = typeof parsed.generatedAt === 'string' ? Date.parse(parsed.generatedAt) : NaN
  if (!Number.isFinite(genMs) || now.getTime() - genMs > HORIZON_MAX_AGE_MS) return null
  return parsed as HorizonNewsPayload
}

function parseArgs(argv: string[]) {
  const out: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--') && argv[i + 1]) {
      out[argv[i].slice(2)] = argv[i + 1]
      i++
    }
  }
  return out
}

async function main() {
  const cmd = process.argv[2]
  if (cmd !== 'publish') throw new Error(`Usage: node pipeline/src/horizon-news.ts publish --in <file>`)
  const args = parseArgs(process.argv.slice(3))
  if (!args.in) throw new Error('Missing --in <file>')
  const raw = JSON.parse(readFileSync(args.in, 'utf8')) as RawHorizonExport
  const payload = convertHorizonExport(raw)
  if (payload.items.length < HORIZON_MIN_ITEMS) {
    throw new Error(`Horizon produced only ${payload.items.length} valid item(s); need >= ${HORIZON_MIN_ITEMS}`)
  }
  await kvPut(HORIZON_KV_KEY, gzipJson(payload))
  log('horizon news published', { total: payload.total, sources: payload.sources.length, generatedAt: payload.generatedAt })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
