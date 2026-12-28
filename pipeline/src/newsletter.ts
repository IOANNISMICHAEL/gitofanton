// Daily newsletter builder and Resend sender (Phase 6 step 7).
// Reads public JSON from https://gitofanton.com/data/, applies posts.ts hard eligibility rules
// (no flagged repos, no <30-day repos) and description sanitization, deduplicates across consecutive
// days using KV key `newsletter-sent`, renders an AlphaSignal-style editorial HTML template (hyperlinks
// only, zero raw URLs in HTML, no standalone author names, no brittle static rank/star claims) + plain
// text fallback, enforces a strict gitofanton.com / github.com / curated-feeds link whitelist, and sends
// via plain fetch to Resend:
//   - dry_run=true  -> POST /emails to NEWSLETTER_TEST_TO (owner preview)
//   - dry_run=false -> POST /broadcasts + POST /broadcasts/{id}/send to RESEND_AUDIENCE_ID
// Privacy: never log email addresses, API keys, or upstream error bodies (log counts & IDs only).
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import type { AppEntry, AppsData, Platform } from './apps.ts'
import { d1, d1BulkWrite, kvGet, kvPut } from './cf.ts'
import { FEEDS, type NewsItem } from './news.ts'
import {
  DATA_BASE_URL,
  SITE_URL,
  assertValidDate,
  cardPathFor,
  cleanDescription,
  githubUrlFor,
  isValidDate,
  pageUrlFor,
  passesHardRules,
  type FetchLike,
  type MetaJson,
} from './posts.ts'
import { daysBetween, gzipJson, log, readJson, utcDay } from './util.ts'
import type { Item, View } from './write-json.ts'

export const RESEND_API_BASE = 'https://api.resend.com'
export const NEWSLETTER_FROM = 'Git of Anton <hello@gitofanton.com>'
export const NEWSLETTER_REPLY_TO = 'gitofanton@gmail.com'
export const NEWSLETTER_TAGLINE = 'Notable open-source projects, apps & AI news worth watching'
export const RESEND_UNSUBSCRIBE_PLACEHOLDER = '{{{RESEND_UNSUBSCRIBE_URL}}}'
export const NEWSLETTER_SENT_KV_KEY = 'newsletter-sent'
export const REPO_DEDUPE_DAYS = 14
export const NEWS_DEDUPE_DAYS = 30
export const PENDING_RETENTION_DAYS = 30
const PENDING_RETENTION_MS = PENDING_RETENTION_DAYS * 24 * 60 * 60 * 1000
const MAX_CONFIRM_SENDS = 3
const SYNC_RETRY_LIMIT = 500
const MAX_CONTACT_PAGES = 1000

export const TRENDING_LIMIT = 5
export const RISING_LIMIT = 3
export const APPS_LIMIT = 3
export const NEWS_LIMIT = 8
export const NEWS_PER_SOURCE_LIMIT = 2

const REPO_NAME_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/
const SIMPLE_EMAIL_RE = /^[^\s@"<>,;:()\\[\]]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i
const ALLOWED_CORE_HOSTS = new Set(['gitofanton.com', 'github.com'])
const ALLOWED_NEWS_HOSTS = new Set<string>(
  FEEDS.flatMap((f) => (Array.isArray(f.hosts) ? f.hosts.map((h) => h.toLowerCase()) : [])),
)
const FEED_NAMES = new Map<string, string>(FEEDS.map((f) => [f.id, f.name]))

const PLATFORM_LABEL: Record<Platform, string> = {
  android: 'Android',
  ios: 'iOS',
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
}

export type NewsData = {
  sources?: Array<{ id: string; name: string; category?: string }>
  total?: number
  items?: NewsItem[]
}

export type NewsletterNewsItem = {
  title: string
  url: string
  date: string
  sourceId: string
  sourceName: string
  score?: number
  summary?: string
}

export type NewsletterRepoItem = {
  name: string
  rank: number | null
  stars: number
  gain: number
  language: string | null
  description: string | null
  githubUrl: string
  pageUrl: string
  ogImageUrl: string | null
}

export type NewsletterAppItem = {
  name: string
  stars: number
  gain: number
  platforms: Platform[]
  tag: string
  released: string
  description: string | null
  releaseUrl: string
  pageUrl: string
}

export type NewsletterMode = 'broadcast' | 'dry-run'

export type NewsletterContent = {
  date: string
  mode: NewsletterMode
  subject: string
  previewText: string
  html: string
  text: string
  trending: NewsletterRepoItem[]
  rising: NewsletterRepoItem[]
  gem: NewsletterRepoItem | null
  apps: NewsletterAppItem[]
  news: NewsletterNewsItem[]
  starsToday?: number
}

export type NewsletterSentLog = {
  repos: Array<{ key: string; date: string }>
  apps: Array<{ key: string; date: string }>
  news: Array<{ url: string; date: string }>
}

export type BuildNewsletterOptions = {
  date: string
  mode?: NewsletterMode
  fetcher?: FetchLike
  dataBaseUrl?: string
  sentLog?: NewsletterSentLog | null
}

const normName = (name: string) => name.trim().toLowerCase()
const normUrl = (url: string) => url.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase()

export function emptySentLog(): NewsletterSentLog {
  return { repos: [], apps: [], news: [] }
}

/** Drop expired entries from the daily newsletter dedupe log relative to `date`. */
export function pruneSentLog(raw: NewsletterSentLog | null | undefined, date: string): NewsletterSentLog {
  assertValidDate(date)
  if (!raw) return emptySentLog()
  const keepEntry = (d: string, maxAge: number) => isValidDate(d) && daysBetween(d, date) <= maxAge
  return {
    repos: Array.isArray(raw.repos) ? raw.repos.filter((r) => r?.key && keepEntry(r.date, REPO_DEDUPE_DAYS)) : [],
    apps: Array.isArray(raw.apps) ? raw.apps.filter((a) => a?.key && keepEntry(a.date, REPO_DEDUPE_DAYS)) : [],
    news: Array.isArray(raw.news) ? raw.news.filter((n) => n?.url && keepEntry(n.date, NEWS_DEDUPE_DAYS)) : [],
  }
}

/** Record items sent in today's issue so consecutive daily digests stay fresh. */
export function recordSentItems(logState: NewsletterSentLog, content: NewsletterContent): NewsletterSentLog {
  const pruned = pruneSentLog(logState, content.date)
  const repoKeys = new Set(pruned.repos.map((r) => r.key))
  const appKeys = new Set(pruned.apps.map((a) => a.key))
  const newsUrls = new Set(pruned.news.map((n) => n.url))

  for (const r of [...content.trending, ...content.rising, ...(content.gem ? [content.gem] : [])]) {
    const k = normName(r.name)
    if (!repoKeys.has(k)) {
      repoKeys.add(k)
      pruned.repos.push({ key: k, date: content.date })
    }
  }
  for (const a of content.apps) {
    const k = normName(a.name)
    if (!appKeys.has(k)) {
      appKeys.add(k)
      pruned.apps.push({ key: k, date: content.date })
    }
  }
  for (const n of content.news) {
    const u = normUrl(n.url)
    if (!newsUrls.has(u)) {
      newsUrls.add(u)
      pruned.news.push({ url: u, date: content.date })
    }
  }
  return pruned
}

export async function loadSentLog(getter: (key: string) => Promise<Buffer | null> = kvGet): Promise<NewsletterSentLog> {
  const buf = await getter(NEWSLETTER_SENT_KV_KEY)
  if (!buf) return emptySentLog()
  const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
  const text = (isGzip ? gunzipSync(buf) : buf).toString('utf8')
  const parsed = JSON.parse(text) as Partial<NewsletterSentLog>
  return {
    repos: Array.isArray(parsed.repos) ? parsed.repos : [],
    apps: Array.isArray(parsed.apps) ? parsed.apps : [],
    news: Array.isArray(parsed.news) ? parsed.news : [],
  }
}

export async function saveSentLog(
  logState: NewsletterSentLog,
  putter: (key: string, value: Buffer) => Promise<void> = kvPut,
): Promise<void> {
  await putter(NEWSLETTER_SENT_KV_KEY, gzipJson(logState))
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Check whether a URL points strictly to https://gitofanton.com, https://github.com, or (optionally) a curated news host / Resend placeholder. */
export function isAllowedLink(url: string, allowResendPlaceholder = false, allowNewsHosts = false): boolean {
  if (allowResendPlaceholder && url === RESEND_UNSUBSCRIBE_PLACEHOLDER) return true
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    if (ALLOWED_CORE_HOSTS.has(host)) return true
    if (allowNewsHosts && ALLOWED_NEWS_HOSTS.has(host)) return true
    return false
  } catch {
    return false
  }
}

/** Extract all href targets from HTML and all http(s) URLs / Resend placeholders from HTML and plain text. */
export function extractLinks(html: string, text: string): string[] {
  const found: string[] = []
  for (const m of html.matchAll(/\bhref="([^"]+)"/gi)) {
    found.push(m[1])
  }
  for (const m of html.matchAll(/https?:\/\/[^\s"'<>)]+/gi)) {
    found.push(m[0].replace(/[.,;:!?]+$/, ''))
  }
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>)]+/gi)) {
    found.push(m[0].replace(/[.,;:!?]+$/, ''))
  }
  return found
}

