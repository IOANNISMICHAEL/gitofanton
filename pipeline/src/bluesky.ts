// Daily Bluesky bot (phase 3, 3.1): picks the top 3 Hidden Gems (+ optional #1 Trending) from the
// site's static JSON (0 D1 reads), never repeats an item within 30 days (KV key `bsky` in existing
// STATE namespace), and never posts flagged repos.
//
// Dry-run is the default: writes posts to a file and $GITHUB_STEP_SUMMARY without touching Bluesky,
// and persists dry-run rotation history under a separate KV key (`bluesky-dryrun`) so live `bsky`
// state is never modified by a dry run.
// Live posting requires BOTH BSKY_LIVE=true AND BSKY_HANDLE + BSKY_APP_PASSWORD.
// Maintainers are NOT @-mentioned: Bluesky's bot guidelines enforce an "ask first" rule against
// unsolicited automated mentions/tagging.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { kvGet, kvPut } from './cf.ts'
import type { Item, View } from './write-json.ts'
import { daysBetween, gunzipJson, gzipJson, log, readJson, utcDay } from './util.ts'

export const BSKY_KV_KEY = 'bsky'
export const BSKY_DRY_RUN_KV_KEY = 'bluesky-dryrun'
export const DEFAULT_SITE_URL = 'https://gitofanton.com'
export const DEFAULT_BSKY_PDS = 'https://bsky.social'
export const REPEAT_WINDOW_DAYS = 30
export const MAX_POST_CHARS = 300
export const MAX_IMAGE_BYTES = 1_000_000

export type BskyState = {
  v: 1
  /** Lower-case repo fullName ("owner/name") -> UTC day ("YYYY-MM-DD") when last posted. */
  posted: Record<string, string>
}

export type BskyFacet = {
  index: { byteStart: number; byteEnd: number }
  features: [{ $type: 'app.bsky.richtext.facet#link'; uri: string }]
}

export type PlannedPost = {
  kind: 'gem' | 'trending'
  rank: number
  key: string // lower-case "owner/name"
  name: string // "owner/name"
  pagePath: string // e.g. "repo/owner/name"
  pageUrl: string // e.g. "https://gitofanton.com/repo/owner/name/"
  ogImageUrl: string // e.g. "https://gitofanton.com/og/repo/owner/name.png"
  text: string
  facets: BskyFacet[]
  embedTitle: string
  embedDescription: string
}

export type SelectOptions = {
  gemsCount?: number
  includeTrending?: boolean
  repeatDays?: number
  siteUrl?: string
}

export type LiveCheck =
  | { live: false; reason: string }
  | { live: true; handle: string; appPassword: string; pdsUrl: string }

export const emptyBskyState = (): BskyState => ({ v: 1, posted: {} })

/**
 * Dry-run is the default. Live posting requires BOTH explicit BSKY_LIVE=true AND
 * BSKY_HANDLE + BSKY_APP_PASSWORD. Throws if BSKY_LIVE=true without credentials
 * so a misconfigured live run fails closed instead of silently skipping.
 */
export function resolveMode(envVars: Record<string, string | undefined> = process.env): LiveCheck {
  const flag = (envVars.BSKY_LIVE ?? '').trim().toLowerCase()
  if (flag !== 'true') {
    return { live: false, reason: 'BSKY_LIVE is not "true" (dry-run default)' }
  }
  const handle = (envVars.BSKY_HANDLE ?? '').trim()
  const appPassword = (envVars.BSKY_APP_PASSWORD ?? '').trim()
  if (!handle || !appPassword) {
    throw new Error('BSKY_LIVE=true requires both BSKY_HANDLE and BSKY_APP_PASSWORD')
  }
  const pdsUrl = (envVars.BSKY_PDS_URL ?? DEFAULT_BSKY_PDS).replace(/\/+$/, '')
  return { live: true, handle, appPassword, pdsUrl }
}

