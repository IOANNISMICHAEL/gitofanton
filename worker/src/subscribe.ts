// Email subscription double opt-in (phase 3.4 + phase 6 step 6 + phase 7 Revision 2):
//   POST /api/subscribe — same-site only, honeypot + Turnstile as a helper (two lanes: verified vs unverified) +
//                         atomic D1 per-network (8 total / 3 unverified, IPv6 /64), site-wide (80 total / 20 unverified),
//                         and per-canonical-inbox (3/day) limits, uniform 200 { ok: true } (no enumeration).
//                         Sends confirmation email and runs throttled Resend bounce check via ctx.waitUntil so response
//                         timing does not leak state.
//   GET  /api/confirm   — shows a confirmation page with a POST button (link scanners do not POST).
//   POST /api/confirm   — verifies 48h confirmation token hash, marks confirmed, tries once to sync to Resend.
//                         Unconfirmed resend_synced=0 rows are retried before each newsletter broadcast.
// Unsubscribe is handled canonically by Resend's broadcast unsubscribe link (synced back to D1 pre-send).
// Privacy: never store or log raw IP addresses, email addresses, tokens, secrets, or upstream error bodies.
import { escapeHtml } from './pages.ts'
import { normalizePagePath } from './paths.ts'

export type SubscribeEnv = {
  DB?: D1Database
  TURNSTILE_SECRET?: string
  RESEND_API_KEY?: string
  RESEND_AUDIENCE_ID?: string
}

export const SUBSCRIBE_ACTION = 'subscribe'
export const CONFIRM_EMAIL_SUBJECT = 'Confirm your Git of Anton subscription'
export const CONFIRM_EMAIL_SUBJECT_UNVERIFIED = 'Confirm your subscription to Git of Anton'
export const HONEYPOT_FIELD = 'topic_note'
export const MAX_SUBSCRIBE_BYTES = 4096
export const MAX_CONFIRM_BYTES = 1024
export const MAX_TURNSTILE_TOKEN_LENGTH = 2048
export const CONFIRM_TTL_MS = 48 * 60 * 60 * 1000
export const RESEND_COOLDOWN_MS = 10 * 60 * 1000
export const MAX_CONFIRM_SENDS = 3
export const MAX_NETWORK_SIGNUPS_PER_DAY = 8
export const MAX_UNVERIFIED_NETWORK_SIGNUPS_PER_DAY = 3
export const MAX_SITE_SIGNUPS_PER_DAY = 80
export const MAX_UNVERIFIED_SITE_SIGNUPS_PER_DAY = 20
export const MAX_INBOX_SIGNUPS_PER_DAY = 3
export const BOUNCE_CLOSE_UNVERIFIED_THRESHOLD = 5
export const BOUNCE_CLOSE_ALL_THRESHOLD = 10
export const BOUNCE_CHECK_INTERVAL_MS = 5 * 60 * 1000

const SITE_LIMIT_KEY = 'site'
const SITE_UNVERIFIED_LIMIT_KEY = 'site:unv'
const CLOSED_UNVERIFIED_KEY = 'closed:unverified'
const CLOSED_ALL_KEY = 'closed:all'
const BOUNCE_CHECK_KEY = 'bounce:checked_at'
const MAX_BOUNCE_LIST_PAGES = 3

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const SITEVERIFY_TIMEOUT_MS = 5_000
const RESEND_API = 'https://api.resend.com'
const SITE_ORIGIN = 'https://gitofanton.com'
export const FROM_ADDRESS = 'Git of Anton <hello@gitofanton.com>'
export const REPLY_TO_ADDRESS = 'gitofanton@gmail.com'

const EMAIL_RE = /^[^\s@"<>,;:()\\[\]]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/
// 32 random bytes encoded as unpadded base64url is always exactly 43 URL-safe characters.
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/
const IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/
const IPV6_GROUP_RE = /^[0-9a-f]{1,4}$/

/** Lowercased, trimmed address, or null. */
export function normalizeEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const e = v.trim().toLowerCase()
  if (e.length < 6 || e.length > 254 || e.split('@')[0].length > 64) return null
  return EMAIL_RE.test(e) ? e : null
}

function parseIpv4(s: string): [number, number, number, number] | null {
  const parts = s.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const p of parts) {
    if (!IPV4_OCTET_RE.test(p)) return null
    const n = Number(p)
    if (n > 255) return null
    nums.push(n)
  }
  return [nums[0], nums[1], nums[2], nums[3]]
}