/** Throw if any link in HTML or plain text points outside gitofanton.com / github.com / curated news hosts (or Resend placeholder in broadcast mode). */
export function assertAllowedLinks(
  html: string,
  text: string,
  allowResendPlaceholder: boolean,
  allowNewsHosts = false,
): void {
  const links = extractLinks(html, text)
  for (const link of links) {
    if (!isAllowedLink(link, allowResendPlaceholder, allowNewsHosts)) {
      throw new Error(`Disallowed newsletter link detected: ${link}`)
    }
  }
}

function selectNewsItems(data: NewsData | null, limit = NEWS_LIMIT, skipUrls = new Set<string>()): NewsletterNewsItem[] {
  if (!data?.items?.length) return []
  const sourceNames = new Map<string, string>(FEED_NAMES)
  for (const s of data.sources ?? []) {
    if (s?.id && s?.name && !sourceNames.has(s.id)) sourceNames.set(s.id, s.name)
  }
  const sorted = [...data.items].sort(
    (a, b) => (b.sc ?? -1) - (a.sc ?? -1) || String(b.d ?? '').localeCompare(String(a.d ?? '')),
  )
  const perSource = new Map<string, number>()
  const seenUrls = new Set<string>()
  const out: NewsletterNewsItem[] = []
  for (const item of sorted) {
    if (out.length >= limit) break
    if (!item || typeof item.t !== 'string' || typeof item.u !== 'string' || typeof item.s !== 'string') continue
    // Only include articles from our curated config/feeds.json hosts (excludes open aggregators).
    if (!isAllowedLink(item.u, false, true)) continue
    if (!FEED_NAMES.has(item.s)) continue
    const uKey = normUrl(item.u)
    if (seenUrls.has(uKey) || skipUrls.has(uKey)) continue
    const count = perSource.get(item.s) ?? 0
    if (count >= NEWS_PER_SOURCE_LIMIT) continue
    const title = cleanDescription(item.t, 140)
    if (!title) continue
    const score =
      typeof item.sc === 'number' && Number.isFinite(item.sc)
        ? Math.max(0, Math.min(10, Math.round(item.sc * 10) / 10))
        : undefined
    const summary = typeof item.sum === 'string' ? (cleanDescription(item.sum, 180) ?? undefined) : undefined
    seenUrls.add(uKey)
    perSource.set(item.s, count + 1)
    out.push({
      title,
      url: item.u,
      date: typeof item.d === 'string' ? item.d.slice(0, 10) : '',
      sourceId: item.s,
      sourceName: sourceNames.get(item.s) ?? item.s,
      ...(score !== undefined ? { score } : {}),
      ...(summary ? { summary } : {}),
    })
  }
  return out
}

function assertSafeRepoLink(url: string): string {
  if (!isAllowedLink(url, false)) throw new Error(`Disallowed URL: ${url}`)
  return url
}