/** Drop entries whose age is >= repeatDays (or invalid dates) so KV state stays small. */
export function prunePosted(posted: Record<string, string>, today: string, repeatDays = REPEAT_WINDOW_DAYS): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, day] of Object.entries(posted)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
    const age = daysBetween(day, today)
    if (age < repeatDays) out[key.toLowerCase()] = day
  }
  return out
}

export async function loadBskyState(
  getter: (key: string) => Promise<Buffer | null> = kvGet,
  key = BSKY_KV_KEY,
): Promise<BskyState> {
  const buf = await getter(key)
  if (!buf) return emptyBskyState()
  const parsed = gunzipJson<Partial<BskyState>>(buf)
  return { v: 1, posted: parsed.posted && typeof parsed.posted === 'object' ? parsed.posted : {} }
}

export const saveBskyState = (
  state: BskyState,
  putter: (key: string, value: Buffer) => Promise<void> = kvPut,
  key = BSKY_KV_KEY,
) => putter(key, gzipJson(state))

function formatNum(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`
  if (n >= 1_000) return `${+(n / 1_000).toFixed(1)}k`
  return String(n)
}

function normalizePagePath(item: Item): string {
  if (item.ip) {
    const clean = item.ip.replace(/^\/+|\/+$/g, '')
    if (clean) return clean
  }
  return `repo/${item.n.toLowerCase()}`
}

/** Count Unicode graphemes / code points conservatively for Bluesky's 300-grapheme limit. */
function charLen(s: string): number {
  return [...s].length
}

function truncateChars(s: string, max: number): string {
  if (max <= 0) return ''
  const chars = [...s]
  if (chars.length <= max) return s
  if (max === 1) return '…'
  return `${chars.slice(0, max - 1).join('').trimEnd()}…`
}

/** Build a Bluesky post + link facet (exact UTF-8 byte offsets) with no @-mentions. */
export function formatPost(
  item: Item,
  kind: 'gem' | 'trending',
  rank: number,
  siteUrl = DEFAULT_SITE_URL,
): PlannedPost {
  const base = siteUrl.replace(/\/+$/, '')
  const pagePath = normalizePagePath(item)
  const pageUrl = `${base}/${pagePath}/`
  const ogImageUrl = `${base}/og/${pagePath}.png`

  const header = kind === 'gem' ? `Hidden Gem: ${item.n}` : `#1 Trending today: ${item.n}`
  const period = kind === 'gem' ? 'this week' : 'today'
  const langPart = item.l ? ` · ${item.l}` : ''
  const stats = `+${formatNum(item.g)} stars ${period} (${formatNum(item.s)} total)${langPart}`
  const cleanDesc = (item.d ?? '').replace(/@\S+/g, '').replace(/\s+/g, ' ').trim()

  const fixedWithoutDesc = `${header}\n${stats}\n\n${pageUrl}`
  let text: string
  if (cleanDesc) {
    // Reserve space for "\n" before description and "\n\n" before URL.
    const available = MAX_POST_CHARS - charLen(fixedWithoutDesc) - 1
    if (available >= 20) {
      text = `${header}\n${stats}\n${truncateChars(cleanDesc, available)}\n\n${pageUrl}`
    } else {
      text = fixedWithoutDesc
    }
  } else {
    text = fixedWithoutDesc
  }

  // Final safety cap: if an unusually long repo name ever pushes past 300 chars, shorten header.
  if (charLen(text) > MAX_POST_CHARS) {
    const shortHeader = truncateChars(header, Math.max(20, MAX_POST_CHARS - charLen(`${stats}\n\n${pageUrl}`) - 1))
    text = `${shortHeader}\n${stats}\n\n${pageUrl}`
  }

  const urlStartChar = text.lastIndexOf(pageUrl)
  const byteStart = Buffer.byteLength(text.slice(0, urlStartChar), 'utf8')
  const byteEnd = byteStart + Buffer.byteLength(pageUrl, 'utf8')
  const facets: BskyFacet[] = [
    {
      index: { byteStart, byteEnd },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: pageUrl }],
    },
  ]

  const embedTitle = `${item.n} — Git of Anton`
  const embedDescription = cleanDesc
    ? truncateChars(`${stats} — ${cleanDesc}`, 240)
    : stats

  return {
    kind,
    rank,
    key: item.n.toLowerCase(),
    name: item.n,
    pagePath,
    pageUrl,
    ogImageUrl,
    text,
    facets,
    embedTitle,
    embedDescription,
  }
}