function parseIpv6Side(side: string, allowTrailingIpv4: boolean): number[] | null {
  if (side === '') return []
  const tokens = side.split(':')
  const groups: number[] = []
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok.includes('.')) {
      if (!allowTrailingIpv4 || i !== tokens.length - 1) return null
      const v4 = parseIpv4(tok)
      if (!v4) return null
      groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
    } else {
      if (!IPV6_GROUP_RE.test(tok)) return null
      groups.push(parseInt(tok, 16))
    }
  }
  return groups
}

function parseIpv6(s: string): number[] | null {
  const lower = s.toLowerCase()
  if (!/^[0-9a-f:.]+$/.test(lower)) return null
  const halves = lower.split('::')
  if (halves.length > 2) return null

  if (halves.length === 1) {
    const groups = parseIpv6Side(halves[0], true)
    return groups && groups.length === 8 ? groups : null
  }

  const left = parseIpv6Side(halves[0], false)
  const right = parseIpv6Side(halves[1], true)
  if (!left || !right) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

/**
 * Canonical network identifier used only as HMAC input (never stored or logged):
 * - IPv4 -> 'v4:a.b.c.d'
 * - IPv4-mapped IPv6 (::ffff:0:0/96, dotted or hex) -> 'v4:a.b.c.d'
 * - IPv6 -> /64 prefix 'v6:xxxx:xxxx:xxxx:xxxx'
 * - Missing or unparseable -> 'unknown' (still rate-limited under a single shared daily bucket)
 */
export function normalizeNetwork(ip: string | null): string {
  if (!ip) return 'unknown'
  const raw = ip.trim()
  if (!raw || raw.length > 64) return 'unknown'

  const v4 = parseIpv4(raw)
  if (v4) return `v4:${v4[0]}.${v4[1]}.${v4[2]}.${v4[3]}`

  const v6 = parseIpv6(raw)
  if (!v6) return 'unknown'

  if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff) {
    const a = (v6[6] >> 8) & 0xff
    const b = v6[6] & 0xff
    const c = (v6[7] >> 8) & 0xff
    const d = v6[7] & 0xff
    return `v4:${a}.${b}.${c}.${d}`
  }

  const prefix = v6
    .slice(0, 4)
    .map((g) => g.toString(16).padStart(4, '0'))
    .join(':')
  return `v6:${prefix}`
}

/** Strict format check for 32-byte base64url tokens before hashing or querying D1. */
export function isValidToken(v: unknown): v is string {
  return typeof v === 'string' && TOKEN_RE.test(v)
}

/** Generate a cryptographically random 32-byte base64url token (43 chars). */
export function generateToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function bytesToHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf)
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

/** Lowercase hex SHA-256 digest of a UTF-8 string. */
export async function sha256Hex(value: string): Promise<string> {
  return bytesToHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
}

/** Lowercase hex HMAC-SHA-256 of a UTF-8 value using the given UTF-8 key. */
export async function hmacSha256Hex(key: string, value: string): Promise<string> {
  const enc = new TextEncoder()
  const cryptoKey = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return bytesToHex(await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(value)))
}

/**
 * Canonical inbox identifier used only as HMAC input for daily per-inbox limiting (never stored or emailed):
 * - Drops a "+tag" suffix from the local part on every domain.
 * - For gmail.com and googlemail.com, also drops dots from the local part and unifies the domain to gmail.com.
 * - Falls back to the normalized address if stripping leaves an empty local part (e.g. "+x@gmail.com")
 *   so unrelated people never merge.
 */
export function canonicalInbox(email: string): string {
  const at = email.indexOf('@')
  if (at === -1) return email
  let local = email.slice(0, at)
  let domain = email.slice(at + 1)
  const plus = local.indexOf('+')
  if (plus !== -1) local = local.slice(0, plus)
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    domain = 'gmail.com'
    local = local.replace(/\./g, '')
  }
  if (!local) return email
  return `${local}@${domain}`
}

function logResendFailure(op: 'confirm_email' | 'contact_add' | 'list_emails', status: number) {
  console.warn(JSON.stringify({ event: 'resend_error', op, status, count: 1 }))
}

function logUnparseableBounceDates(count: number) {
  console.warn(JSON.stringify({ event: 'resend_unparseable_date', op: 'list_emails', count }))
}

function logDbFailure(op: 'subscribe' | 'clear_cooldown' | 'bounce_check') {
  console.warn(JSON.stringify({ event: 'subscribe_db_error', op, count: 1 }))
}

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10)
}

/**
 * Verifies a Cloudflare Turnstile token via siteverify:
 * - Rejects empty or >2048-char tokens without making a network call.
 * - Sends secret, response, idempotency_key (UUID), and remoteip (when present) with a 5 s timeout.
 * - Retries once on network error/timeout or 5xx, reusing the exact same idempotency_key.
 * - Requires success === true, action === 'subscribe', and hostname === expected hostname.
 */