async function fetchJson<T>(fetcher: FetchLike, url: string): Promise<T> {
  const res = await fetcher(url, {
    headers: { accept: 'application/json', 'user-agent': 'git-of-anton-newsletter' },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`Fetch ${url} failed (${res.status})`)
  return readJson<T>(res, url)
}

async function fetchOptionalJson<T>(fetcher: FetchLike, url: string): Promise<T | null> {
  try {
    const res = await fetcher(url, {
      headers: { accept: 'application/json', 'user-agent': 'git-of-anton-newsletter' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) return null
    return await readJson<T>(res, url)
  } catch {
    return null
  }
}

function selectRepos(
  items: readonly Item[],
  limit: number,
  date: string,
  exclude: Set<string>,
  fallbackPath: string,
  keepRank: boolean,
): NewsletterRepoItem[] {
  const out: NewsletterRepoItem[] = []
  for (let i = 0; i < items.length && out.length < limit; i++) {
    const item = items[i]
    if (!item || typeof item.n !== 'string' || !REPO_NAME_RE.test(item.n)) continue
    const key = normName(item.n)
    if (exclude.has(key)) continue
    if (!passesHardRules({ name: item.n, stars: item.s, rank: i + 1, createdAt: item.cr, flag: item.f }, date)) continue
    exclude.add(key)
    const cardPath = cardPathFor(item.n, item.ip)
    const ogImageUrl = cardPath ? assertSafeRepoLink(`${SITE_URL}/og/${cardPath}.png`) : null
    out.push({
      name: item.n,
      rank: keepRank ? i + 1 : null,
      stars: item.s,
      gain: item.g,
      language: item.l ? cleanDescription(item.l, 32) : null,
      description: cleanDescription(item.d, 160),
      githubUrl: assertSafeRepoLink(githubUrlFor(item.n)),
      pageUrl: assertSafeRepoLink(pageUrlFor(item.n, item.ip, fallbackPath)),
      ogImageUrl,
    })
  }
  return out
}

function selectNewestApps(
  apps: readonly AppEntry[],
  limit: number,
  date: string,
  repoMeta: Map<string, Item>,
  skipKeys = new Set<string>(),
): NewsletterAppItem[] {
  const eligible: NewsletterAppItem[] = []
  const seen = new Set<string>()
  for (let i = 0; i < apps.length; i++) {
    const app = apps[i]
    if (!app || typeof app.n !== 'string' || !REPO_NAME_RE.test(app.n)) continue
    const key = normName(app.n)
    if (seen.has(key) || skipKeys.has(key)) continue
    const meta = repoMeta.get(key)
    const appExt = app as AppEntry & { cr?: string; f?: string }
    if (
      !passesHardRules(
        {
          name: app.n,
          stars: app.s,
          rank: i + 1,
          createdAt: appExt.cr ?? meta?.cr ?? null,
          flag: appExt.f ?? meta?.f ?? null,
          allowMissingCreatedAt: true,
        },
        date,
      )
    ) {
      continue
    }
    seen.add(key)
    const released = typeof app.released === 'string' ? app.released.slice(0, 10) : ''
    eligible.push({
      name: app.n,
      stars: app.s,
      gain: app.g,
      platforms: Array.isArray(app.platforms) ? app.platforms.filter((p): p is Platform => p in PLATFORM_LABEL) : [],
      tag: cleanDescription(app.tag, 40) ?? '',
      released,
      description: cleanDescription(app.d, 140),
      releaseUrl: assertSafeRepoLink(githubUrlFor(app.n, app.url)),
      pageUrl: assertSafeRepoLink(pageUrlFor(app.n, meta?.ip, '/apps/')),
    })
  }
  eligible.sort((a, b) => {
    if (b.released !== a.released) return b.released.localeCompare(a.released)
    if (b.gain !== a.gain) return b.gain - a.gain
    return b.stars - a.stars
  })
  return eligible.slice(0, limit)
}

// AlphaSignal-inspired editorial email palette: crisp white canvas, 1px black-bordered cards,
// dark ASCII-textured masthead, and high-contrast burnt-orange inline hyperlinks & sharp buttons.
const ACCENT = '#dd5020'
const INK = '#111111'
const MUTED = '#555555'
const RULE = '#d4d4d4'
const FONT_SANS = 'Helvetica Neue,Helvetica,Arial,-apple-system,Segoe UI,sans-serif'
const FONT_MONO = 'ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace'

function repoDisplayTitle(name: string): string {
  const slash = name.indexOf('/')
  return slash >= 0 ? name.slice(slash + 1) : name
}

function estimateReadTime(trending: NewsletterRepoItem[], rising: NewsletterRepoItem[], gem: NewsletterRepoItem | null, apps: NewsletterAppItem[], news: NewsletterNewsItem[]): string {
  const words =
    45 +
    trending.length * 40 +
    rising.length * 16 +
    (gem ? 40 : 0) +
    apps.length * 18 +
    news.length * 14
  const totalSec = Math.max(60, Math.round((words / 220) * 60))
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return sec === 0 ? `${min} min` : `${min} min ${sec} sec`
}

function renderMastheadHtml(date: string): string {
  return [
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;border-collapse:collapse;background:#050505;border:1px solid ${INK};">`,
    '<tr><td align="center" style="padding:26px 20px 24px;background:#050505;">',
    `<div style="font:400 10px/1.2 ${FONT_MONO};letter-spacing:0.28em;color:#2b2b2b;margin-bottom:10px;">+ / . / + . * / + . / + * . / +</div>`,
    `<a href="${SITE_URL}/" style="font:700 28px/1.1 ${FONT_SANS};letter-spacing:-0.02em;color:#ffffff;text-decoration:none;">&#9650; Git of Anton</a>`,
    `<div style="margin-top:8px;font:400 11px/1.2 ${FONT_MONO};letter-spacing:0.16em;text-transform:uppercase;color:#a3a3a3;">Daily Open-Source &amp; AI Digest &middot; ${escapeHtml(date)}</div>`,
    `<div style="font:400 10px/1.2 ${FONT_MONO};letter-spacing:0.28em;color:#2b2b2b;margin-top:10px;">. * / + . / + * . / + . / + * / .</div>`,
    '</td></tr></table>',
  ].join('')
}

function renderBoxHtml(innerHtml: string): string {
  return [
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;border-collapse:collapse;background:#ffffff;border:1px solid ${INK};">`,
    `<tr><td style="padding:22px 24px;">${innerHtml}</td></tr>`,
    '</table>',
  ].join('')
}

function renderSectionHeaderHtml(title: string): string {
  return `<h2 style="margin:0 0 14px;padding-bottom:10px;border-bottom:1px solid ${INK};font:700 16px/1.2 ${FONT_SANS};color:${INK};">${escapeHtml(title)}</h2>`
}

function renderSummarySubheadHtml(title: string, isFirst = false): string {
  const topBorder = isFirst ? '' : `border-top:1px solid ${RULE};padding-top:14px;margin-top:14px;`
  return `<div style="${topBorder}margin-bottom:8px;font:700 14px/1.2 ${FONT_SANS};color:${INK};text-decoration:underline;">${escapeHtml(title)}</div>`
}

function renderCtaButtonHtml(label: string, href: string): string {
  return `<a href="${escapeHtml(href)}" style="display:inline-block;padding:11px 22px;background:${ACCENT};color:#ffffff;font:700 12px/1 ${FONT_SANS};letter-spacing:0.06em;text-transform:uppercase;text-decoration:none;border-radius:0;">${escapeHtml(label)}</a>`
}

function renderSummaryBoxHtml(
  readTime: string,
  trending: NewsletterRepoItem[],
  gem: NewsletterRepoItem | null,
  news: NewsletterNewsItem[],
  rising: NewsletterRepoItem[],
  apps: NewsletterAppItem[],
): string {
  const parts: string[] = [
    `<h2 style="margin:0 0 12px;padding-bottom:10px;border-bottom:1px solid ${INK};font:700 18px/1.2 ${FONT_SANS};color:${INK};">Summary</h2>`,
    `<p style="margin:0;padding-bottom:12px;border-bottom:1px solid ${RULE};font:400 14px/1.4 ${FONT_SANS};color:${INK};">Read time: ${escapeHtml(readTime)}</p>`,
  ]

  parts.push(`<div style="margin-top:14px;">${renderSummarySubheadHtml('Featured Repos', true)}`)
  for (const item of trending.slice(0, 3)) {
    const title = repoDisplayTitle(item.name)
    parts.push(
      `<p style="margin:0 0 8px;font:400 15px/1.45 ${FONT_SANS};color:${INK};">&#9656; <a href="${escapeHtml(item.pageUrl)}" style="color:${ACCENT};text-decoration:none;font-weight:600;">${escapeHtml(title)}</a>${item.language ? ` — ${escapeHtml(item.language)} project` : ' — open-source project'} gaining momentum</p>`,
    )
  }
  if (gem) {
    parts.push(
      `<p style="margin:0 0 4px;font:400 15px/1.45 ${FONT_SANS};color:${INK};">&#9656; Hidden gem: <a href="${escapeHtml(gem.pageUrl)}" style="color:${ACCENT};text-decoration:none;font-weight:600;">${escapeHtml(repoDisplayTitle(gem.name))}</a></p>`,
    )
  }
  parts.push('</div>')

  if (news.length > 0) {
    parts.push(renderSummarySubheadHtml('Top News'))
    for (const item of news.slice(0, 3)) {
      parts.push(
        `<p style="margin:0 0 8px;font:400 15px/1.45 ${FONT_SANS};color:${INK};">&#9656; <a href="${escapeHtml(item.url)}" style="color:${ACCENT};text-decoration:none;font-weight:500;">${escapeHtml(item.title)}</a> <span style="color:${MUTED};font-size:13px;">(${escapeHtml(item.sourceName)})</span></p>`,
      )
    }
  }

  const signalCount = Math.max(0, trending.length - 3) + rising.length + apps.length + Math.max(0, news.length - 3)
  if (signalCount > 0) {
    parts.push(renderSummarySubheadHtml('Signals'))
    let n = 1
    for (const item of [...rising.slice(0, 2), ...trending.slice(3, 5)]) {
      parts.push(
        `<p style="margin:0 0 6px;font:400 14px/1.45 ${FONT_SANS};color:${INK};">${n}. <a href="${escapeHtml(item.pageUrl)}" style="color:${ACCENT};text-decoration:none;font-weight:500;">${escapeHtml(repoDisplayTitle(item.name))}</a> — rising open-source tool${item.language ? ` (${escapeHtml(item.language)})` : ''}</p>`,
      )
      n++
    }
    for (const app of apps.slice(0, 2)) {
      const plats = app.platforms.map((p) => PLATFORM_LABEL[p]).join(', ')
      parts.push(
        `<p style="margin:0 0 6px;font:400 14px/1.45 ${FONT_SANS};color:${INK};">${n}. <a href="${escapeHtml(app.pageUrl)}" style="color:${ACCENT};text-decoration:none;font-weight:500;">${escapeHtml(repoDisplayTitle(app.name))}</a> — open-source app${plats ? ` for ${escapeHtml(plats)}` : ''}</p>`,
      )
      n++
    }
  }

  return renderBoxHtml(parts.join(''))
}

function renderFeaturedRepoBoxHtml(label: string, item: NewsletterRepoItem): string {
  const title = repoDisplayTitle(item.name)
  const metaBits = [
    'Open-source project',
    ...(item.language ? [escapeHtml(item.language)] : []),
    'Gaining attention this week',
  ].join(' &middot; ')
  const imgHtml = item.ogImageUrl
    ? `<div style="margin:14px 0 16px;"><a href="${escapeHtml(item.pageUrl)}" style="text-decoration:none;"><img src="${escapeHtml(item.ogImageUrl)}" alt="${escapeHtml(title)} preview" width="550" style="display:block;width:100%;max-width:550px;height:auto;border:1px solid ${RULE};"></a></div>`
    : ''
  const desc = item.description
    ? `<p style="margin:0 0 18px;font:400 15px/1.6 ${FONT_SANS};color:${INK};">${escapeHtml(item.description)}</p>`
    : ''
  return renderBoxHtml(
    [
      renderSectionHeaderHtml(label),
      `<h3 style="margin:0 0 6px;font:700 20px/1.25 ${FONT_SANS};color:${INK};"><a href="${escapeHtml(item.pageUrl)}" style="color:${INK};text-decoration:none;">${escapeHtml(title)}</a></h3>`,
      `<p style="margin:0 0 12px;font:400 13px/1.4 ${FONT_SANS};color:${MUTED};">${metaBits}</p>`,
      imgHtml,
      desc,
      `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto;border-collapse:collapse;"><tr>`,
      `<td align="center">${renderCtaButtonHtml('View live stats', item.pageUrl)}</td>`,
      `<td style="padding-left:16px;font:600 13px/1 ${FONT_SANS};"><a href="${escapeHtml(item.githubUrl)}" style="color:${ACCENT};text-decoration:underline;">GitHub</a></td>`,
      '</tr></table>',
    ].join(''),
  )
}

function renderSignalsBoxHtml(
  rising: NewsletterRepoItem[],
  remainingTrending: NewsletterRepoItem[],
  apps: NewsletterAppItem[],
  news: NewsletterNewsItem[],
): string {
  const rows: string[] = []

  for (const item of [...remainingTrending, ...rising]) {
    const title = repoDisplayTitle(item.name)
    rows.push(
      [
        `<div style="font:700 16px/1.35 ${FONT_SANS};color:${INK};"><a href="${escapeHtml(item.pageUrl)}" style="color:${INK};text-decoration:none;">${escapeHtml(title)}</a>${item.description ? `: <span style="font-weight:400;color:${INK};">${escapeHtml(item.description)}</span>` : ''}</div>`,
        `<div style="margin-top:6px;font:400 13px/1.35 ${FONT_SANS};color:${MUTED};">${item.language ? `${escapeHtml(item.language)} &middot; ` : ''}<a href="${escapeHtml(item.pageUrl)}" style="color:${ACCENT};text-decoration:underline;">Live stats</a> &middot; <a href="${escapeHtml(item.githubUrl)}" style="color:${MUTED};text-decoration:underline;">GitHub</a></div>`,
      ].join(''),
    )
  }

  for (const app of apps) {
    const title = repoDisplayTitle(app.name)
    const plats = app.platforms.map((p) => PLATFORM_LABEL[p]).join(', ')
    rows.push(
      [
        `<div style="margin-bottom:4px;font:400 12px/1.2 ${FONT_SANS};color:${MUTED};">Open-Source App${plats ? ` &middot; ${escapeHtml(plats)}` : ''}</div>`,
        `<div style="font:700 16px/1.35 ${FONT_SANS};color:${INK};"><a href="${escapeHtml(app.pageUrl)}" style="color:${INK};text-decoration:none;">${escapeHtml(title)}</a>${app.description ? `: <span style="font-weight:400;">${escapeHtml(app.description)}</span>` : ''}</div>`,
        `<div style="margin-top:6px;font:400 13px/1.35 ${FONT_SANS};color:${MUTED};"><a href="${escapeHtml(app.releaseUrl)}" style="color:${ACCENT};text-decoration:underline;">Latest release</a> &middot; <a href="${escapeHtml(app.pageUrl)}" style="color:${MUTED};text-decoration:underline;">Details</a></div>`,
      ].join(''),
    )
  }

  for (const item of news) {
    rows.push(
      [
        `<div style="margin-bottom:4px;font:400 12px/1.2 ${FONT_SANS};color:${MUTED};">${escapeHtml(item.sourceName)}${item.date ? ` &middot; ${escapeHtml(item.date)}` : ''}</div>`,
        `<div style="font:700 16px/1.35 ${FONT_SANS};color:${INK};"><a href="${escapeHtml(item.url)}" style="color:${INK};text-decoration:none;">${escapeHtml(item.title)}</a></div>`,
        ...(item.summary ? [`<div style="margin-top:4px;font:400 14px/1.45 ${FONT_SANS};color:${MUTED};">${escapeHtml(item.summary)}</div>`] : []),
        `<div style="margin-top:5px;font:400 13px/1.35 ${FONT_SANS};"><a href="${escapeHtml(item.url)}" style="color:${ACCENT};text-decoration:underline;">Read article</a></div>`,
      ].join(''),
    )
  }

  if (rows.length === 0) return ''
  const joined = rows
    .map((r, i) => `<div style="padding:${i === 0 ? '4px' : '16px'} 0 ${i === rows.length - 1 ? '4px' : '16px'};${i < rows.length - 1 ? `border-bottom:1px solid ${RULE};` : ''}">${r}</div>`)
    .join('')
  return renderBoxHtml(renderSectionHeaderHtml('Signals & News') + joined)
}

function renderResourcesBoxHtml(): string {
  const items = [
    { label: 'Trending Repos', detail: 'Explore active GitHub projects', action: 'Browse now', href: `${SITE_URL}/trending/` },
    { label: 'Open-Source Apps', detail: 'Installable releases across desktop & mobile', action: 'Explore apps', href: `${SITE_URL}/apps/` },
    { label: 'Hidden Gems', detail: 'Smaller projects worth a closer look', action: 'Discover gems', href: `${SITE_URL}/gems/` },
    { label: 'Live News Feed', detail: 'Curated AI & engineering publications plus Hacker News', action: 'Read news', href: `${SITE_URL}/news/` },
    { label: 'Toolbox & MCP', detail: 'MCP servers, skills, plugins & coding agents', action: 'Open toolbox', href: `${SITE_URL}/toolbox/` },
    { label: 'Tech Radar', detail: 'Notable tools organized by category', action: 'View radar', href: `${SITE_URL}/radar/` },
  ]
  const rows = items
    .map(
      (it, i) =>
        `<div style="padding:${i === 0 ? '4px' : '12px'} 0 ${i === items.length - 1 ? '4px' : '12px'};${i < items.length - 1 ? `border-bottom:1px solid ${RULE};` : ''}">` +
        `<div style="font:700 15px/1.35 ${FONT_SANS};color:${INK};">${escapeHtml(it.label)}</div>` +
        `<div style="margin-top:3px;font:400 13px/1.4 ${FONT_SANS};color:${MUTED};">${escapeHtml(it.detail)} &middot; <a href="${escapeHtml(it.href)}" style="color:${MUTED};text-decoration:underline;">${escapeHtml(it.action)}</a></div>` +
        `</div>`,
    )
    .join('')
  return renderBoxHtml(renderSectionHeaderHtml('Resources') + rows)
}

function renderRepoLineText(item: NewsletterRepoItem): string {
  const lang = item.language ? ` [${item.language}]` : ''
  const lines = [
    `- ${repoDisplayTitle(item.name)}${lang}`,
    ...(item.description ? [`  ${item.description}`] : []),
    `  Live stats: ${item.pageUrl}`,
    `  GitHub: ${item.githubUrl}`,
  ]
  return lines.join('\n')
}

function renderAppLineText(app: NewsletterAppItem): string {
  const platforms = app.platforms.map((p) => PLATFORM_LABEL[p]).join(', ')
  const lines = [
    `- ${repoDisplayTitle(app.name)}${platforms ? ` (${platforms})` : ''}`,
    ...(app.description ? [`  ${app.description}`] : []),
    `  Details: ${app.pageUrl}`,
    `  Latest release: ${app.releaseUrl}`,
  ]
  return lines.join('\n')
}

function renderNewsLineText(item: NewsletterNewsItem): string {
  const lines = [
    `- ${item.title} (${item.sourceName}${item.date ? `, ${item.date}` : ''})`,
    ...(item.summary ? [`  ${item.summary}`] : []),
    `  Read: ${item.url}`,
  ]
  return lines.join('\n')
}

/**
 * Fetch public data from gitofanton.com/data and build the daily newsletter (subject, HTML, text).
 * Throws if trending data has no eligible items or if any output link violates the domain whitelist.
 */
export async function buildNewsletter(opts: BuildNewsletterOptions): Promise<NewsletterContent> {
  const date = assertValidDate(opts.date)
  const mode: NewsletterMode = opts.mode ?? 'broadcast'
  const fetcher: FetchLike = opts.fetcher ?? ((input, init) => fetch(input, init))
  const dataBase = (opts.dataBaseUrl ?? DATA_BASE_URL).replace(/\/+$/, '')
  const prunedLog = pruneSentLog(opts.sentLog, date)
  const recentRepos = new Set(prunedLog.repos.map((r) => r.key))
  const recentApps = new Set(prunedLog.apps.map((a) => a.key))
  const recentNews = new Set(prunedLog.news.map((n) => n.url))

  const [meta, trendingView, risingView, gemsView, appsData, newsData] = await Promise.all([
    fetchOptionalJson<MetaJson>(fetcher, `${dataBase}/meta.json`),
    fetchJson<View>(fetcher, `${dataBase}/lists/trending/today/all.json`),
    fetchJson<View>(fetcher, `${dataBase}/lists/rising/all.json`),
    fetchJson<View>(fetcher, `${dataBase}/lists/gems/all.json`),
    fetchOptionalJson<AppsData>(fetcher, `${dataBase}/apps.json`),
    fetchOptionalJson<NewsData>(fetcher, `${dataBase}/news.json`),
  ])

  const usedRepos = new Set<string>(recentRepos)
  let trending = selectRepos(trendingView.items, TRENDING_LIMIT, date, usedRepos, '/trending/', true)
  if (trending.length === 0) {
    // Fallback only if every eligible repo in the today window was sent within REPO_DEDUPE_DAYS.
    const fallbackUsed = new Set<string>()
    trending = selectRepos(trendingView.items, TRENDING_LIMIT, date, fallbackUsed, '/trending/', true)
    for (const r of trending) usedRepos.add(normName(r.name))
  }
  if (trending.length === 0) {
    throw new Error(`No eligible trending repos found for newsletter (${date})`)
  }
  const rising = selectRepos(risingView.items, RISING_LIMIT, date, usedRepos, '/rising/', false)
  const gem = selectRepos(gemsView.items, 1, date, usedRepos, '/gems/', false)[0] ?? null

  const repoMeta = new Map<string, Item>()
  for (const list of [trendingView, risingView, gemsView]) {
    for (const it of list.items) {
      const k = normName(it.n)
      if (!repoMeta.has(k)) repoMeta.set(k, it)
    }
  }
  let apps = appsData?.apps ? selectNewestApps(appsData.apps, APPS_LIMIT, date, repoMeta, recentApps) : []
  if (apps.length === 0 && appsData?.apps?.length) {
    apps = selectNewestApps(appsData.apps, APPS_LIMIT, date, repoMeta)
  }
  const news = selectNewsItems(newsData, NEWS_LIMIT, recentNews)

  const starsToday = typeof meta?.starsToday === 'number' && Number.isFinite(meta.starsToday) && meta.starsToday > 0 ? meta.starsToday : undefined
  const top = trending[0]
  const topTitle = repoDisplayTitle(top.name)
  const rawSubject = `Git of Anton Daily: ${topTitle}, open-source picks & AI news (${date})`
  const subject = rawSubject.replace(/[\r\n]+/g, ' ').trim()
  const previewText = `${NEWSLETTER_TAGLINE}: featuring ${topTitle}${gem ? `, ${repoDisplayTitle(gem.name)}` : ''}, and fresh AI & engineering reads.`

  // Postal-free footer: no physical address is included (not required in our jurisdiction;
  // TODO: add a mailing address here only if required by Resend compliance).
  const footerUnsubHtml =
    mode === 'broadcast'
      ? `<a href="${RESEND_UNSUBSCRIBE_PLACEHOLDER}" style="color:${MUTED};text-decoration:underline;">Unsubscribe in one click</a>`
      : 'Dry-run preview (live broadcasts include a one-click unsubscribe link)'
  const footerUnsubText =
    mode === 'broadcast'
      ? `Unsubscribe: ${RESEND_UNSUBSCRIBE_PLACEHOLDER}`
      : 'Dry-run preview (live broadcasts include the one-click unsubscribe link)'

  const readTime = estimateReadTime(trending, rising, gem, apps, news)
  const leadNews = news[0]
  const introParagraphs = [
    `<p style="margin:0 0 12px;font:400 15px/1.6 ${FONT_SANS};color:${INK};">A curated roundup of notable open-source projects gaining momentum — including <a href="${escapeHtml(top.pageUrl)}" style="color:${ACCENT};text-decoration:none;font-weight:700;">${escapeHtml(topTitle)}</a> — along with fresh app releases and engineering reads.</p>`,
    leadNews
      ? `<p style="margin:0;font:400 15px/1.6 ${FONT_SANS};color:${INK};">Also inside: <a href="${escapeHtml(leadNews.url)}" style="color:${ACCENT};text-decoration:none;font-weight:600;">${escapeHtml(leadNews.title)}</a> from ${escapeHtml(leadNews.sourceName)}, more highlights from AI labs and developer blogs, and links to live trackers.</p>`
      : `<p style="margin:0;font:400 15px/1.6 ${FONT_SANS};color:${INK};">Inside this issue: featured open-source projects, rising tools${gem ? ', a hidden gem spotlight' : ''}, and installable releases.</p>`,
  ].join('')

  const introBoxHtml = renderBoxHtml(
    `<p style="margin:0 0 12px;font:700 16px/1.3 ${FONT_SANS};color:${INK};">Today in open source,</p>${introParagraphs}`,
  )

  const summaryBoxHtml = renderSummaryBoxHtml(readTime, trending, gem, news, rising, apps)

  const featuredBoxes: string[] = [
    renderFeaturedRepoBoxHtml('Featured Project', trending[0]),
  ]
  if (trending[1]) featuredBoxes.push(renderFeaturedRepoBoxHtml('Spotlight', trending[1]))
  if (gem) featuredBoxes.push(renderFeaturedRepoBoxHtml('Hidden Gem', gem))

  const signalsBoxHtml = renderSignalsBoxHtml(rising, trending.slice(2), apps, news)
  const resourcesBoxHtml = renderResourcesBoxHtml()

  const html = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${escapeHtml(subject)}</title></head>`,
    `<body style="margin:0;padding:24px 12px;background:#f5f5f5;color:${INK};font:15px/1.6 ${FONT_SANS};">`,
    '<div style="display:none;max-height:0;overflow:hidden;opacity:0;">' + escapeHtml(previewText) + '</div>',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><tr><td align="center">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;border-collapse:collapse;"><tr><td>',
    renderMastheadHtml(date),
    introBoxHtml,
    summaryBoxHtml,
    ...featuredBoxes,
    signalsBoxHtml,
    resourcesBoxHtml,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;"><tr><td align="center" style="padding:10px 16px 6px;font:400 12px/1.55 ${FONT_SANS};color:${MUTED};">`,
    `You are receiving this email because you confirmed your subscription on <a href="${SITE_URL}/" style="color:${MUTED};text-decoration:underline;">Git of Anton</a>. Descriptions come from each project; news headlines link directly to each publication.<br>`,
    `${footerUnsubHtml} &middot; <a href="${SITE_URL}/privacy/" style="color:${MUTED};text-decoration:underline;">Privacy Policy</a> &middot; Reply with feedback or removal requests.`,
    '</td></tr></table>',
    '</td></tr></table>',
    '</td></tr></table>',
    '</body></html>',
  ].join('\n')

  const textParts: string[] = [
    `GIT OF ANTON DAILY (${date})`,
    NEWSLETTER_TAGLINE,
    '',
    'FEATURED PROJECTS',
    ...trending.map(renderRepoLineText),
    `Explore more: ${SITE_URL}/trending/`,
  ]

  if (news.length > 0) {
    textParts.push('', 'AI & OPEN-SOURCE NEWS', ...news.map(renderNewsLineText), `All news: ${SITE_URL}/news/`)
  }
  if (rising.length > 0) {
    textParts.push('', 'RISING PROJECTS', ...rising.map(renderRepoLineText), `Explore rising: ${SITE_URL}/rising/`)
  }
  if (gem) {
    textParts.push('', 'HIDDEN GEM', renderRepoLineText(gem), `More gems: ${SITE_URL}/gems/`)
  }
  if (apps.length > 0) {
    textParts.push('', 'OPEN-SOURCE APPS', ...apps.map(renderAppLineText), `All apps: ${SITE_URL}/apps/`)
  }

  textParts.push(
    '',
    'MORE RESOURCES',
    `- Trending Repos: ${SITE_URL}/trending/`,
    `- Open-Source Apps: ${SITE_URL}/apps/`,
    `- Hidden Gems: ${SITE_URL}/gems/`,
    `- Live News Feed: ${SITE_URL}/news/`,
    `- Toolbox & MCP: ${SITE_URL}/toolbox/`,
    `- Tech Radar: ${SITE_URL}/radar/`,
    '',
    '---',
    `You are receiving this email because you confirmed your subscription on Git of Anton (${SITE_URL}/)`,
    footerUnsubText,
    `Privacy Policy: ${SITE_URL}/privacy/`,
    'Reply to this email with feedback or removal requests.',
  )
  const text = textParts.join('\n')

  assertAllowedLinks(html, text, mode === 'broadcast', true)

  return {
    date,
    mode,
    subject,
    previewText,
    html,
    text,
    trending,
    rising,
    gem,
    apps,
    news,
    ...(starsToday !== undefined ? { starsToday } : {}),
  }
}

export type SendDryRunOptions = {
  apiKey: string
  to: string
  content: NewsletterContent
  fetcher?: FetchLike
}

/** Send a single preview email via Resend transactional POST /emails. Never logs recipient or API key. */
export async function sendDryRunEmail(opts: SendDryRunOptions): Promise<{ id: string }> {
  const apiKey = opts.apiKey.trim()
  const to = opts.to.trim()
  if (!apiKey) throw new Error('Missing RESEND_API_KEY')
  if (!to || !SIMPLE_EMAIL_RE.test(to)) throw new Error('Missing or invalid NEWSLETTER_TEST_TO')
  const fetcher: FetchLike = opts.fetcher ?? ((input, init) => fetch(input, init))

  const res = await fetcher(`${RESEND_API_BASE}/emails`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      from: NEWSLETTER_FROM,
      to: [to],
      reply_to: [NEWSLETTER_REPLY_TO],
      subject: `[DRY RUN] ${opts.content.subject}`,
      html: opts.content.html,
      text: opts.content.text,
    }),
  })
  if (!res.ok) {
    // Never include response body or recipient email in error messages.
    throw new Error(`Resend transactional email failed (HTTP ${res.status})`)
  }
  const data = (await res.json()) as { id?: string }
  if (!data?.id || typeof data.id !== 'string') {
    throw new Error('Resend transactional email response missing id')
  }
  return { id: data.id }
}