/**
 * Selects up to `gemsCount` (default 3) Hidden Gems plus optional #1 Trending.
 * Never picks flagged items (`item.f` or in `flaggedNames`) and never repeats an item
 * posted within `repeatDays` (default 30).
 */
export function selectPosts(
  gems: Item[],
  trending: Item[],
  flaggedNames: Set<string>,
  state: BskyState,
  now: Date,
  options: SelectOptions = {},
): PlannedPost[] {
  const gemsCount = options.gemsCount ?? 3
  const includeTrending = options.includeTrending ?? true
  const repeatDays = options.repeatDays ?? REPEAT_WINDOW_DAYS
  const siteUrl = options.siteUrl ?? DEFAULT_SITE_URL
  const today = utcDay(now)
  const recent = prunePosted(state.posted, today, repeatDays)

  const picked = new Set<string>()
  const posts: PlannedPost[] = []

  const eligible = (item: Item): boolean => {
    if (!item || typeof item.n !== 'string' || !item.n.includes('/')) return false
    const key = item.n.toLowerCase()
    if (item.f) return false
    if (flaggedNames.has(key)) return false
    if (Object.hasOwn(recent, key)) return false
    if (picked.has(key)) return false
    return true
  }

  for (let i = 0; i < gems.length && posts.length < gemsCount; i++) {
    const item = gems[i]
    if (!eligible(item)) continue
    picked.add(item.n.toLowerCase())
    posts.push(formatPost(item, 'gem', i + 1, siteUrl))
  }

  if (includeTrending) {
    for (let i = 0; i < trending.length; i++) {
      const item = trending[i]
      if (!eligible(item)) continue
      picked.add(item.n.toLowerCase())
      posts.push(formatPost(item, 'trending', i + 1, siteUrl))
      break
    }
  }

  return posts
}

export function renderSummaryMarkdown(day: string, live: boolean, posts: PlannedPost[]): string {
  const mode = live ? 'LIVE' : 'DRY RUN'
  const lines = [
    `## Bluesky daily bot (${mode}) — ${day}`,
    '',
    `Selected **${posts.length}** post(s). Maintainer tagging is disabled per Bluesky bot guidelines.`,
    '',
  ]
  if (posts.length === 0) {
    lines.push('_No eligible posts today (all candidates flagged or posted within the last 30 days)._')
    return lines.join('\n')
  }
  for (let i = 0; i < posts.length; i++) {
    const p = posts[i]
    const label = p.kind === 'gem' ? `Hidden Gem #${p.rank}` : `Trending #${p.rank}`
    lines.push(`### ${i + 1}. ${p.name} (${label})`)
    lines.push(`- Page: ${p.pageUrl}`)
    lines.push(`- Preview image: ${p.ogImageUrl}`)
    lines.push(`- Length: ${charLen(p.text)} / ${MAX_POST_CHARS} chars`)
    lines.push('')
    lines.push('```text')
    lines.push(p.text)
    lines.push('```')
    lines.push('')
  }
  return lines.join('\n')
}

