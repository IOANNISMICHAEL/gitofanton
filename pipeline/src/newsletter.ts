// Weekly newsletter builder and Resend sender (Phase 6 step 7).
// Reads public JSON from https://gitofanton.com/data/, applies posts.ts hard eligibility rules
// (no flagged repos, no <30-day repos) and description sanitization, renders repo-first HTML + text
// with a strict gitofanton.com / github.com link whitelist, and sends via plain fetch to Resend:
//   - dry_run=true  -> POST /emails to NEWSLETTER_TEST_TO (owner preview)
//   - dry_run=false -> POST /broadcasts + POST /broadcasts/{id}/send to RESEND_AUDIENCE_ID
// Privacy: never log email addresses, API keys, or upstream error bodies (log counts & IDs only).
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import type { AppEntry, AppsData, Platform } from './apps.ts'
import { d1, d1BulkWrite } from './cf.ts'
import {
  DATA_BASE_URL,
  SITE_URL,
  assertValidDate,
  cleanDescription,
  githubUrlFor,
  pageUrlFor,
  passesHardRules,
  type FetchLike,
  type MetaJson,
} from './posts.ts'
import { log, readJson, utcDay } from './util.ts'
import type { Item, View } from './write-json.ts'

export const RESEND_API_BASE = 'https://api.resend.com'
export const NEWSLETTER_FROM = 'Git of Anton <hello@gitofanton.com>'
export const NEWSLETTER_REPLY_TO = 'gitofanton@gmail.com'
export const NEWSLETTER_TAGLINE = 'The open-source tools actually taking off, with numbers'
export const RESEND_UNSUBSCRIBE_PLACEHOLDER = '{{{RESEND_UNSUBSCRIBE_URL}}}'
export const PENDING_RETENTION_DAYS = 30
const PENDING_RETENTION_MS = PENDING_RETENTION_DAYS * 24 * 60 * 60 * 1000
const MAX_CONFIRM_SENDS = 3
const SYNC_RETRY_LIMIT = 500
const MAX_CONTACT_PAGES = 1000

export const TRENDING_LIMIT = 5
export const RISING_LIMIT = 3
export const APPS_LIMIT = 3