export async function verifyTurnstile(secret: string, token: string, ip: string | null, hostname: string): Promise<boolean> {
  const trimmedSecret = secret.trim()
  if (!trimmedSecret || !token || token.length > MAX_TURNSTILE_TOKEN_LENGTH || !token.trim()) return false

  const idempotencyKey = crypto.randomUUID()
  const trimmedIp = ip?.trim()
  const params = new URLSearchParams({
    secret: trimmedSecret,
    response: token,
    idempotency_key: idempotencyKey,
    ...(trimmedIp ? { remoteip: trimmedIp } : {}),
  })

  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Response
    try {
      res = await fetch(SITEVERIFY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS),
        body: params,
      })
    } catch {
      if (attempt === 0) continue
      return false
    }

    if (res.status >= 500 && res.status <= 599) {
      await res.body?.cancel().catch(() => {})
      if (attempt === 0) continue
      return false
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return false
    }

    try {
      const r = (await res.json()) as { success?: boolean; action?: string; hostname?: string }
      return r.success === true && r.action === SUBSCRIBE_ACTION && r.hostname === hostname
    } catch {
      return false
    }
  }
  return false
}

/**
 * Returns today's random HMAC salt, creating it and purging earlier days in one atomic batch
 * on the first signup of a new UTC day. Fails closed if a newer day is already stored so a
 * request straddling midnight cannot recreate an old day.
 */
async function getDailySalt(db: D1Database, day: string): Promise<string> {
  const existing = await db
    .prepare('SELECT day, salt FROM signup_salts WHERE day >= ?1 ORDER BY day DESC LIMIT 1')
    .bind(day)
    .first<{ day: string; salt: string }>()
  if (existing) {
    if (existing.day > day) throw new Error('d1_salt_stale_day')
    return existing.salt
  }

  const candidate = generateToken()
  const results = await db.batch([
    db
      .prepare(
        'INSERT INTO signup_salts (day, salt) SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM signup_salts WHERE day >= ?1)',
      )
      .bind(day, candidate),
    db.prepare('DELETE FROM signup_limits WHERE day < (SELECT MAX(day) FROM signup_salts)'),
    db.prepare('DELETE FROM signup_salts WHERE day < (SELECT MAX(day) FROM signup_salts)'),
  ])
  if (results.length !== 3 || results.some((r) => !r.success)) throw new Error('d1_salt_batch_failed')

  if ((results[0].meta?.changes ?? 0) > 0) return candidate

  const winner = await db.prepare('SELECT salt FROM signup_salts WHERE day = ?1').bind(day).first<{ salt: string }>()
  if (!winner?.salt) throw new Error('d1_salt_missing')
  return winner.salt
}

/**
 * Single atomic statement: inserts only while that day's salt still exists (so a request straddling
 * midnight cannot recreate purged counters), increments `count` while under `limit`, and writes
 * nothing once `limit` is reached.
 */
async function consumeDailyLimit(db: D1Database, day: string, key: string, limit: number): Promise<boolean> {
  const res = await db
    .prepare(
      'INSERT INTO signup_limits (day, key, count) SELECT ?1, ?2, 1 WHERE EXISTS (SELECT 1 FROM signup_salts WHERE day = ?1) ON CONFLICT(day, key) DO UPDATE SET count = count + 1 WHERE count < ?3',
    )
    .bind(day, key, limit)
    .run()
  if (!res.success) throw new Error('d1_limit_failed')
  return (res.meta?.changes ?? 0) > 0
}

async function isNetworkFull(db: D1Database, day: string, netKey: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT count FROM signup_limits WHERE day = ?1 AND key = ?2')
    .bind(day, netKey)
    .first<{ count: number }>()
  return (row?.count ?? 0) >= MAX_NETWORK_SIGNUPS_PER_DAY
}

type LaneState = {
  closedAll: boolean
  closedUnverified: boolean
  siteCount: number
  siteUnverifiedCount: number
}