async function fetchJson<T>(url: string, label: string, fetchImpl = fetch): Promise<T> {
  const res = await fetchImpl(url, {
    headers: { accept: 'application/json', 'user-agent': 'gitofanton-bsky-bot/1.0' },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`${label} fetch failed (${res.status}): ${url}`)
  return readJson<T>(res, label)
}

async function publishLivePost(
  pdsUrl: string,
  did: string,
  accessJwt: string,
  post: PlannedPost,
  now: Date,
  fetchImpl = fetch,
  onCreated?: () => Promise<void>,
): Promise<{ uri: string; cid: string }> {
  // Fetch the /og/ preview image and upload as external embed thumb (best-effort if image is huge/unavailable).
  let thumb: unknown = undefined
  try {
    const imgRes = await fetchImpl(post.ogImageUrl, {
      headers: { accept: 'image/png,image/jpeg' },
      signal: AbortSignal.timeout(15_000),
    })
    if (imgRes.ok) {
      const contentType = (imgRes.headers.get('content-type') ?? 'image/png').split(';')[0].trim()
      const buf = new Uint8Array(await imgRes.arrayBuffer())
      if (buf.byteLength > 0 && buf.byteLength <= MAX_IMAGE_BYTES) {
        const upRes = await fetchImpl(`${pdsUrl}/xrpc/com.atproto.repo.uploadBlob`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessJwt}`,
            'content-type': contentType,
          },
          body: buf,
          signal: AbortSignal.timeout(15_000),
        })
        if (upRes.ok) {
          const uploaded = await readJson<{ blob?: unknown }>(upRes, 'Bluesky uploadBlob')
          thumb = uploaded.blob
        } else {
          log('bsky uploadBlob skipped', { status: upRes.status, key: post.key })
        }
      }
    }
  } catch (e) {
    log('bsky og image fetch skipped', { key: post.key, error: String(e).slice(0, 120) })
  }

  const record = {
    $type: 'app.bsky.feed.post',
    text: post.text,
    createdAt: now.toISOString(),
    langs: ['en'],
    facets: post.facets,
    embed: {
      $type: 'app.bsky.embed.external',
      external: {
        uri: post.pageUrl,
        title: post.embedTitle,
        description: post.embedDescription,
        ...(thumb ? { thumb } : {}),
      },
    },
  }

  const res = await fetchImpl(`${pdsUrl}/xrpc/com.atproto.repo.createRecord`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessJwt}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ repo: did, collection: 'app.bsky.feed.post', record }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    throw new Error(`Bluesky createRecord failed (${res.status}) for ${post.key}`)
  }
  // Persist before parsing the response body so a parse error after 2xx cannot trigger a duplicate post on retry.
  if (onCreated) await onCreated()
  return readJson<{ uri: string; cid: string }>(res, 'Bluesky createRecord')
}

export type RunBotOptions = {
  now?: Date
  envVars?: Record<string, string | undefined>
  outPath?: string
  fetchImpl?: typeof fetch
  loadState?: (key: string) => Promise<BskyState>
  saveState?: (state: BskyState, key: string) => Promise<void>
}

export async function runBlueskyBot(opts: RunBotOptions = {}) {
  const now = opts.now ?? new Date()
  const today = utcDay(now)
  const envVars = opts.envVars ?? process.env
  const fetchImpl = opts.fetchImpl ?? fetch
  const mode = resolveMode(envVars)
  const siteUrl = (envVars.SITE_URL ?? DEFAULT_SITE_URL).replace(/\/+$/, '')
  const includeTrending = (envVars.BSKY_INCLUDE_TRENDING ?? '1') !== '0'
  const outPath = opts.outPath ?? envVars.BSKY_DRY_RUN_OUT ?? `.cache/bluesky/dry-run-${today}.json`
  const stateKey = mode.live ? BSKY_KV_KEY : BSKY_DRY_RUN_KV_KEY

  const hasKv = Boolean(envVars.CLOUDFLARE_API_TOKEN && envVars.CLOUDFLARE_ACCOUNT_ID && envVars.KV_NAMESPACE_ID)
  let state: BskyState
  if (opts.loadState) {
    state = await opts.loadState(stateKey)
  } else if (hasKv) {
    state = await loadBskyState(kvGet, stateKey)
  } else if (mode.live) {
    throw new Error('Live Bluesky mode requires Cloudflare KV credentials to persist 30-day deduplication state')
  } else {
    log('bsky dry-run: KV credentials not set, using empty history')
    state = emptyBskyState()
  }

  const [gemsView, trendingView, flaggedView] = await Promise.all([
    fetchJson<View>(`${siteUrl}/data/lists/gems/all.json`, 'gems list', fetchImpl),
    includeTrending
      ? fetchJson<View>(`${siteUrl}/data/lists/trending/today/all.json`, 'trending list', fetchImpl).catch(() => null)
      : Promise.resolve(null),
    fetchJson<{ items?: Item[] }>(`${siteUrl}/data/flagged.json`, 'flagged list', fetchImpl),
  ])

  const flaggedNames = new Set((flaggedView.items ?? []).map((i) => i.n.toLowerCase()))
  const posts = selectPosts(gemsView.items ?? [], trendingView?.items ?? [], flaggedNames, state, now, {
    gemsCount: 3,
    includeTrending,
    repeatDays: REPEAT_WINDOW_DAYS,
    siteUrl,
  })

  const summary = renderSummaryMarkdown(today, mode.live, posts)
  const nextPosted = prunePosted(state.posted, today, REPEAT_WINDOW_DAYS)
  const persist = opts.saveState ?? (hasKv ? (s: BskyState, key: string) => saveBskyState(s, kvPut, key) : null)

  if (!mode.live) {
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(
      outPath,
      JSON.stringify({ day: today, mode: 'dry-run', reason: mode.reason, generatedAt: now.toISOString(), posts }, null, 2),
    )
    const mdPath = outPath.endsWith('.json') ? outPath.replace(/\.json$/, '.md') : `${outPath}.md`
    writeFileSync(mdPath, summary)
    // Persist dry-run history under a separate KV key so 3-day review shows rotation without touching live `bsky` state.
    if (persist && (posts.length > 0 || Object.keys(nextPosted).length !== Object.keys(state.posted).length)) {
      for (const post of posts) nextPosted[post.key] = today
      await persist({ v: 1, posted: nextPosted }, BSKY_DRY_RUN_KV_KEY)
    }
    if (envVars.GITHUB_STEP_SUMMARY) {
      appendFileSync(envVars.GITHUB_STEP_SUMMARY, `${summary}\n`)
    }
    log('bsky dry-run complete', { day: today, posts: posts.length, stateKey: BSKY_DRY_RUN_KV_KEY, outPath, mdPath })
    return { mode: 'dry-run' as const, day: today, posts, outPath, mdPath }
  }

  // Live posting path (only reachable when BSKY_LIVE=true AND handle + app password are set).
  const sessionRes = await fetchImpl(`${mode.pdsUrl}/xrpc/com.atproto.server.createSession`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier: mode.handle, password: mode.appPassword }),
    signal: AbortSignal.timeout(15_000),
  })
  if (!sessionRes.ok) {
    throw new Error(`Bluesky createSession failed (${sessionRes.status})`)
  }
  const session = await readJson<{ did: string; accessJwt: string }>(sessionRes, 'Bluesky createSession')

  const published: { key: string; uri: string; cid: string }[] = []
  const livePersist = persist ?? ((s: BskyState, key: string) => saveBskyState(s, kvPut, key))

  for (const post of posts) {
    const res = await publishLivePost(mode.pdsUrl, session.did, session.accessJwt, post, now, fetchImpl, async () => {
      nextPosted[post.key] = today
      // Persist after each post so a later failure cannot cause duplicates on retry.
      await livePersist({ v: 1, posted: nextPosted }, BSKY_KV_KEY)
    })
    published.push({ key: post.key, uri: res.uri, cid: res.cid })
  }

  if (envVars.GITHUB_STEP_SUMMARY) {
    appendFileSync(envVars.GITHUB_STEP_SUMMARY, `${summary}\n`)
  }
  log('bsky live complete', { day: today, published: published.length })
  return { mode: 'live' as const, day: today, posts, published }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runBlueskyBot()
}
