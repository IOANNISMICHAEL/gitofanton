// Email subscription double opt-in (phase 3.4 + phase 6 step 6):
//   POST /api/subscribe — Turnstile-checked, same-site only, uniform 200 { ok: true } (no enumeration).
//                         Sends confirmation email via ctx.waitUntil so response timing does not leak state.
//   GET  /api/confirm   — shows a confirmation page with a POST button (link scanners do not POST).
//   POST /api/confirm   — verifies 48h confirmation token hash, marks confirmed, tries once to sync to Resend.
//                         Unconfirmed resend_synced=0 rows are retried before each newsletter broadcast.
// Unsubscribe is handled canonically by Resend's broadcast unsubscribe link (synced back to D1 pre-send).
// Privacy: never log email addresses, tokens, secrets, or upstream error bodies (log counts/status only).
import { escapeHtml } from './pages.ts'
import { normalizePagePath } from './paths.ts'

export type SubscribeEnv = {
  DB?: D1Database
  TURNSTILE_SECRET?: string
  RESEND_API_KEY?: string
  RESEND_AUDIENCE_ID?: string
}

export const SUBSCRIBE_ACTION = 'subscribe'
export const MAX_SUBSCRIBE_BYTES = 4096
export const MAX_CONFIRM_BYTES = 1024
export const CONFIRM_TTL_MS = 48 * 60 * 60 * 1000
export const RESEND_COOLDOWN_MS = 10 * 60 * 1000
export const MAX_CONFIRM_SENDS = 5

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const RESEND_API = 'https://api.resend.com'
const SITE_ORIGIN = 'https://gitofanton.com'
export const FROM_ADDRESS = 'Git of Anton <hello@gitofanton.com>'
export const REPLY_TO_ADDRESS = 'gitofanton@gmail.com'