/** Reads today's closed-lane flags and site counters in one query before any counter is consumed. */
async function readLaneState(db: D1Database, day: string): Promise<LaneState> {
  const row = await db
    .prepare(
      'SELECT MAX(CASE WHEN key = ?2 THEN count ELSE 0 END) AS closed_all, MAX(CASE WHEN key = ?3 THEN count ELSE 0 END) AS closed_unv, MAX(CASE WHEN key = ?4 THEN count ELSE 0 END) AS site_count, MAX(CASE WHEN key = ?5 THEN count ELSE 0 END) AS site_unv_count FROM signup_limits WHERE day = ?1 AND key IN (?2, ?3, ?4, ?5)',
    )
    .bind(day, CLOSED_ALL_KEY, CLOSED_UNVERIFIED_KEY, SITE_LIMIT_KEY, SITE_UNVERIFIED_LIMIT_KEY)
    .first<{
      closed_all: number | null
      closed_unv: number | null
      site_count: number | null
      site_unv_count: number | null
    }>()
  return {
    closedAll: (row?.closed_all ?? 0) > 0,
    closedUnverified: (row?.closed_unv ?? 0) > 0,
    siteCount: row?.site_count ?? 0,
    siteUnverifiedCount: row?.site_unv_count ?? 0,
  }
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw !== 'string' || !raw) return Number.NaN
  return Date.parse(raw)
}

async function markLaneClosed(db: D1Database, day: string, key: string): Promise<void> {
  const res = await db
    .prepare('INSERT INTO signup_limits (day, key, count) VALUES (?1, ?2, 1) ON CONFLICT(day, key) DO UPDATE SET count = 1')
    .bind(day, key)
    .run()
  if (!res.success) throw new Error('d1_close_lane_failed')
}

/**
 * Throttled bounce/complaint check (runs in waitUntil after a successful confirmation send).
 * Claims a 5-minute slot with one atomic D1 write in signup_limits, reads recent emails from Resend
 * (`GET /emails?limit=100`), and counts confirmation emails that bounced or complained since
 * 00:00 UTC of the current day, split by lane subject line:
 * - Unverified (`CONFIRM_EMAIL_SUBJECT_UNVERIFIED`): 5 closes the unverified lane only (never verified).
 * - Verified (`CONFIRM_EMAIL_SUBJECT`): 10 closes both lanes.
 * Logs one count-only warning if any listed confirmation email has an unparseable date.
 * On Resend failure, logs only the status and leaves lanes unchanged.
 */
async function checkBounces(db: D1Database, apiKey: string, day: string, now: Date): Promise<void> {
  try {
    const nowMs = now.getTime()
    const claim = await db
      .prepare(
        'INSERT INTO signup_limits (day, key, count) VALUES (?1, ?2, ?3) ON CONFLICT(day, key) DO UPDATE SET count = ?3 WHERE count <= ?4',
      )
      .bind(day, BOUNCE_CHECK_KEY, nowMs, nowMs - BOUNCE_CHECK_INTERVAL_MS)
      .run()
    if (!claim.success || (claim.meta?.changes ?? 0) === 0) return

    const dayStartMs = Date.parse(`${day}T00:00:00.000Z`)
    let verifiedBadCount = 0
    let unverifiedBadCount = 0
    let unparseableDateCount = 0
    let cursor: string | null = null

    for (let page = 0; page < MAX_BOUNCE_LIST_PAGES; page++) {
      const url = cursor
        ? `${RESEND_API}/emails?limit=100&after=${encodeURIComponent(cursor)}`
        : `${RESEND_API}/emails?limit=100`

      let res: Response
      try {
        res = await fetch(url, {
          method: 'GET',
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(10_000),
        })
      } catch {
        logResendFailure('list_emails', 0)
        return
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        logResendFailure('list_emails', res.status)
        return
      }

      let parsed: { has_more?: unknown; data?: unknown }
      try {
        parsed = (await res.json()) as { has_more?: unknown; data?: unknown }
      } catch {
        logResendFailure('list_emails', 0)
        return
      }
      if (!Array.isArray(parsed.data)) {
        logResendFailure('list_emails', 0)
        return
      }

      let reachedOlder = false
      let lastId: string | null = null
      for (const item of parsed.data) {
        if (!item || typeof item !== 'object') continue
        const rec = item as { id?: unknown; subject?: unknown; last_event?: unknown; created_at?: unknown }
        if (typeof rec.id === 'string' && rec.id.length > 0) lastId = rec.id
        const isVerified = rec.subject === CONFIRM_EMAIL_SUBJECT
        const isUnverified = rec.subject === CONFIRM_EMAIL_SUBJECT_UNVERIFIED
        const ts = parseTimestampMs(rec.created_at)
        if (!Number.isFinite(ts)) {
          if (isVerified || isUnverified) unparseableDateCount++
          continue
        }
        if (ts < dayStartMs) {
          reachedOlder = true
          continue
        }
        if (rec.last_event === 'bounced' || rec.last_event === 'complained') {
          if (isVerified) verifiedBadCount++
          else if (isUnverified) unverifiedBadCount++
        }
      }

      if (verifiedBadCount >= BOUNCE_CLOSE_ALL_THRESHOLD) break
      if (parsed.has_more !== true || reachedOlder || parsed.data.length === 0 || !lastId) break
      cursor = lastId
    }

    if (unparseableDateCount > 0) {
      logUnparseableBounceDates(unparseableDateCount)
    }

    if (verifiedBadCount >= BOUNCE_CLOSE_ALL_THRESHOLD) {
      await markLaneClosed(db, day, CLOSED_UNVERIFIED_KEY)
      await markLaneClosed(db, day, CLOSED_ALL_KEY)
    } else if (unverifiedBadCount >= BOUNCE_CLOSE_UNVERIFIED_THRESHOLD) {
      await markLaneClosed(db, day, CLOSED_UNVERIFIED_KEY)
    }
  } catch {
    logDbFailure('bounce_check')
  }
}

