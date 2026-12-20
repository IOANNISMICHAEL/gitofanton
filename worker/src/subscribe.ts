// POST /api/subscribe (phase 3, 3.4): { email, source, token } -> D1 "subscribers".
// Turnstile-checked, same-site only, and the same reply for new and repeat signups (no way to learn
// whether an address is already on the list). Stores the email, time, status and page path only.
import { normalizePagePath } from './paths.ts'

export type SubscribeEnv = { DB?: D1Database; TURNSTILE_SECRET?: string }

export const SUBSCRIBE_ACTION = 'subscribe'
export const MAX_SUBSCRIBE_BYTES = 4096
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const EMAIL_RE = /^[^\s@"<>,;:()\\[\]]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/

/** Lowercased, trimmed address, or null. */
export function normalizeEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const e = v.trim().toLowerCase()
  if (e.length < 6 || e.length > 254 || e.split('@')[0].length > 64) return null
  return EMAIL_RE.test(e) ? e : null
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

type Reply = { status: number; body: { ok?: true; error?: string } }

/** `body` is the request text, already size-capped and same-site-checked by the caller. */
export async function subscribe(env: SubscribeEnv, text: string, ip: string | null, hostname: string, now = new Date()): Promise<Reply> {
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
  return { status: 200, body: { ok: true } }
}