export type SendBroadcastOptions = {
  apiKey: string
  segmentId: string
  content: NewsletterContent
  fetcher?: FetchLike
}

/** Create a Resend broadcast for the confirmed segment (POST /broadcasts) and send it (POST /broadcasts/{id}/send). */
export async function sendBroadcast(opts: SendBroadcastOptions): Promise<{ id: string }> {
  const apiKey = opts.apiKey.trim()
  const segmentId = opts.segmentId.trim()
  if (!apiKey) throw new Error('Missing RESEND_API_KEY')
  if (!segmentId) throw new Error('Missing RESEND_AUDIENCE_ID')
  if (!opts.content.html.includes(RESEND_UNSUBSCRIBE_PLACEHOLDER)) {
    throw new Error('Broadcast HTML must contain the Resend unsubscribe placeholder')
  }
  const fetcher: FetchLike = opts.fetcher ?? ((input, init) => fetch(input, init))
  const headers = {
    authorization: `Bearer ${apiKey}`,
    'content-type': 'application/json',
  }

  // Resend Broadcast docs: including {{{RESEND_UNSUBSCRIBE_URL}}} causes Resend to manage unsubscribes
  // and automatically attach RFC 8058 List-Unsubscribe + List-Unsubscribe-Post one-click headers.
  const createRes = await fetcher(`${RESEND_API_BASE}/broadcasts`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({
      segment_id: segmentId,
      from: NEWSLETTER_FROM,
      reply_to: [NEWSLETTER_REPLY_TO],
      name: `Git of Anton Daily — ${opts.content.date}`,
      subject: opts.content.subject,
      preview_text: opts.content.previewText,
      html: opts.content.html,
      text: opts.content.text,
    }),
  })
  if (!createRes.ok) {
    throw new Error(`Resend create broadcast failed (HTTP ${createRes.status})`)
  }
  const created = (await createRes.json()) as { id?: string }
  if (!created?.id || typeof created.id !== 'string') {
    throw new Error('Resend create broadcast response missing id')
  }

  const sendRes = await fetcher(`${RESEND_API_BASE}/broadcasts/${encodeURIComponent(created.id)}/send`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({}),
  })
  if (!sendRes.ok) {
    throw new Error(`Resend send broadcast failed (HTTP ${sendRes.status})`)
  }
  return { id: created.id }
}