type SendResult = 'sent' | 'refused' | 'unknown'

async function sendConfirmEmail(apiKey: string, email: string, token: string, verified: boolean): Promise<SendResult> {
  const confirmUrl = `${SITE_ORIGIN}/api/confirm?t=${token}`
  const html = [
    '<!DOCTYPE html><html lang="en"><body style="margin:0;padding:24px;background:#08090c;color:#f4f5f7;font:15px/1.6 system-ui,-apple-system,sans-serif;">',
    '<div style="max-width:520px;margin:0 auto;border:1px solid #1e2128;border-radius:10px;padding:28px;background:#0d0f14;">',
    '<p style="margin:0 0 8px;font-size:12px;letter-spacing:0.12em;text-transform:uppercase;color:#9ca3af;">Git of Anton</p>',
    '<h1 style="margin:0 0 14px;font-size:24px;line-height:1.2;color:#f4f5f7;">Confirm your weekly email</h1>',
    '<p style="margin:0 0 20px;color:#d1d5db;">Click the button below to confirm your subscription to the Git of Anton weekly roundup of open-source projects taking off on GitHub.</p>',
    `<p style="margin:0 0 20px;"><a href="${escapeHtml(confirmUrl)}" style="display:inline-block;padding:12px 22px;border-radius:8px;background:#f4f5f7;color:#08090c;font-weight:600;font-size:14px;text-decoration:none;">Confirm subscription</a></p>`,
    `<p style="margin:0 0 16px;font-size:13px;color:#9ca3af;">Button not working? Click to <a href="${escapeHtml(confirmUrl)}" style="color:#e5e7eb;text-decoration:underline;">confirm your subscription</a>.</p>`,
    '<p style="margin:0;font-size:12px;color:#9ca3af;">This link expires in 48 hours. If you did not request this, you can safely ignore this email and nothing will be sent.</p>',
    '</div></body></html>',
  ].join('')
  const text = [
    'Confirm your Git of Anton weekly email subscription:',
    '',
    confirmUrl,
    '',
    'This link expires in 48 hours.',
    'If you did not request this, you can safely ignore this email and nothing will be sent.',
  ].join('\n')

  try {
    const res = await fetch(`${RESEND_API}/emails`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        from: FROM_ADDRESS,
        to: [email],
        reply_to: [REPLY_TO_ADDRESS],
        subject: verified ? CONFIRM_EMAIL_SUBJECT : CONFIRM_EMAIL_SUBJECT_UNVERIFIED,
        html,
        text,
      }),
    })
    if (!res.ok) {
      logResendFailure('confirm_email', res.status)
      return 'refused'
    }
    return 'sent'
  } catch {
    logResendFailure('confirm_email', 0)
    return 'unknown'
  }
}

async function addResendContact(apiKey: string, segmentId: string, email: string): Promise<boolean> {
  const headers = {
    authorization: `Bearer ${apiKey}`,
    'content-type': 'application/json',
  }
  try {
    const res = await fetch(`${RESEND_API}/contacts`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        email,
        unsubscribed: false,
        segments: [{ id: segmentId }],
      }),
    })
    if (res.ok) return true
    if (res.status === 409 || res.status === 422) {
      const encodedEmail = encodeURIComponent(email)
      const patchRes = await fetch(`${RESEND_API}/contacts/${encodedEmail}`, {
        method: 'PATCH',
        headers,
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ unsubscribed: false }),
      })
      if (!patchRes.ok) {
        logResendFailure('contact_add', patchRes.status)
        return false
      }
      const segRes = await fetch(`${RESEND_API}/contacts/${encodedEmail}/segments/${encodeURIComponent(segmentId)}`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(10_000),
      })
      if (!segRes.ok) {
        logResendFailure('contact_add', segRes.status)
        return false
      }
      return true
    }
    logResendFailure('contact_add', res.status)
    return false
  } catch {
    logResendFailure('contact_add', 0)
    return false
  }
}