const EMAIL_RE = /^[^\s@"<>,;:()\\[\]]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/
// 32 random bytes encoded as unpadded base64url is always exactly 43 URL-safe characters.
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

/** Lowercased, trimmed address, or null. */
export function normalizeEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const e = v.trim().toLowerCase()
  if (e.length < 6 || e.length > 254 || e.split('@')[0].length > 64) return null
  return EMAIL_RE.test(e) ? e : null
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

/** Lowercase hex SHA-256 digest of a UTF-8 string. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  const bytes = new Uint8Array(digest)
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

function logResendFailure(op: 'confirm_email' | 'contact_add', status: number) {
  console.warn(JSON.stringify({ event: 'resend_error', op, status, count: 1 }))
}

export async function verifyTurnstile(secret: string, token: string, ip: string | null, hostname: string): Promise<boolean> {
  try {
    const res = await fetch(SITEVERIFY, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ secret, response: token, ...(ip ? { remoteip: ip } : {}) }),
    })
    if (!res.ok) return false
    const r = (await res.json()) as { success?: boolean; action?: string; hostname?: string }
    return r.success === true && r.action === SUBSCRIBE_ACTION && r.hostname === hostname
  } catch {
    return false
  }
}

async function sendConfirmEmail(apiKey: string, email: string, token: string): Promise<boolean> {
  const confirmUrl = `${SITE_ORIGIN}/api/confirm?t=${token}`
  const html = [
    '<!DOCTYPE html><html lang="en"><body style="margin:0;padding:24px;background:#08090c;color:#f4f5f7;font:15px/1.6 system-ui,-apple-system,sans-serif;">',
    '<div style="max-width:520px;margin:0 auto;border:1px solid #1e2128;border-radius:10px;padding:28px;background:#0d0f14;">',
    '<p style="margin:0 0 8px;font-size:12px;letter-spacing:0.12em;text-transform:uppercase;color:#9ca3af;">Git of Anton</p>',
    '<h1 style="margin:0 0 14px;font-size:24px;line-height:1.2;color:#f4f5f7;">Confirm your weekly email</h1>',
    '<p style="margin:0 0 20px;color:#d1d5db;">Click the button below to confirm your subscription to the Git of Anton weekly roundup of open-source projects taking off on GitHub.</p>',
    `<p style="margin:0 0 20px;"><a href="${escapeHtml(confirmUrl)}" style="display:inline-block;padding:10px 18px;border-radius:6px;background:#f4f5f7;color:#08090c;font-weight:600;text-decoration:none;">Confirm subscription</a></p>`,
    `<p style="margin:0 0 16px;font-size:13px;color:#9ca3af;">Or open this link: <a href="${escapeHtml(confirmUrl)}" style="color:#d1d5db;word-break:break-all;">${escapeHtml(confirmUrl)}</a></p>`,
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
        subject: 'Confirm your Git of Anton subscription',
        html,
        text,
      }),
    })
    if (!res.ok) {
      logResendFailure('confirm_email', res.status)
      return false
    }
    return true
  } catch {
    logResendFailure('confirm_email', 0)
    return false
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

/** `body` is the request text, already size-capped and same-site-checked by the caller. */
export async function subscribe(
  env: SubscribeEnv,
  text: string,
  ip: string | null,
  hostname: string,
  now = new Date(),
  ctx?: WaitUntilCtx,
): Promise<Reply> {
  if (!env.DB || !env.TURNSTILE_SECRET) return { status: 503, body: { error: 'unavailable' } }
  let b: { email?: unknown; source?: unknown; token?: unknown }
  try {
    b = JSON.parse(text) as typeof b
  } catch {
    return { status: 400, body: { error: 'bad_request' } }
  }
  const email = normalizeEmail(b?.email)
  if (!email) return { status: 400, body: { error: 'invalid_email' } }
  const token = b?.token
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return { status: 403, body: { error: 'challenge_failed' } }
  if (!(await verifyTurnstile(env.TURNSTILE_SECRET, token, ip, hostname))) return { status: 403, body: { error: 'challenge_failed' } }
  const source = normalizePagePath(b?.source) ?? ''

  await env.DB.prepare('INSERT INTO subscribers (email, created_at, status, source) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(email) DO NOTHING')
    .bind(email, now.toISOString(), 'pending', source)
    .run()

  const apiKey = env.RESEND_API_KEY?.trim()
  if (!apiKey) return { status: 200, body: { ok: true } }

  // Generate token & hash unconditionally so all valid requests follow the same code path.
  const rawToken = generateToken()
  const tokenHash = await sha256Hex(rawToken)
  const expiresAt = new Date(now.getTime() + CONFIRM_TTL_MS).toISOString()
  // Allow sending for unsent/unsubscribed rows (token_expires IS NULL) or pending rows last sent >= 10 min ago,
  // capped at MAX_CONFIRM_SENDS confirmation emails per address lifetime.
  const resendCutoff = new Date(now.getTime() + CONFIRM_TTL_MS - RESEND_COOLDOWN_MS).toISOString()

  const updated = await env.DB.prepare(
    "UPDATE subscribers SET status = 'pending', confirm_token = ?1, token_expires = ?2, confirm_sends = confirm_sends + 1, resend_synced = 0 WHERE email = ?3 AND status IN ('pending', 'unsubscribed') AND confirm_sends < ?4 AND (token_expires IS NULL OR token_expires <= ?5)",
  )
    .bind(tokenHash, expiresAt, email, MAX_CONFIRM_SENDS, resendCutoff)
    .run()

  if ((updated.meta?.changes ?? 0) > 0) {
    const sendPromise = sendConfirmEmail(apiKey, email, rawToken)
    if (ctx) ctx.waitUntil(sendPromise)
    else await sendPromise
  }

  return { status: 200, body: { ok: true } }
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
  const updated = await env.DB.prepare(
    "UPDATE subscribers SET status = 'confirmed', confirmed_at = COALESCE(confirmed_at, ?1), token_expires = NULL, resend_synced = 0 WHERE email = ?2 AND status = 'pending' AND confirm_token = ?3 AND token_expires > ?1",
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