const REPO_NAME_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/
const SIMPLE_EMAIL_RE = /^[^\s@"<>,;:()\\[\]]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i
const ALLOWED_LINK_HOSTS = new Set(['gitofanton.com', 'github.com'])

const PLATFORM_LABEL: Record<Platform, string> = {
  android: 'Android',
  ios: 'iOS',
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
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
  starsToday?: number
}

export type BuildNewsletterOptions = {
  date: string
  mode?: NewsletterMode
  fetcher?: FetchLike
  dataBaseUrl?: string
}

const normName = (name: string) => name.trim().toLowerCase()
const fmtNum = (n: number) => Math.round(n).toLocaleString('en-US')

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Check whether a URL points strictly to https://gitofanton.com or https://github.com (or the Resend placeholder). */
export function isAllowedLink(url: string, allowResendPlaceholder = false): boolean {
  if (allowResendPlaceholder && url === RESEND_UNSUBSCRIBE_PLACEHOLDER) return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && ALLOWED_LINK_HOSTS.has(parsed.hostname)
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

/** Throw if any link in HTML or plain text points outside gitofanton.com / github.com (or Resend placeholder in broadcast mode). */
export function assertAllowedLinks(html: string, text: string, allowResendPlaceholder: boolean): void {
  const links = extractLinks(html, text)
  for (const link of links) {
    if (!isAllowedLink(link, allowResendPlaceholder)) {
      throw new Error(`Disallowed newsletter link detected: ${link}`)
    }
  }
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
    out.push({
      name: item.n,
      rank: keepRank ? i + 1 : null,
      stars: item.s,
      gain: item.g,
      language: item.l ? cleanDescription(item.l, 32) : null,
      description: cleanDescription(item.d, 140),
      githubUrl: assertSafeRepoLink(githubUrlFor(item.n)),
      pageUrl: assertSafeRepoLink(pageUrlFor(item.n, item.ip, fallbackPath)),
    })
  }
  return out
}

function selectNewestApps(
  apps: readonly AppEntry[],
  limit: number,
  date: string,
  repoMeta: Map<string, Item>,
): NewsletterAppItem[] {
  const eligible: NewsletterAppItem[] = []
  const seen = new Set<string>()
  for (let i = 0; i < apps.length; i++) {
    const app = apps[i]
    if (!app || typeof app.n !== 'string' || !REPO_NAME_RE.test(app.n)) continue
    const key = normName(app.n)
    if (seen.has(key)) continue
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

function renderRepoRowHtml(item: NewsletterRepoItem): string {
  const rankBadge =
    item.rank !== null
      ? `<span style="display:inline-block;min-width:26px;font:600 12px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:#9ca3af;">#${item.rank}</span>`
      : ''
  const lang = item.language ? ` &middot; ${escapeHtml(item.language)}` : ''
  const desc = item.description
    ? `<p style="margin:6px 0 0;font-size:14px;line-height:1.5;color:#cbd5e1;">${escapeHtml(item.description)}</p>`
    : ''
  return [
    '<tr><td style="padding:14px 0;border-bottom:1px solid #1e2128;">',
    `<div style="font-size:16px;font-weight:600;line-height:1.35;">${rankBadge}<a href="${escapeHtml(item.pageUrl)}" style="color:#f4f5f7;text-decoration:none;">${escapeHtml(item.name)}</a></div>`,
    `<div style="margin-top:4px;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:#9ca3af;">${fmtNum(item.stars)} stars &middot; <span style="color:#f4f5f7;">+${fmtNum(item.gain)} this week</span>${lang} &middot; <a href="${escapeHtml(item.githubUrl)}" style="color:#9ca3af;text-decoration:underline;">GitHub</a></div>`,
    desc,
    '</td></tr>',
  ].join('')
}

function renderAppRowHtml(app: NewsletterAppItem): string {
  const platforms = app.platforms.map((p) => PLATFORM_LABEL[p]).join(', ')
  const releaseBits = [app.tag ? escapeHtml(app.tag) : '', app.released ? escapeHtml(app.released) : '', platforms ? escapeHtml(platforms) : '']
    .filter(Boolean)
    .join(' &middot; ')
  const desc = app.description
    ? `<p style="margin:6px 0 0;font-size:14px;line-height:1.5;color:#cbd5e1;">${escapeHtml(app.description)}</p>`
    : ''
  return [
    '<tr><td style="padding:14px 0;border-bottom:1px solid #1e2128;">',
    `<div style="font-size:16px;font-weight:600;line-height:1.35;"><a href="${escapeHtml(app.pageUrl)}" style="color:#f4f5f7;text-decoration:none;">${escapeHtml(app.name)}</a></div>`,
    `<div style="margin-top:4px;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:#9ca3af;">${fmtNum(app.stars)} stars &middot; <span style="color:#f4f5f7;">+${fmtNum(app.gain)} this week</span>${releaseBits ? ` &middot; ${releaseBits}` : ''} &middot; <a href="${escapeHtml(app.releaseUrl)}" style="color:#9ca3af;text-decoration:underline;">Release</a></div>`,
    desc,
    '</td></tr>',
  ].join('')
}

function renderRepoLineText(item: NewsletterRepoItem): string {
  const prefix = item.rank !== null ? `#${item.rank} ` : '- '
  const lang = item.language ? ` [${item.language}]` : ''
  const lines = [
    `${prefix}${item.name} — ${fmtNum(item.stars)} stars (+${fmtNum(item.gain)} this week)${lang}`,
    ...(item.description ? [`  ${item.description}`] : []),
    `  Stats: ${item.pageUrl}`,
    `  GitHub: ${item.githubUrl}`,
  ]
  return lines.join('\n')
}

function renderAppLineText(app: NewsletterAppItem): string {
  const platforms = app.platforms.map((p) => PLATFORM_LABEL[p]).join(', ')
  const meta = [app.tag, app.released, platforms].filter(Boolean).join(' · ')
  const lines = [
    `- ${app.name} — ${fmtNum(app.stars)} stars (+${fmtNum(app.gain)} this week)${meta ? ` (${meta})` : ''}`,
    ...(app.description ? [`  ${app.description}`] : []),
    `  Stats: ${app.pageUrl}`,
    `  Release: ${app.releaseUrl}`,
  ]
  return lines.join('\n')
}

/**
 * Fetch public data from gitofanton.com/data and build the weekly newsletter (subject, HTML, text).
 * Throws if trending data has no eligible items or if any output link violates the domain whitelist.
 */
export async function buildNewsletter(opts: BuildNewsletterOptions): Promise<NewsletterContent> {
  const date = assertValidDate(opts.date)
  const mode: NewsletterMode = opts.mode ?? 'broadcast'
  const fetcher: FetchLike = opts.fetcher ?? ((input, init) => fetch(input, init))
  const dataBase = (opts.dataBaseUrl ?? DATA_BASE_URL).replace(/\/+$/, '')

  const [meta, trendingView, risingView, gemsView, appsData] = await Promise.all([
    fetchOptionalJson<MetaJson>(fetcher, `${dataBase}/meta.json`),
    fetchJson<View>(fetcher, `${dataBase}/lists/trending/week/all.json`),
    fetchJson<View>(fetcher, `${dataBase}/lists/rising/all.json`),
    fetchJson<View>(fetcher, `${dataBase}/lists/gems/all.json`),
    fetchOptionalJson<AppsData>(fetcher, `${dataBase}/apps.json`),
  ])

  const usedRepos = new Set<string>()
  const trending = selectRepos(trendingView.items, TRENDING_LIMIT, date, usedRepos, '/trending/', true)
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
  const apps = appsData?.apps ? selectNewestApps(appsData.apps, APPS_LIMIT, date, repoMeta) : []

  const starsToday = typeof meta?.starsToday === 'number' && Number.isFinite(meta.starsToday) && meta.starsToday > 0 ? meta.starsToday : undefined
  const top = trending[0]
  const rawSubject = `Git of Anton Weekly: ${top.name} (+${fmtNum(top.gain)} stars) and what took off (${date})`
  const subject = rawSubject.replace(/[\r\n]+/g, ' ').trim()
  const previewText = `${NEWSLETTER_TAGLINE}: #1 ${top.name} (+${fmtNum(top.gain)}/wk)${gem ? `, gem ${gem.name}` : ''}.`

  // Postal-free footer: no physical address is included (not required in our jurisdiction;
  // TODO: add a mailing address here only if required by Resend compliance).
  const footerUnsubHtml =
    mode === 'broadcast'
      ? `<a href="${RESEND_UNSUBSCRIBE_PLACEHOLDER}" style="color:#cbd5e1;text-decoration:underline;">Unsubscribe in one click</a>`
      : 'Dry-run preview (live broadcasts include the one-click unsubscribe link)'
  const footerUnsubText =
    mode === 'broadcast'
      ? `Unsubscribe: ${RESEND_UNSUBSCRIBE_PLACEHOLDER}`
      : 'Dry-run preview (live broadcasts include the one-click unsubscribe link)'

  const summaryLine = starsToday
    ? `Snapshot ${date} &middot; ${fmtNum(starsToday)} stars gained across tracked GitHub repos today.`
    : `Snapshot ${date} &middot; Weekly star numbers straight from public GitHub data.`

  const htmlSections: string[] = [
    `<h2 style="margin:28px 0 6px;font-size:13px;letter-spacing:0.12em;text-transform:uppercase;color:#9ca3af;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">Trending this week · Top ${trending.length}</h2>`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${trending.map(renderRepoRowHtml).join('')}</table>`,
    `<p style="margin:12px 0 0;font-size:13px;"><a href="${SITE_URL}/trending/" style="color:#cbd5e1;text-decoration:underline;">See the full trending list &rarr;</a></p>`,
  ]

  if (rising.length > 0) {
    htmlSections.push(
      `<h2 style="margin:32px 0 6px;font-size:13px;letter-spacing:0.12em;text-transform:uppercase;color:#9ca3af;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">Fastest rising · Top ${rising.length}</h2>`,
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${rising.map(renderRepoRowHtml).join('')}</table>`,
      `<p style="margin:12px 0 0;font-size:13px;"><a href="${SITE_URL}/rising/" style="color:#cbd5e1;text-decoration:underline;">Explore rising repos &rarr;</a></p>`,
    )
  }

  if (gem) {
    htmlSections.push(
      '<h2 style="margin:32px 0 6px;font-size:13px;letter-spacing:0.12em;text-transform:uppercase;color:#9ca3af;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">Hidden gem of the week</h2>',
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${renderRepoRowHtml(gem)}</table>`,
      `<p style="margin:12px 0 0;font-size:13px;"><a href="${SITE_URL}/gems/" style="color:#cbd5e1;text-decoration:underline;">Browse hidden gems &rarr;</a></p>`,
    )
  }

  if (apps.length > 0) {
    htmlSections.push(
      '<h2 style="margin:32px 0 6px;font-size:13px;letter-spacing:0.12em;text-transform:uppercase;color:#9ca3af;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">Newest open-source apps</h2>',
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${apps.map(renderAppRowHtml).join('')}</table>`,
      `<p style="margin:12px 0 0;font-size:13px;"><a href="${SITE_URL}/apps/" style="color:#cbd5e1;text-decoration:underline;">All open-source apps &rarr;</a></p>`,
    )
  }

  const html = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${escapeHtml(subject)}</title></head>`,
    '<body style="margin:0;padding:24px 12px;background:#08090c;color:#f4f5f7;font:15px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;">',
    '<div style="max-width:600px;margin:0 auto;border:1px solid #1e2128;border-radius:10px;padding:28px 24px;background:#0d0f14;">',
    `<p style="margin:0 0 6px;font:600 12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:0.14em;text-transform:uppercase;color:#9ca3af;"><a href="${SITE_URL}/" style="color:#9ca3af;text-decoration:none;">Git of Anton</a> &middot; Weekly</p>`,
    `<h1 style="margin:0 0 8px;font-size:24px;line-height:1.25;color:#f4f5f7;">${escapeHtml(NEWSLETTER_TAGLINE)}</h1>`,
    `<p style="margin:0;font-size:13px;color:#9ca3af;">${summaryLine}</p>`,
    ...htmlSections,
    '<hr style="border:none;border-top:1px solid #1e2128;margin:32px 0 20px;">',
    '<p style="margin:0 0 8px;font-size:12px;line-height:1.5;color:#9ca3af;">You are receiving this email because you confirmed your subscription to the Git of Anton weekly roundup at <a href="https://gitofanton.com/" style="color:#cbd5e1;text-decoration:underline;">gitofanton.com</a>. Descriptions come from the projects themselves.</p>',
    `<p style="margin:0;font-size:12px;line-height:1.5;color:#9ca3af;">${footerUnsubHtml} &middot; <a href="${SITE_URL}/privacy/" style="color:#cbd5e1;text-decoration:underline;">Privacy</a> &middot; Reply to this email with questions or removal requests.</p>`,
    '</div>',
    '</body></html>',
  ].join('\n')

  const textParts: string[] = [
    `GIT OF ANTON WEEKLY (${date})`,
    NEWSLETTER_TAGLINE,
    ...(starsToday ? [`${fmtNum(starsToday)} stars gained across tracked GitHub repos today.`] : []),
    '',
    `TRENDING THIS WEEK (TOP ${trending.length})`,
    ...trending.map(renderRepoLineText),
    `Full list: ${SITE_URL}/trending/`,
  ]

  if (rising.length > 0) {
    textParts.push('', `FASTEST RISING (TOP ${rising.length})`, ...rising.map(renderRepoLineText), `Full list: ${SITE_URL}/rising/`)
  }
  if (gem) {
    textParts.push('', 'HIDDEN GEM OF THE WEEK', renderRepoLineText(gem), `More gems: ${SITE_URL}/gems/`)
  }
  if (apps.length > 0) {
    textParts.push('', 'NEWEST OPEN-SOURCE APPS', ...apps.map(renderAppLineText), `All apps: ${SITE_URL}/apps/`)
  }

  textParts.push(
    '',
    '---',
    `You are receiving this email because you confirmed your subscription at ${SITE_URL}/`,
    footerUnsubText,
    `Privacy: ${SITE_URL}/privacy/`,
    'Reply to this email with questions or removal requests.',
  )
  const text = textParts.join('\n')

  assertAllowedLinks(html, text, mode === 'broadcast')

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
      name: `Git of Anton Weekly — ${opts.content.date}`,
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

  const content = await buildNewsletter({ date: dateInput, mode })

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
    })
    return
  }

  const { id } = await sendBroadcast({ apiKey, segmentId, content })
  log('newsletter sent', {
    mode,
    date: content.date,
    broadcastId: id,
    trending: content.trending.length,
    rising: content.rising.length,
    gems: content.gem ? 1 : 0,
    apps: content.apps.length,
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