type Reply = { status: number; body: { ok?: true; error?: string } }
type WaitUntilCtx = Pick<ExecutionContext, 'waitUntil'>

/** `text` is the request body, already size-capped and same-site-checked by the caller. */
export async function subscribe(
  env: SubscribeEnv,
  text: string,
  ip: string | null,
  hostname: string,
  now = new Date(),
  ctx?: WaitUntilCtx,
): Promise<Reply> {
  const apiKey = env.RESEND_API_KEY?.trim()
  if (!env.DB || !apiKey) return { status: 503, body: { error: 'unavailable' } }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { status: 400, body: { error: 'bad_request' } }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 400, body: { error: 'bad_request' } }
  }
  const b = parsed as Record<string, unknown>

  // Honeypot: if filled, return the normal success reply without storing or sending anything.
  const hp = b[HONEYPOT_FIELD]
  if (typeof hp === 'string' ? hp.length > 0 : hp != null && hp !== false) {
    return { status: 200, body: { ok: true } }
  }

  const email = normalizeEmail(b.email)
  if (!email) return { status: 400, body: { error: 'invalid_email' } }
  const source = normalizePagePath(b.source) ?? ''

  const db = env.DB
  try {
    const day = utcDay(now)
    const salt = await getDailySalt(db, day)

    // Check closed lanes and full site caps BEFORE any counter is consumed.
    const laneState = await readLaneState(db, day)
    if (laneState.closedAll || laneState.siteCount >= MAX_SITE_SIGNUPS_PER_DAY) {
      return { status: 429, body: { error: 'too_many' } }
    }

    // Turnstile as a helper: valid token -> verified lane; missing/invalid/expired/oversized/error/no secret -> unverified lane.
    const token = typeof b.token === 'string' ? b.token : ''
    const verified = await verifyTurnstile(env.TURNSTILE_SECRET ?? '', token, ip, hostname)

    const netHmac = await hmacSha256Hex(salt, normalizeNetwork(ip))
    const netKey = `net:${netHmac}`

    if (!verified && (laneState.closedUnverified || laneState.siteUnverifiedCount >= MAX_UNVERIFIED_SITE_SIGNUPS_PER_DAY)) {
      if (await isNetworkFull(db, day, netKey)) return { status: 429, body: { error: 'too_many' } }
      return { status: 403, body: { error: 'verify_needed' } }
    }

    // Atomic per-network checks BEFORE site checks so a refused network never burns a shared site budget.
    // For unverified requests, site:unv (20) runs BEFORE site (80) so unverified traffic can never take > 20 of the 80.
    if (!verified) {
      const netUnvKey = `netu:${netHmac}`
      if (!(await consumeDailyLimit(db, day, netUnvKey, MAX_UNVERIFIED_NETWORK_SIGNUPS_PER_DAY))) {
        if (await isNetworkFull(db, day, netKey)) return { status: 429, body: { error: 'too_many' } }
        return { status: 403, body: { error: 'verify_needed' } }
      }
      if (!(await consumeDailyLimit(db, day, netKey, MAX_NETWORK_SIGNUPS_PER_DAY))) {
        return { status: 429, body: { error: 'too_many' } }
      }
      if (!(await consumeDailyLimit(db, day, SITE_UNVERIFIED_LIMIT_KEY, MAX_UNVERIFIED_SITE_SIGNUPS_PER_DAY))) {
        return { status: 403, body: { error: 'verify_needed' } }
      }
      if (!(await consumeDailyLimit(db, day, SITE_LIMIT_KEY, MAX_SITE_SIGNUPS_PER_DAY))) {
        return { status: 429, body: { error: 'too_many' } }
      }
    } else {
      if (!(await consumeDailyLimit(db, day, netKey, MAX_NETWORK_SIGNUPS_PER_DAY))) {
        return { status: 429, body: { error: 'too_many' } }
      }
      if (!(await consumeDailyLimit(db, day, SITE_LIMIT_KEY, MAX_SITE_SIGNUPS_PER_DAY))) {
        return { status: 429, body: { error: 'too_many' } }
      }
    }

    // Per-canonical-inbox daily limit (3/day for both lanes) before any subscriber lookup; over the limit returns normal 200 ok.
    const inboxKey = `inbox:${await hmacSha256Hex(salt, canonicalInbox(email))}`
    if (!(await consumeDailyLimit(db, day, inboxKey, MAX_INBOX_SIGNUPS_PER_DAY))) {
      return { status: 200, body: { ok: true } }
    }

    const ins = await db
      .prepare('INSERT INTO subscribers (email, created_at, status, source) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(email) DO NOTHING')
      .bind(email, now.toISOString(), 'pending', source)
      .run()
    if (!ins.success) throw new Error('d1_subscriber_insert_failed')

    // Generate token & hash unconditionally so all valid requests follow the same code path.
    const rawToken = generateToken()
    const tokenHash = await sha256Hex(rawToken)
    const expiresAt = new Date(now.getTime() + CONFIRM_TTL_MS).toISOString()
    // Allow sending for unsent/unsubscribed rows (token_expires IS NULL) or pending rows last sent >= 10 min ago,
    // capped at MAX_CONFIRM_SENDS confirmation emails per row (resets if a never-confirmed row is purged after 30 days).
    const resendCutoff = new Date(now.getTime() + CONFIRM_TTL_MS - RESEND_COOLDOWN_MS).toISOString()

    const updated = await db
      .prepare(
        "UPDATE subscribers SET status = 'pending', confirm_token = ?1, token_expires = ?2, confirm_sends = confirm_sends + 1, resend_synced = 0 WHERE email = ?3 AND status IN ('pending', 'unsubscribed') AND confirm_sends < ?4 AND (token_expires IS NULL OR token_expires <= ?5)",
      )
      .bind(tokenHash, expiresAt, email, MAX_CONFIRM_SENDS, resendCutoff)
      .run()
    if (!updated.success) throw new Error('d1_subscriber_update_failed')

    if ((updated.meta?.changes ?? 0) > 0) {
      const sendTask = async () => {
        const result = await sendConfirmEmail(apiKey, email, rawToken, verified)
        if (result === 'sent') {
          await checkBounces(db, apiKey, day, now)
        } else if (result === 'refused') {
          // Clear per-address cooldown and refund send count so the visitor can retry immediately; daily counters stay used.
          try {
            await db
              .prepare(
                "UPDATE subscribers SET confirm_token = NULL, token_expires = NULL, confirm_sends = CASE WHEN confirm_sends > 0 THEN confirm_sends - 1 ELSE 0 END WHERE email = ?1 AND status = 'pending' AND confirm_token = ?2",
              )
              .bind(email, tokenHash)
              .run()
          } catch {
            logDbFailure('clear_cooldown')
          }
        } else if (result === 'unknown') {
          // Delivery is unknown (timeout or network error): keep confirm_token and confirm_sends so a
          // delivered link still confirms and the send cap holds, while moving token_expires back to
          // resendCutoff to allow an immediate retry.
          try {
            await db
              .prepare(
                "UPDATE subscribers SET token_expires = ?1 WHERE email = ?2 AND status = 'pending' AND confirm_token = ?3",
              )
              .bind(resendCutoff, email, tokenHash)
              .run()
          } catch {
            logDbFailure('clear_cooldown')
          }
        }
      }
      if (ctx) ctx.waitUntil(sendTask())
      else await sendTask()
    }

    return { status: 200, body: { ok: true } }
  } catch {
    // Fail closed on any D1 read/write error so limits can never be bypassed.
    logDbFailure('subscribe')
    return { status: 503, body: { error: 'unavailable' } }
  }
}

