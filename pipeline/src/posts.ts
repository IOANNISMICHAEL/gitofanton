// Shared helpers for daily repo-explainer videos (videos.ts) and the weekly newsletter (newsletter.ts):
// date validation, hard eligibility rules, URL/description sanitization, and the KV `featured` log.
import { gunzipSync } from 'node:zlib'
import { kvGet, kvPut } from './cf.ts'
import { GEMS_MIN_AGE_DAYS } from './config.ts'
import { daysBetween, gzipJson, utcDay } from './util.ts'

export const SITE_URL = 'https://gitofanton.com'
export const DATA_BASE_URL = `${SITE_URL}/data`

export const FEATURED_KV_KEY = 'featured'

export const MIN_ITEM_AGE_DAYS = GEMS_MIN_AGE_DAYS // 30 days
export const FEATURED_RETENTION_DAYS = 60
export const KV_MAX_VALUE_BYTES = 25 * 1024 * 1024 // 25 MiB Cloudflare KV limit

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export type FeaturedRecord = {
  item: string
  date: string
  /** `repo-video` = the daily explainer videos (videos.ts). */
  format: string
  /** GitHub repo id, so a renamed repo still counts as used. */
  id?: number
  milestones: string[]
}

export type MetaJson = {
  generatedAt?: string
  starsToday?: number
  trendingTopics?: string[]
  counts?: Record<string, number>
  categoryCounts?: Record<string, number>
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>

/** Validate YYYY-MM-DD and ensure it is a real UTC calendar date. */
export function isValidDate(date: string): boolean {
  if (!DATE_RE.test(date)) return false
  const ms = Date.parse(`${date}T00:00:00Z`)
  if (!Number.isFinite(ms)) return false
  return utcDay(new Date(ms)) === date
}

export function assertValidDate(date: string): string {
  if (!isValidDate(date)) throw new Error(`Invalid date (expected YYYY-MM-DD): ${date}`)
  return date
}

// ---------- Eligibility & featured log ----------

export type CandidateCheck = {
  name: string
  stars: number
  rank: number | null
  createdAt?: string | null
  flag?: string | null
  /** True only for sources that already enforce >=30d and unflagged when `cr` is not emitted (apps.json). */
  allowMissingCreatedAt?: boolean
}

/** Hard safety filter: never flagged, never under 30 days old. */
export function passesHardRules(c: CandidateCheck, date: string): boolean {
  if (c.flag) return false
  if (!c.createdAt) return Boolean(c.allowMissingCreatedAt)
  if (!isValidDate(c.createdAt.slice(0, 10))) return false
  return daysBetween(c.createdAt.slice(0, 10), date) >= MIN_ITEM_AGE_DAYS
}

/** Canonical sorted lowercase key for a 2–3 repo comparison pair/group (`a|b` or `a|b|c`). */
export function comparePairKey(repos: readonly string[]): string {
  return [...repos].map((r) => r.trim().toLowerCase()).sort().join('|')
}

/** True when the exact set of repos already had a comparison video (order-independent). */
export function hadComparePair(repos: readonly string[], featured: readonly FeaturedRecord[]): boolean {
  const key = comparePairKey(repos)
  return featured.some((r) => r.format === 'repo-compare' && r.item.toLowerCase() === key)
}

/** Prune featured records older than `retentionDays` (default 60) relative to `date`. Repo videos and compare pairs stay forever. */
export function pruneFeatured(
  records: readonly FeaturedRecord[],
  date: string,
  retentionDays = FEATURED_RETENTION_DAYS,
): FeaturedRecord[] {
  assertValidDate(date)
  return records.filter((r) => {
    if (!r || typeof r.item !== 'string' || !isValidDate(r.date)) return false
    if (r.format === 'repo-video' || r.format === 'repo-compare') return true
    const age = daysBetween(r.date, date)
    return age <= retentionDays
  })
}

function parseMaybeGzipJson<T>(buf: Buffer): T {
  const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
  const text = (isGzip ? gunzipSync(buf) : buf).toString('utf8')
  return JSON.parse(text) as T
}

export async function loadFeatured(getter: (key: string) => Promise<Buffer | null> = kvGet): Promise<FeaturedRecord[]> {
  const buf = await getter(FEATURED_KV_KEY)
  if (!buf) return []
  const parsed = parseMaybeGzipJson<unknown>(buf)
  if (!Array.isArray(parsed)) throw new Error('KV featured record is not a JSON array')
  return parsed as FeaturedRecord[]
}

export async function saveFeatured(
  records: readonly FeaturedRecord[],
  putter: (key: string, value: Buffer) => Promise<void> = kvPut,
): Promise<void> {
  await putter(FEATURED_KV_KEY, gzipJson(records))
}

// ---------- URL & text sanitization ----------

const REPO_NAME_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/
const SAFE_PATH_RE = /^\/[a-z0-9][a-z0-9._/-]{0,198}\/?$/

export function githubUrlFor(fullName: string, releaseUrl?: string | null): string {
  if (releaseUrl) {
    try {
      const u = new URL(releaseUrl)
      if (u.protocol === 'https:' && u.hostname === 'github.com') return u.toString()
    } catch {
      // fall through
    }
  }
  if (!REPO_NAME_RE.test(fullName)) throw new Error(`Invalid repository name: ${fullName}`)
  return `https://github.com/${fullName}`
}

export function cardPathFor(fullName: string, ip?: string | null): string | null {
  if (ip && SAFE_PATH_RE.test(ip)) {
    const stripped = ip.replace(/^\/+|\/+$/g, '')
    if (!stripped.includes('..')) return stripped
  }
  if (REPO_NAME_RE.test(fullName)) {
    return `repo/${fullName.toLowerCase()}`
  }
  return null
}

export function pageUrlFor(fullName: string, ip?: string | null, fallbackPath = '/trending/'): string {
  const cp = cardPathFor(fullName, ip)
  if (cp) return `${SITE_URL}/${cp}/`
  return `${SITE_URL}${fallbackPath}`
}

const ZERO_WIDTH_AND_FORMAT_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]|\p{Cf}/gu
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g
const URL_RE = /(?:https?|ftp):\/\/\S+|\bwww\.\S+/gi
const EMAIL_RE = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g
const BARE_DOMAIN_RE = /\b(?:[a-z0-9-]+\.)+[a-z]{2,24}(?:[/?#][^\s.,;:!?)\]}'"]*)?(?=$|[\s.,;:!?)\]}'"])/gi
const MENTION_OR_TAG_RE = /(^|\s)[@#][A-Za-z0-9_.-]+/g

/**
 * Sanitize untrusted third-party repo descriptions so no URLs, bare domains,
 * control/zero-width/bidi characters, @mentions, or #hashtags leak into post text.
 */
export function cleanDescription(desc: string | null | undefined, maxLen = 120): string | null {
  if (!desc) return null
  const cleaned = desc
    .replace(ZERO_WIDTH_AND_FORMAT_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(URL_RE, '')
    .replace(EMAIL_RE, '')
    .replace(BARE_DOMAIN_RE, '')
    .replace(MENTION_OR_TAG_RE, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return null
  const limit = Math.max(1, maxLen)
  return cleaned.length > limit ? `${cleaned.slice(0, limit - 1).trimEnd()}…` : cleaned
}