export type ResendContact = {
  id: string
  email: string
  unsubscribed: boolean
}

export type SyncD1Fn = <T = Record<string, unknown>>(
  sql: string,
  params?: unknown[],
) => Promise<{ results: T[]; meta: { rows_read?: number; rows_written?: number } }>

export type SyncD1BulkFn = (
  sql: string,
  rows: unknown[],
  rowsPerChunk?: number,
  writeFactor?: number,
  extraParams?: unknown[],
) => Promise<void>

export type SyncSubscribersOptions = {
  apiKey: string
  segmentId?: string
  now?: Date
  fetcher?: FetchLike
  d1Fn?: SyncD1Fn
  d1BulkWriteFn?: SyncD1BulkFn
}

export type SyncSubscribersSummary = {
  oldPendingNoToken: number
  purgedPending: number
  resendContacts: number
  unsubscribedInResend: number
  unsyncedConfirmed: number
  resendSynced: number
  resendSyncFailed: number
  skippedResendSegment: boolean
}

/** Paginate GET /contacts?limit=100 from Resend. Never leaks API key, response body, or emails in errors. */
export async function listResendContacts(apiKey: string, fetcher: FetchLike = fetch): Promise<ResendContact[]> {
  const key = apiKey.trim()
  if (!key) throw new Error('Missing RESEND_API_KEY')
  const contacts: ResendContact[] = []
  let after: string | undefined
  for (let page = 0; page < MAX_CONTACT_PAGES; page++) {
    const qs = new URLSearchParams({ limit: '100' })
    if (after) qs.set('after', after)
    const res = await fetcher(`${RESEND_API_BASE}/contacts?${qs.toString()}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      throw new Error(`Resend list contacts failed (HTTP ${res.status})`)
    }
    const body = (await res.json()) as {
      has_more?: boolean
      data?: Array<{ id?: unknown; email?: unknown; unsubscribed?: unknown }>
    }
    const rows = Array.isArray(body?.data) ? body.data : []
    for (const r of rows) {
      if (typeof r?.id === 'string' && typeof r?.email === 'string') {
        contacts.push({
          id: r.id,
          email: r.email.trim().toLowerCase(),
          unsubscribed: r.unsubscribed === true,
        })
      }
    }
    if (!body?.has_more || rows.length === 0) break
    const lastId = rows[rows.length - 1]?.id
    if (typeof lastId !== 'string' || !lastId || lastId === after) break
    after = lastId
  }
  return contacts
}

/** Create/update a Resend contact as subscribed and attach it to the segment. Returns false on failure (no PII logged). */
export async function addResendContact(
  apiKey: string,
  segmentId: string,
  email: string,
  fetcher: FetchLike = fetch,
): Promise<boolean> {
  const headers = {
    authorization: `Bearer ${apiKey.trim()}`,
    'content-type': 'application/json',
  }
  try {
    const res = await fetcher(`${RESEND_API_BASE}/contacts`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        email,
        unsubscribed: false,
        segments: [{ id: segmentId }],
      }),
    })
    if (res.ok) return true
    if (res.status === 409 || res.status === 422) {
      const encodedEmail = encodeURIComponent(email)
      const patchRes = await fetcher(`${RESEND_API_BASE}/contacts/${encodedEmail}`, {
        method: 'PATCH',
        headers,
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ unsubscribed: false }),
      })
      if (!patchRes.ok) return false
      const segRes = await fetcher(`${RESEND_API_BASE}/contacts/${encodedEmail}/segments/${encodeURIComponent(segmentId)}`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(15_000),
      })
      return segRes.ok
    }
    return false
  } catch {
    return false
  }
}

/**
 * Pre-send subscriber maintenance:
 *   1. Count legacy pending rows with no confirm token (skipped — no backfill emails, count logged only).
 *   2. Delete never-confirmed pending rows older than 30 days (with no active confirmation token),
 *      return old expired pending rows with confirmed_at set to 'unsubscribed' (confirm_sends=0, no token),
 *      and reset confirm_sends=0 for unsubscribed rows already at the cap.
 *   3. Sync Resend contacts marked unsubscribed -> D1 status='unsubscribed' (only synced confirmed rows,
 *      so a freshly confirmed resubscriber with resend_synced=0 is retried rather than reverted).
 *   4. Retry confirmed rows with resend_synced=0 -> Resend segment and mark resend_synced=1.
 */
export async function syncSubscribers(opts: SyncSubscribersOptions): Promise<SyncSubscribersSummary> {
  const apiKey = opts.apiKey.trim()
  if (!apiKey) throw new Error('Missing RESEND_API_KEY')
  const segmentId = opts.segmentId?.trim() ?? ''
  const now = opts.now ?? new Date()
  const fetcher: FetchLike = opts.fetcher ?? ((input, init) => fetch(input, init))
  const runD1: SyncD1Fn = opts.d1Fn ?? d1
  const runD1Bulk: SyncD1BulkFn = opts.d1BulkWriteFn ?? d1BulkWrite

  // 1. Legacy pending rows without confirm token: skip (no backfill emails), log count only.
  const noTokenRes = await runD1<{ count: number }>(
    "SELECT COUNT(*) AS count FROM subscribers WHERE status = 'pending' AND confirm_token IS NULL",
  )
  const oldPendingNoToken = Number(noTokenRes.results?.[0]?.count ?? 0)

  // 2. Delete never-confirmed pending rows older than 30 days whose confirmation token is absent or expired.
  const nowIso = now.toISOString()
  const retentionCutoff = new Date(now.getTime() - PENDING_RETENTION_MS).toISOString()
  const expiredRes = await runD1<{ count: number }>(
    "SELECT COUNT(*) AS count FROM subscribers WHERE status = 'pending' AND confirmed_at IS NULL AND created_at < ?1 AND (token_expires IS NULL OR token_expires < ?2)",
    [retentionCutoff, nowIso],
  )
  const purgedPending = Number(expiredRes.results?.[0]?.count ?? 0)
  if (purgedPending > 0) {
    await runD1(
      "DELETE FROM subscribers WHERE status = 'pending' AND confirmed_at IS NULL AND created_at < ?1 AND (token_expires IS NULL OR token_expires < ?2)",
      [retentionCutoff, nowIso],
    )
  }

  // 2b. Return old expired pending rows that were previously confirmed back to 'unsubscribed' with no token and reset count.
  await runD1(
    "UPDATE subscribers SET status = 'unsubscribed', confirm_token = NULL, token_expires = NULL, confirm_sends = 0, resend_synced = 0 WHERE status = 'pending' AND confirmed_at IS NOT NULL AND created_at < ?1 AND (token_expires IS NULL OR token_expires < ?2)",
    [retentionCutoff, nowIso],
  )
  // 2c. Reset confirm_sends for unsubscribed rows already at the cap so they can resubscribe later.
  await runD1(
    "UPDATE subscribers SET confirm_sends = 0 WHERE status = 'unsubscribed' AND confirm_sends >= ?1",
    [MAX_CONFIRM_SENDS],
  )

  // 3. Sync Resend unsubscribed contacts -> D1 status='unsubscribed'.
  const contacts = await listResendContacts(apiKey, fetcher)
  const unsubscribedEmails = [...new Set(contacts.filter((c) => c.unsubscribed).map((c) => c.email))]
  if (unsubscribedEmails.length > 0) {
    await runD1Bulk(
      "UPDATE subscribers SET status = 'unsubscribed', token_expires = NULL, confirm_sends = 0, resend_synced = 0 WHERE email IN (SELECT value FROM json_each(?1)) AND status = 'confirmed' AND resend_synced = 1",
      unsubscribedEmails,
      500,
      2,
    )
  }

  // 4. Retry confirmed rows with resend_synced=0 -> Resend segment.
  let unsyncedConfirmed = 0
  let resendSynced = 0
  let resendSyncFailed = 0
  const skippedResendSegment = !segmentId
  if (segmentId) {
    const unsyncedRes = await runD1<{ email: string }>(
      "SELECT email FROM subscribers WHERE status = 'confirmed' AND resend_synced = 0 LIMIT ?1",
      [SYNC_RETRY_LIMIT],
    )
    const unsyncedRows = unsyncedRes.results ?? []
    unsyncedConfirmed = unsyncedRows.length
    const syncedEmails: string[] = []
    for (const row of unsyncedRows) {
      if (typeof row?.email !== 'string' || !row.email) continue
      const ok = await addResendContact(apiKey, segmentId, row.email, fetcher)
      if (ok) syncedEmails.push(row.email)
      else resendSyncFailed++
    }
    if (syncedEmails.length > 0) {
      await runD1Bulk(
        "UPDATE subscribers SET resend_synced = 1 WHERE email IN (SELECT value FROM json_each(?1)) AND status = 'confirmed'",
        syncedEmails,
        500,
        2,
      )
    }
    resendSynced = syncedEmails.length
  }

  return {
    oldPendingNoToken,
    purgedPending,
    resendContacts: contacts.length,
    unsubscribedInResend: unsubscribedEmails.length,
    unsyncedConfirmed,
    resendSynced,
    resendSyncFailed,
    skippedResendSegment,
  }
}

/** Read RESEND_AUDIENCE_ID from wrangler.jsonc vars when not passed via env. */
export function readAudienceIdFromWrangler(wranglerPath = new URL('../../wrangler.jsonc', import.meta.url)): string {
  try {
    const raw = readFileSync(wranglerPath, 'utf8')
    const m = raw.match(/"RESEND_AUDIENCE_ID"\s*:\s*"([^"]*)"/)
    return m ? m[1].trim() : ''
  } catch {
    return ''
  }
}

function parseArgs(argv: string[]) {
  const args: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) {
        args[key] = true
      } else {
        args[key] = next
        i++
      }
    }
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const apiKey = process.env.RESEND_API_KEY?.trim() ?? ''
  const segmentId = process.env.RESEND_AUDIENCE_ID?.trim() || readAudienceIdFromWrangler()

  if (args['sync-only']) {
    const summary = await syncSubscribers({ apiKey, segmentId })
    log('newsletter sync complete', summary)
    return
  }

  const dateInput =
    (typeof args.date === 'string' && args.date.trim()) ||
    process.env.NEWSLETTER_DATE?.trim() ||
    utcDay(new Date())

  // Default to dry_run=true unless explicitly requested to send live broadcast (DRY_RUN=false or --send-broadcast).
  const dryRunEnv = process.env.DRY_RUN?.trim().toLowerCase()
  const dryRun = args['send-broadcast'] ? false : args['dry-run'] ? true : dryRunEnv !== 'false' && dryRunEnv !== '0'
  const mode: NewsletterMode = dryRun ? 'dry-run' : 'broadcast'

  const hasKv = Boolean(process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID && process.env.KV_NAMESPACE_ID)
  let sentLog: NewsletterSentLog | null = null
  if (hasKv) {
    try {
      sentLog = await loadSentLog()
    } catch (e) {
      log('newsletter: could not read sent log from KV, continuing without dedupe', {
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }

  const content = await buildNewsletter({ date: dateInput, mode, sentLog })

  if (dryRun) {
    const testTo = process.env.NEWSLETTER_TEST_TO?.trim() ?? ''
    const { id } = await sendDryRunEmail({ apiKey, to: testTo, content })
    log('newsletter sent', {
      mode,
      date: content.date,
      emailId: id,
      trending: content.trending.length,
      rising: content.rising.length,
      gems: content.gem ? 1 : 0,
      apps: content.apps.length,
      news: content.news.length,
    })
    return
  }

  const { id } = await sendBroadcast({ apiKey, segmentId, content })
  if (hasKv) {
    try {
      const updated = recordSentItems(sentLog ?? emptySentLog(), content)
      await saveSentLog(updated)
    } catch (e) {
      log('newsletter: broadcast sent but failed to save sent log to KV', {
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }
  log('newsletter sent', {
    mode,
    date: content.date,
    broadcastId: id,
    trending: content.trending.length,
    rising: content.rising.length,
    gems: content.gem ? 1 : 0,
    apps: content.apps.length,
    news: content.news.length,
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