const PAGE_STYLE =
  '*{box-sizing:border-box}body{margin:0;background:#08090c;color:#f4f5f7;font:15px/1.6 system-ui,-apple-system,sans-serif}a{color:inherit;text-decoration:none}a:hover{text-decoration:underline}.nav{border-bottom:1px solid #1e2128;padding:14px 20px;display:flex;align-items:center;justify-content:space-between;max-width:720px;margin:0 auto}.brand{font-weight:600;letter-spacing:-.01em}.wrap{max-width:720px;margin:0 auto;padding:64px 20px}.card{border:1px solid #1e2128;border-radius:10px;padding:28px;background:#0d0f14}h1{font-size:28px;line-height:1.2;margin:0 0 12px;font-weight:600}p{color:#9ca3af;margin:0 0 20px}.btn{display:inline-flex;align-items:center;padding:8px 14px;border:0;border-radius:6px;background:#f4f5f7;color:#08090c;font-weight:500;font-size:14px;font-family:inherit;cursor:pointer}'

function htmlPage(status: number, heading: string, detail: string, formHtml?: string): Response {
  const action = formHtml ?? '<a href="/" class="btn">Back to Git of Anton</a>'
  const html = `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(heading)} · Git of Anton</title>
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>${PAGE_STYLE}</style>
</head>
<body>
<nav class="nav" aria-label="Primary"><a href="/" class="brand">Git of Anton</a></nav>
<main class="wrap">
  <section class="card">
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(detail)}</p>
    ${action}
  </section>
</main>
</body>
</html>`
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    },
  })
}

type ConfirmRow = {
  email: string
  status: string
  token_expires: string | null
}

function alreadySubscribedPage(): Response {
  return htmlPage(200, "You're already subscribed", 'Your email is already confirmed for the Git of Anton weekly roundup.')
}

/** GET /api/confirm?t=<token>: renders a button that POSTs the token so link scanners never confirm. */
export async function confirmPage(env: SubscribeEnv, token: string | null, now = new Date()): Promise<Response> {
  if (!env.DB) return htmlPage(503, 'Temporarily unavailable', 'Please try again in a few minutes.')
  if (!isValidToken(token)) {
    return htmlPage(400, 'Link expired or invalid', 'This confirmation link is invalid or has expired. You can sign up again on the home page.')
  }

  const tokenHash = await sha256Hex(token)
  const row = await env.DB.prepare('SELECT email, status, token_expires FROM subscribers WHERE confirm_token = ?1')
    .bind(tokenHash)
    .first<ConfirmRow>()

  if (!row) {
    return htmlPage(400, 'Link expired or invalid', 'This confirmation link has expired or is invalid.')
  }
  if (row.status === 'confirmed') {
    return alreadySubscribedPage()
  }
  if (row.status !== 'pending' || !row.token_expires || row.token_expires <= now.toISOString()) {
    return htmlPage(400, 'Link expired or invalid', 'This confirmation link has expired. Sign up again on the home page to get a fresh link.')
  }

  const formHtml = `<form method="post" action="/api/confirm"><input type="hidden" name="t" value="${escapeHtml(token)}"><button type="submit" class="btn">Confirm subscription</button></form>`
  return htmlPage(200, 'Confirm your subscription', 'Click the button below to confirm your weekly Git of Anton email.', formHtml)
}

/** POST /api/confirm: validates token hash + expiry, marks confirmed (keeping confirm_token for idempotency), tries once to sync Resend. */
export async function confirmSubscription(env: SubscribeEnv, token: string | null, now = new Date()): Promise<Response> {
  if (!env.DB) return htmlPage(503, 'Temporarily unavailable', 'Please try again in a few minutes.')
  if (!isValidToken(token)) {
    return htmlPage(400, 'Link expired or invalid', 'This confirmation link is invalid or has expired. You can sign up again on the home page.')
  }

  const tokenHash = await sha256Hex(token)
  const row = await env.DB.prepare('SELECT email, status, token_expires FROM subscribers WHERE confirm_token = ?1')
    .bind(tokenHash)
    .first<ConfirmRow>()

  if (!row) {
    return htmlPage(400, 'Link expired or invalid', 'This confirmation link has expired or is invalid.')
  }
  if (row.status === 'confirmed') {
    return alreadySubscribedPage()
  }
  const nowIso = now.toISOString()
  if (row.status !== 'pending' || !row.token_expires || row.token_expires <= nowIso) {
    return htmlPage(400, 'Link expired or invalid', 'This confirmation link has expired. Sign up again on the home page to get a fresh link.')
  }

  // Keep confirm_token intact after confirmation so repeat visits/clicks show "You're already subscribed".
  // Reset confirm_sends to 0 so someone who later unsubscribes is never locked out of resubscribing.
  const updated = await env.DB.prepare(
    "UPDATE subscribers SET status = 'confirmed', confirmed_at = COALESCE(confirmed_at, ?1), token_expires = NULL, confirm_sends = 0, resend_synced = 0 WHERE email = ?2 AND status = 'pending' AND confirm_token = ?3 AND token_expires > ?1",
  )
    .bind(nowIso, row.email, tokenHash)
    .run()

  if ((updated.meta?.changes ?? 0) === 0) {
    const check = await env.DB.prepare('SELECT status FROM subscribers WHERE email = ?1').bind(row.email).first<{ status: string }>()
    if (check?.status === 'confirmed') {
      return alreadySubscribedPage()
    }
    return htmlPage(400, 'Link expired or invalid', 'This confirmation link has expired or is no longer valid.')
  }

  const apiKey = env.RESEND_API_KEY?.trim()
  const segmentId = env.RESEND_AUDIENCE_ID?.trim()
  if (apiKey && segmentId) {
    const synced = await addResendContact(apiKey, segmentId, row.email)
    if (synced) {
      await env.DB.prepare("UPDATE subscribers SET resend_synced = 1 WHERE email = ?1 AND status = 'confirmed'")
        .bind(row.email)
        .run()
    }
  }

  return htmlPage(200, "You're in", 'Your subscription is confirmed. You will receive the Git of Anton weekly email every Saturday.')
}
