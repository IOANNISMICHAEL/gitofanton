// Phase 3.4 + Phase 6 step 6 + Phase 7 (Revision 2):
// Two-lane signup (verified + unverified via Turnstile as a helper), atomic D1 limits on real node:sqlite,
// honeypot, IPv6 /64 grouping, canonical inbox daily cap, bounce stop via Resend list emails in waitUntil,
// double opt-in confirmation (GET button + POST confirm), ctx.waitUntil timing protection,
// 3-send per-row cap, and immediate retry on failed/timed-out send.
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.ts'
import {
  BOUNCE_CHECK_INTERVAL_MS,
  BOUNCE_CLOSE_ALL_THRESHOLD,
  BOUNCE_CLOSE_UNVERIFIED_THRESHOLD,
  CONFIRM_EMAIL_SUBJECT,
  CONFIRM_EMAIL_SUBJECT_UNVERIFIED,
  CONFIRM_TTL_MS,
  FROM_ADDRESS,
  HONEYPOT_FIELD,
  MAX_CONFIRM_SENDS,
  MAX_INBOX_SIGNUPS_PER_DAY,
  MAX_NETWORK_SIGNUPS_PER_DAY,
  MAX_SITE_SIGNUPS_PER_DAY,
  MAX_TURNSTILE_TOKEN_LENGTH,
  MAX_UNVERIFIED_NETWORK_SIGNUPS_PER_DAY,
  MAX_UNVERIFIED_SITE_SIGNUPS_PER_DAY,
  REPLY_TO_ADDRESS,
  RESEND_COOLDOWN_MS,
  SUBSCRIBE_ACTION,
  canonicalInbox,
  confirmPage,
  confirmSubscription,
  generateToken,
  isValidToken,
  normalizeEmail,
  normalizeNetwork,
  sha256Hex,
  subscribe,
  verifyTurnstile,
} from '../src/subscribe.ts'

const MIGRATIONS = new URL('../../migrations/', import.meta.url)
const HOST = 'gitofanton.com'
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const RESEND_SEND_URL = 'https://api.resend.com/emails'
const RESEND_LIST_PREFIX = 'https://api.resend.com/emails?'

type SubRow = {
  email: string
  created_at: string
  status: string
  source: string
  confirm_token: string | null
  token_expires: string | null
  confirmed_at: string | null
  confirm_sends: number
  resend_synced: number
}

type LimitRow = { day: string; key: string; count: number }
type SaltRow = { day: string; salt: string }

/** Real in-memory SQLite with every migration applied, wrapped in the D1Database subset used by the Worker. */
function sqliteDb(opts?: { failOn?: (sql: string) => Error | { success: false } | null }) {
  const sqlite = new DatabaseSync(':memory:')
  for (const f of readdirSync(MIGRATIONS).sort()) {
    sqlite.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'))
  }
  let queryCount = 0
  const queries: string[] = []

  type BoundStmt = {
    sql: string
    args: unknown[]
    run: () => Promise<{ success: boolean; results: never[]; meta: { changes: number } }>
    first: <T>() => Promise<T | null>
  }

  const runOne = (sql: string, args: unknown[]) => {
    queryCount++
    queries.push(sql)
    const failure = opts?.failOn?.(sql)
    if (failure instanceof Error) throw failure
    if (failure) return { success: false, results: [] as never[], meta: { changes: 0 } }
    const res = sqlite.prepare(sql).run(...(args as SQLInputValue[]))
    return { success: true, results: [] as never[], meta: { changes: Number(res.changes) } }
  }

  const bindStmt = (sql: string, args: unknown[]): BoundStmt => ({
    sql,
    args,
    run: async () => runOne(sql, args),
    first: async <T>() => {
      queryCount++
      queries.push(sql)
      const failure = opts?.failOn?.(sql)
      if (failure instanceof Error) throw failure
      if (failure) throw new Error('d1_first_failed')
      const row = sqlite.prepare(sql).get(...(args as SQLInputValue[]))
      return (row === undefined ? null : { ...row }) as unknown as T | null
    },
  })

  const db = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => bindStmt(sql, args),
      ...bindStmt(sql, []),
    }),
    batch: async (stmts: BoundStmt[]) => {
      const results: Array<{ success: boolean; results: never[]; meta: { changes: number } }> = []
      sqlite.exec('BEGIN')
      try {
        for (const s of stmts) {
          const r = runOne(s.sql, s.args)
          if (!r.success) {
            sqlite.exec('ROLLBACK')
            throw new Error('d1_batch_statement_failed')
          }
          results.push(r)
        }
        sqlite.exec('COMMIT')
        return results
      } catch (err) {
        try {
          sqlite.exec('ROLLBACK')
        } catch {
          // already rolled back
        }
        throw err
      }
    },
  }

  const getSubscriber = (email: string): SubRow | null => {
    const row = sqlite.prepare('SELECT * FROM subscribers WHERE email = ?1').get(email)
    return row ? ({ ...row } as unknown as SubRow) : null
  }
  const allSubscribers = (): SubRow[] => sqlite.prepare('SELECT * FROM subscribers').all() as unknown as SubRow[]
  const allLimits = (): LimitRow[] => sqlite.prepare('SELECT day, key, count FROM signup_limits ORDER BY day, key').all() as unknown as LimitRow[]
  const allSalts = (): SaltRow[] => sqlite.prepare('SELECT day, salt FROM signup_salts').all() as unknown as SaltRow[]

  return {
    db: db as unknown as D1Database,
    sqlite,
    queries,
    getQueryCount: () => queryCount,
    getSubscriber,
    allSubscribers,
    allLimits,
    allSalts,
    close: () => sqlite.close(),
  }
}

type FetchCall = { url: string; method: string; headers: Record<string, string>; body: string | null }

function stubFetch(handler: (call: FetchCall) => Response | Promise<Response>) {
  const real = globalThis.fetch
  const calls: FetchCall[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers: Record<string, string> = {}
    if (init?.headers) {
      const h = new Headers(init.headers)
      h.forEach((v, k) => (headers[k.toLowerCase()] = v))
    }
    const body = init?.body != null ? String(init.body) : null
    const call: FetchCall = { url, method, headers, body }
    calls.push(call)
    return handler(call)
  }) as typeof fetch
  return {
    calls,
    sendCalls: () => calls.filter((c) => c.method === 'POST' && c.url === RESEND_SEND_URL),
    listCalls: () => calls.filter((c) => c.method === 'GET' && c.url.startsWith(RESEND_LIST_PREFIX)),
    verifyCalls: () => calls.filter((c) => c.method === 'POST' && c.url === SITEVERIFY_URL),
    restore: () => void (globalThis.fetch = real),
  }
}

/** Default stub that accepts valid Turnstile token 'valid_tok' (or tokens starting with 'valid_'), sends emails, and returns empty email list. */
function defaultFetch(overrides?: {
  onSend?: (call: FetchCall) => Response | Promise<Response>
  onList?: (call: FetchCall) => Response | Promise<Response>
  onVerify?: (call: FetchCall) => Response | Promise<Response>
}) {
  return stubFetch((call) => {
    if (call.method === 'POST' && call.url === SITEVERIFY_URL) {
      if (overrides?.onVerify) return overrides.onVerify(call)
      const params = new URLSearchParams(call.body ?? '')
      const tok = params.get('response') ?? ''
      if (tok.startsWith('valid_')) {
        return Response.json({ success: true, action: SUBSCRIBE_ACTION, hostname: HOST })
      }
      return Response.json({ success: false, 'error-codes': ['invalid-input-response'] })
    }
    if (call.method === 'POST' && call.url === RESEND_SEND_URL) {
      if (overrides?.onSend) return overrides.onSend(call)
      return Response.json({ id: 'msg_1' })
    }
    if (call.method === 'GET' && call.url.startsWith(RESEND_LIST_PREFIX)) {
      if (overrides?.onList) return overrides.onList(call)
      return Response.json({ object: 'list', has_more: false, data: [] })
    }
    throw new Error(`Unexpected fetch: ${call.method} ${call.url}`)
  })
}

function captureConsole() {
  const realWarn = console.warn
  const realError = console.error
  const realLog = console.log
  const warnings: string[] = []
  const all: string[] = []
  console.warn = (...args: unknown[]) => {
    const line = args.map((a) => String(a)).join(' ')
    warnings.push(line)
    all.push(line)
  }
  console.error = (...args: unknown[]) => {
    all.push(args.map((a) => String(a)).join(' '))
  }
  console.log = (...args: unknown[]) => {
    all.push(args.map((a) => String(a)).join(' '))
  }
  return {
    warnings,
    all,
    restore: () => {
      console.warn = realWarn
      console.error = realError
      console.log = realLog
    },
  }
}

const body = (o: Record<string, unknown> = {}) => JSON.stringify({ email: 'Ann@Example.com ', source: '/repo/a/b/', ...o })
const verifiedBody = (o: Record<string, unknown> = {}) => body({ token: 'valid_tok', ...o })

test('normalizeEmail, canonicalInbox, normalizeNetwork (IPv4, IPv6 /64, compressed, IPv4-mapped), constants, and token helpers', async () => {
  assert.equal(normalizeEmail(' Ann@Example.COM '), 'ann@example.com')
  for (const bad of ['', 'ann', 'ann@', '@x.com', 'a b@x.com', 'ann@x', 'ann@-x.com', `${'a'.repeat(65)}@x.com`, 42, null]) {
    assert.equal(normalizeEmail(bad), null, String(bad))
  }

  assert.equal(MAX_NETWORK_SIGNUPS_PER_DAY, 8)
  assert.equal(MAX_UNVERIFIED_NETWORK_SIGNUPS_PER_DAY, 3)
  assert.equal(MAX_SITE_SIGNUPS_PER_DAY, 80)
  assert.equal(MAX_UNVERIFIED_SITE_SIGNUPS_PER_DAY, 20)
  assert.equal(MAX_INBOX_SIGNUPS_PER_DAY, 3)
  assert.equal(MAX_TURNSTILE_TOKEN_LENGTH, 2048)
  assert.equal(BOUNCE_CLOSE_UNVERIFIED_THRESHOLD, 5)
  assert.equal(BOUNCE_CLOSE_ALL_THRESHOLD, 10)
  assert.equal(BOUNCE_CHECK_INTERVAL_MS, 5 * 60 * 1000)
  assert.equal(SUBSCRIBE_ACTION, 'subscribe')
  assert.equal(CONFIRM_EMAIL_SUBJECT, 'Confirm your Git of Anton subscription')
  assert.equal(CONFIRM_EMAIL_SUBJECT_UNVERIFIED, 'Confirm your subscription to Git of Anton')

  assert.equal(canonicalInbox('alice.smith+tag@googlemail.com'), 'alicesmith@gmail.com')
  assert.equal(canonicalInbox('a.l.i.c.e+1+2@gmail.com'), 'alice@gmail.com')
  assert.equal(canonicalInbox('ann.smith+tag@example.com'), 'ann.smith@example.com')
  assert.equal(canonicalInbox('+x@gmail.com'), '+x@gmail.com')
  assert.equal(canonicalInbox('+y@gmail.com'), '+y@gmail.com')
  assert.equal(canonicalInbox('...+z@gmail.com'), '...+z@gmail.com')
  assert.equal(canonicalInbox('+a@example.com'), '+a@example.com')

  // IPv4
  assert.equal(normalizeNetwork('198.51.100.1'), 'v4:198.51.100.1')
  assert.equal(normalizeNetwork(' 198.51.100.1 '), 'v4:198.51.100.1')

  // IPv6 /64 grouping across compressed and expanded forms
  assert.equal(normalizeNetwork('2001:db8:85a3::1'), 'v6:2001:0db8:85a3:0000')
  assert.equal(normalizeNetwork('2001:0DB8:85A3:0000:8a2e:0370:7334:0001'), 'v6:2001:0db8:85a3:0000')
  assert.equal(normalizeNetwork('2001:db8:85a3:0::ffff'), 'v6:2001:0db8:85a3:0000')
  assert.notEqual(normalizeNetwork('2001:db8:85a3:1::1'), normalizeNetwork('2001:db8:85a3::1'))
  assert.equal(normalizeNetwork('::1'), 'v6:0000:0000:0000:0000')
  assert.equal(normalizeNetwork('::'), 'v6:0000:0000:0000:0000')
  assert.equal(normalizeNetwork('2001:db8::198.51.100.1'), 'v6:2001:0db8:0000:0000')

  // IPv4-mapped IPv6 addresses map to the same network as bare IPv4
  assert.equal(normalizeNetwork('::ffff:198.51.100.1'), 'v4:198.51.100.1')
  assert.equal(normalizeNetwork('0:0:0:0:0:FFFF:198.51.100.1'), 'v4:198.51.100.1')
  assert.equal(normalizeNetwork('::ffff:c633:6401'), 'v4:198.51.100.1')
  assert.equal(normalizeNetwork('0000:0000:0000:0000:0000:ffff:c633:6401'), 'v4:198.51.100.1')

  // Missing or malformed inputs fall back to a shared bounded bucket
  for (const bad of [null, '', '   ', 'not-an-ip', '198.51.100.999', '01.2.3.4', '2001:db8::1::2', '2001:db8:::1', '::198.51.100.1:1']) {
    assert.equal(normalizeNetwork(bad), 'unknown', String(bad))
  }

  const tok = generateToken()
  assert.equal(tok.length, 43)
  assert.equal(isValidToken(tok), true)
  for (const bad of ['', null, undefined, 'short', 'a'.repeat(42), 'a'.repeat(44), `${'a'.repeat(42)}+`, `${'a'.repeat(42)}/`, `${'a'.repeat(42)}=`]) {
    assert.equal(isValidToken(bad), false, String(bad))
  }
  const hash = await sha256Hex(tok)
  assert.match(hash, /^[0-9a-f]{64}$/)
  assert.equal(hash, await sha256Hex(tok))
  assert.notEqual(hash, tok)
})

test('verifyTurnstile: sends remoteip + idempotency_key, enforces action/hostname/2048 cap, retries once on 5xx or network error with same idempotency_key', async () => {
  // 1. Valid token passes and sends secret, response, remoteip, and UUID idempotency_key.
  {
    const { verifyCalls, restore } = stubFetch((call) => {
      assert.equal(call.url, SITEVERIFY_URL)
      assert.equal(call.method, 'POST')
      assert.equal(call.headers['content-type'], 'application/x-www-form-urlencoded')
      return Response.json({ success: true, action: SUBSCRIBE_ACTION, hostname: HOST })
    })
    try {
      const ok = await verifyTurnstile('ts_secret', 'tok_ok', '198.51.100.1', HOST)
      assert.equal(ok, true)
      assert.equal(verifyCalls().length, 1)
      const params = new URLSearchParams(verifyCalls()[0].body ?? '')
      assert.equal(params.get('secret'), 'ts_secret')
      assert.equal(params.get('response'), 'tok_ok')
      assert.equal(params.get('remoteip'), '198.51.100.1')
      assert.match(params.get('idempotency_key') ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    } finally {
      restore()
    }
  }

  // 2. Rejects invalid, expired/reused, wrong action, wrong hostname, and >2048-char tokens (without calling fetch for >2048).
  {
    let responsePayload: Record<string, unknown> = { success: false, 'error-codes': ['invalid-input-response'] }
    const { verifyCalls, restore } = stubFetch(() => Response.json(responsePayload))
    try {
      // >2048 chars must NOT call siteverify
      assert.equal(await verifyTurnstile('ts_secret', 'a'.repeat(2049), '198.51.100.1', HOST), false)
      assert.equal(verifyCalls().length, 0)

      // Exactly 2048 chars is allowed to reach siteverify
      responsePayload = { success: true, action: SUBSCRIBE_ACTION, hostname: HOST }
      assert.equal(await verifyTurnstile('ts_secret', 'a'.repeat(2048), '198.51.100.1', HOST), true)
      assert.equal(verifyCalls().length, 1)

      // Invalid token
      responsePayload = { success: false, 'error-codes': ['invalid-input-response'] }
      assert.equal(await verifyTurnstile('ts_secret', 'bad_tok', '198.51.100.1', HOST), false)

      // Expired / reused token
      responsePayload = { success: false, 'error-codes': ['timeout-or-duplicate'] }
      assert.equal(await verifyTurnstile('ts_secret', 'reused_tok', '198.51.100.1', HOST), false)

      // Wrong action
      responsePayload = { success: true, action: 'login', hostname: HOST }
      assert.equal(await verifyTurnstile('ts_secret', 'tok_action', '198.51.100.1', HOST), false)

      // Wrong hostname
      responsePayload = { success: true, action: SUBSCRIBE_ACTION, hostname: 'evil.example' }
      assert.equal(await verifyTurnstile('ts_secret', 'tok_host', '198.51.100.1', HOST), false)
    } finally {
      restore()
    }
  }

  // 3. 5xx retries once with the EXACT same idempotency_key; succeeds if retry succeeds, fails if retry also 5xx.
  {
    let attempt = 0
    const { verifyCalls, restore } = stubFetch(() => {
      attempt++
      if (attempt === 1) return new Response('upstream down', { status: 502 })
      return Response.json({ success: true, action: SUBSCRIBE_ACTION, hostname: HOST })
    })
    try {
      assert.equal(await verifyTurnstile('ts_secret', 'tok_retry_ok', '198.51.100.1', HOST), true)
      assert.equal(verifyCalls().length, 2)
      const k1 = new URLSearchParams(verifyCalls()[0].body ?? '').get('idempotency_key')
      const k2 = new URLSearchParams(verifyCalls()[1].body ?? '').get('idempotency_key')
      assert.ok(k1)
      assert.equal(k1, k2, 'retry must reuse the exact same idempotency_key')
    } finally {
      restore()
    }
  }

  {
    const { verifyCalls, restore } = stubFetch(() => new Response('still down', { status: 503 }))
    try {
      assert.equal(await verifyTurnstile('ts_secret', 'tok_retry_fail', '198.51.100.1', HOST), false)
      assert.equal(verifyCalls().length, 2, 'must retry at most once on 5xx')
    } finally {
      restore()
    }
  }

  // 4. Network error / timeout retries once with the EXACT same idempotency_key.
  {
    let attempt = 0
    const { verifyCalls, restore } = stubFetch(() => {
      attempt++
      if (attempt === 1) throw new Error('network reset')
      return Response.json({ success: true, action: SUBSCRIBE_ACTION, hostname: HOST })
    })
    try {
      assert.equal(await verifyTurnstile('ts_secret', 'tok_net_ok', null, HOST), true)
      assert.equal(verifyCalls().length, 2)
      const p1 = new URLSearchParams(verifyCalls()[0].body ?? '')
      const p2 = new URLSearchParams(verifyCalls()[1].body ?? '')
      assert.equal(p1.get('remoteip'), null)
      assert.equal(p1.get('idempotency_key'), p2.get('idempotency_key'))
    } finally {
      restore()
    }
  }

  {
    const { verifyCalls, restore } = stubFetch(() => {
      throw new Error('timeout')
    })
    try {
      assert.equal(await verifyTurnstile('ts_secret', 'tok_net_fail', '198.51.100.1', HOST), false)
      assert.equal(verifyCalls().length, 2, 'must retry at most once on network error')
    } finally {
      restore()
    }
  }

  // 5. 4xx does NOT retry.
  {
    const { verifyCalls, restore } = stubFetch(() => new Response('bad req', { status: 400 }))
    try {
      assert.equal(await verifyTurnstile('ts_secret', 'tok_400', '198.51.100.1', HOST), false)
      assert.equal(verifyCalls().length, 1, 'must not retry on 4xx')
    } finally {
      restore()
    }
  }
})

test('unverified fallback: missing token, invalid/expired/reused/oversized token, wrong action/hostname, siteverify down, and missing TURNSTILE_SECRET all count as unverified (never an error by itself)', async () => {
  const cases: Array<{
    name: string
    secret?: string
    token?: unknown
    onVerify?: () => Response | Promise<Response>
    expectVerifyCalled: boolean
  }> = [
    { name: 'no token', secret: 'ts_sec', token: undefined, expectVerifyCalled: false },
    { name: 'blank token', secret: 'ts_sec', token: '   ', expectVerifyCalled: false },
    { name: 'oversized >2048 token', secret: 'ts_sec', token: 'x'.repeat(2049), expectVerifyCalled: false },
    { name: 'missing TURNSTILE_SECRET', secret: undefined, token: 'valid_tok', expectVerifyCalled: false },
    { name: 'blank TURNSTILE_SECRET', secret: '   ', token: 'valid_tok', expectVerifyCalled: false },
    {
      name: 'invalid token',
      secret: 'ts_sec',
      token: 'bad_tok',
      onVerify: () => Response.json({ success: false, 'error-codes': ['invalid-input-response'] }),
      expectVerifyCalled: true,
    },
    {
      name: 'expired/reused token',
      secret: 'ts_sec',
      token: 'used_tok',
      onVerify: () => Response.json({ success: false, 'error-codes': ['timeout-or-duplicate'] }),
      expectVerifyCalled: true,
    },
    {
      name: 'wrong action',
      secret: 'ts_sec',
      token: 'wrong_act',
      onVerify: () => Response.json({ success: true, action: 'other', hostname: HOST }),
      expectVerifyCalled: true,
    },
    {
      name: 'wrong hostname',
      secret: 'ts_sec',
      token: 'wrong_host',
      onVerify: () => Response.json({ success: true, action: SUBSCRIBE_ACTION, hostname: 'other.example' }),
      expectVerifyCalled: true,
    },
    {
      name: 'siteverify 500 down',
      secret: 'ts_sec',
      token: 'down_500',
      onVerify: () => new Response('err', { status: 500 }),
      expectVerifyCalled: true,
    },
    {
      name: 'siteverify throws network error',
      secret: 'ts_sec',
      token: 'down_net',
      onVerify: () => {
        throw new Error('ECONNRESET')
      },
      expectVerifyCalled: true,
    },
  ]

  for (const tc of cases) {
    const { db, allLimits, close } = sqliteDb()
    const { sendCalls, verifyCalls, restore } = defaultFetch({ onVerify: tc.onVerify })
    try {
      const env = { DB: db, RESEND_API_KEY: 're_key', ...(tc.secret !== undefined ? { TURNSTILE_SECRET: tc.secret } : {}) }
      const t0 = new Date('2026-12-21T10:00:00.000Z')

      // First 3 succeed in the unverified lane
      for (let i = 1; i <= 3; i++) {
        const payload = tc.token === undefined ? { email: `u${i}@example.com` } : { email: `u${i}@example.com`, token: tc.token }
        const r = await subscribe(env, body(payload), '198.51.100.1', HOST, t0)
        assert.deepEqual(r, { status: 200, body: { ok: true } }, `${tc.name} attempt ${i}`)
      }
      // 4th hits unverified per-network limit -> 403 verify_needed
      const payload4 = tc.token === undefined ? { email: 'u4@example.com' } : { email: 'u4@example.com', token: tc.token }
      const r4 = await subscribe(env, body(payload4), '198.51.100.1', HOST, t0)
      assert.deepEqual(r4, { status: 403, body: { error: 'verify_needed' } }, `${tc.name} attempt 4`)

      assert.equal(sendCalls().length, 3, tc.name)
      assert.equal(verifyCalls().length > 0, tc.expectVerifyCalled, tc.name)
      assert.equal(allLimits().find((r) => r.key === 'site:unv')?.count, 3, tc.name)
      assert.equal(allLimits().find((r) => r.key === 'site')?.count, 3, tc.name)
    } finally {
      restore()
      close()
    }
  }
})

test('filled honeypot returns normal 200 ok, stores nothing, and sends nothing', async () => {
  const { db, allSubscribers, allLimits, allSalts, getQueryCount, close } = sqliteDb()
  const { calls, restore } = stubFetch(() => {
    throw new Error('Honeypot must never call fetch')
  })
  try {
    const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }
    const res = await subscribe(
      env,
      verifiedBody({ [HONEYPOT_FIELD]: 'bot filled this' }),
      '198.51.100.1',
      HOST,
      new Date('2026-12-21T10:00:00.000Z'),
    )
    assert.deepEqual(res, { status: 200, body: { ok: true } })
    assert.equal(calls.length, 0)
    assert.equal(getQueryCount(), 0)
    assert.equal(allSubscribers().length, 0)
    assert.equal(allLimits().length, 0)
    assert.equal(allSalts().length, 0)
  } finally {
    restore()
    close()
  }
})

test('per-network two-lane limits: 3 unverified -> 403 verify_needed, then 5 verified reach 8 total -> 429 too_many; unverified never asks for check when total is full; refused requests never burn shared site budget', async () => {
  const { db, allLimits, allSubscribers, close } = sqliteDb()
  const { sendCalls, restore } = defaultFetch()
  try {
    const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }
    const t0 = new Date('2026-12-21T10:00:00.000Z')

    // 3 unverified from one IP succeed
    for (let i = 1; i <= 3; i++) {
      assert.deepEqual(
        await subscribe(env, body({ email: `u${i}@example.com` }), '198.51.100.10', HOST, t0),
        { status: 200, body: { ok: true } },
      )
    }
    // 4th unverified gets 403 verify_needed without consuming net, site:unv, or site
    assert.deepEqual(
      await subscribe(env, body({ email: 'u4@example.com' }), '198.51.100.10', HOST, t0),
      { status: 403, body: { error: 'verify_needed' } },
    )
    assert.equal(allLimits().find((r) => r.key === 'site:unv')?.count, 3)
    assert.equal(allLimits().find((r) => r.key === 'site')?.count, 3)
    assert.equal(allLimits().find((r) => r.key.startsWith('net:'))?.count, 3)

    // Same network can still complete 5 verified signups (3 + 5 = 8 total)
    for (let i = 4; i <= 8; i++) {
      assert.deepEqual(
        await subscribe(env, verifiedBody({ email: `v${i}@example.com` }), '198.51.100.10', HOST, t0),
        { status: 200, body: { ok: true } },
        `verified ${i}`,
      )
    }
    assert.equal(sendCalls().length, 8)
    assert.equal(allSubscribers().length, 8)

    // 9th verified from the same network gets 429 too_many without incrementing site
    assert.deepEqual(
      await subscribe(env, verifiedBody({ email: 'v9@example.com' }), '198.51.100.10', HOST, t0),
      { status: 429, body: { error: 'too_many' } },
    )
    // Minor 2: unverified from a network that already has 3 unverified + 5 verified (= 8 total) MUST get 429 too_many (never 403 verify_needed)
    assert.deepEqual(
      await subscribe(env, body({ email: 'u9@example.com' }), '198.51.100.10', HOST, t0),
      { status: 429, body: { error: 'too_many' } },
    )
    assert.equal(allLimits().find((r) => r.key === 'site')?.count, 8)
    assert.equal(allLimits().find((r) => r.key === 'site:unv')?.count, 3)

    // Another network fills 8 verified first -> an unverified request from that maxed network gets 429 too_many
    // and MUST NOT burn site:unv or site.
    for (let i = 1; i <= 8; i++) {
      assert.equal(
        (await subscribe(env, verifiedBody({ email: `w${i}@example.com` }), '198.51.100.20', HOST, t0)).status,
        200,
      )
    }
    assert.deepEqual(
      await subscribe(env, body({ email: 'w9@example.com' }), '198.51.100.20', HOST, t0),
      { status: 429, body: { error: 'too_many' } },
    )
    assert.equal(allLimits().find((r) => r.key === 'site:unv')?.count, 3, 'refused maxed network must not burn site:unv')
    assert.equal(allLimits().find((r) => r.key === 'site')?.count, 16, 'refused maxed network must not burn site')
  } finally {
    restore()
    close()
  }
})

test('whole-site two-lane limits: 20 unverified fill unverified lane (403 verify_needed) leaving 60 reserved for verified (80 total -> 429 too_many), with no email enumeration', async () => {
  const { db, sqlite, allLimits, close } = sqliteDb()
  const { sendCalls, restore } = defaultFetch()
  try {
    const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }
    const t0 = new Date('2026-12-21T10:00:00.000Z')

    // Pre-populate a confirmed address to prove limits never depend on email state.
    sqlite
      .prepare("INSERT INTO subscribers (email, created_at, status, source, confirmed_at, confirm_sends) VALUES ('confirmed@example.com', ?1, 'confirmed', '', ?1, 1)")
      .run(t0.toISOString())

    // 20 unverified signups across 7 distinct networks (<= 3 per network)
    for (let i = 0; i < 20; i++) {
      const ip = `198.51.100.${Math.floor(i / 3) + 1}`
      const r = await subscribe(env, body({ email: `unv${i}@example.com` }), ip, HOST, t0)
      assert.deepEqual(r, { status: 200, body: { ok: true } }, `unverified ${i + 1}`)
    }
    assert.equal(sendCalls().length, 20)
    assert.equal(allLimits().find((r) => r.key === 'site:unv')?.count, 20)
    assert.equal(allLimits().find((r) => r.key === 'site')?.count, 20)

    // 21st unverified from fresh networks: new, pending, and confirmed all get identical 403 verify_needed,
    // and site stays at 20 (60 reserved for verified) and fresh network counters are not burned.
    const uNew = await subscribe(env, body({ email: 'fresh-unv@example.com' }), '203.0.113.1', HOST, t0)
    const uPending = await subscribe(env, body({ email: 'unv0@example.com' }), '203.0.113.2', HOST, t0)
    const uConfirmed = await subscribe(env, body({ email: 'confirmed@example.com' }), '203.0.113.3', HOST, t0)
    assert.deepEqual(uNew, { status: 403, body: { error: 'verify_needed' } })
    assert.deepEqual(uPending, uNew)
    assert.deepEqual(uConfirmed, uNew)
    assert.equal(allLimits().find((r) => r.key === 'site')?.count, 20)
    assert.equal(allLimits().find((r) => r.key === 'site:unv')?.count, 20)

    // 60 verified signups succeed (including from 203.0.113.1 which wasn't burned!) -> 80 total
    for (let i = 0; i < 60; i++) {
      const ip = `203.0.113.${Math.floor(i / 8) + 1}`
      const r = await subscribe(env, verifiedBody({ email: `ver${i}@example.com` }), ip, HOST, t0)
      assert.deepEqual(r, { status: 200, body: { ok: true } }, `verified ${i + 1}`)
    }
    assert.equal(sendCalls().length, 80)
    assert.equal(allLimits().find((r) => r.key === 'site')?.count, 80)

    // 81st signup (verified or unverified) gets identical 429 too_many regardless of email state
    const vNew = await subscribe(env, verifiedBody({ email: 'brandnew@example.com' }), '192.0.2.1', HOST, t0)
    const vPending = await subscribe(env, verifiedBody({ email: 'ver0@example.com' }), '192.0.2.2', HOST, t0)
    const vConfirmed = await subscribe(env, verifiedBody({ email: 'confirmed@example.com' }), '192.0.2.3', HOST, t0)
    const uFull = await subscribe(env, body({ email: 'brandnew2@example.com' }), '192.0.2.4', HOST, t0)
    assert.deepEqual(vNew, { status: 429, body: { error: 'too_many' } })
    assert.deepEqual(vPending, vNew)
    assert.deepEqual(vConfirmed, vNew)
    assert.deepEqual(uFull, vNew)
    assert.equal(sendCalls().length, 80)
  } finally {
    restore()
    close()
  }
})

test('two addresses in the same IPv6 /64 share limits across both lanes, while another /64 has its own; IPv4-mapped shares with IPv4', async () => {
  const { db, close } = sqliteDb()
  const { sendCalls, restore } = defaultFetch()
  try {
    const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }
    const t0 = new Date('2026-12-21T10:00:00.000Z')

    // Unverified IPv6 /64 cap of 3 across compressed/expanded forms
    assert.equal((await subscribe(env, body({ email: 'u1@example.com' }), '2001:db8:abcd:0::1', HOST, t0)).status, 200)
    assert.equal((await subscribe(env, body({ email: 'u2@example.com' }), '2001:0DB8:ABCD:0000:dead:beef:cafe:1234', HOST, t0)).status, 200)
    assert.equal((await subscribe(env, body({ email: 'u3@example.com' }), '2001:db8:abcd::7777', HOST, t0)).status, 200)
    assert.deepEqual(
      await subscribe(env, body({ email: 'u4@example.com' }), '2001:db8:abcd::9999', HOST, t0),
      { status: 403, body: { error: 'verify_needed' } },
    )

    // Verified continues up to 8 total in the same /64
    for (let i = 4; i <= 8; i++) {
      assert.equal((await subscribe(env, verifiedBody({ email: `a${i}@example.com` }), `2001:db8:abcd::${i}`, HOST, t0)).status, 200)
    }
    assert.deepEqual(
      await subscribe(env, verifiedBody({ email: 'a9@example.com' }), '2001:db8:abcd::8888', HOST, t0),
      { status: 429, body: { error: 'too_many' } },
    )
    // A different /64 is unaffected
    assert.equal((await subscribe(env, body({ email: 'other@example.com' }), '2001:db8:abcd:1::1', HOST, t0)).status, 200)

    // IPv4 and IPv4-mapped IPv6 share both unverified (3) and verified (8) limits
    assert.equal((await subscribe(env, body({ email: 'm1@example.com' }), '198.51.100.77', HOST, t0)).status, 200)
    assert.equal((await subscribe(env, body({ email: 'm2@example.com' }), '::ffff:198.51.100.77', HOST, t0)).status, 200)
    assert.equal((await subscribe(env, body({ email: 'm3@example.com' }), '::ffff:c633:644d', HOST, t0)).status, 200)
    assert.deepEqual(
      await subscribe(env, body({ email: 'm4@example.com' }), '198.51.100.77', HOST, t0),
      { status: 403, body: { error: 'verify_needed' } },
    )
    for (let i = 4; i <= 8; i++) {
      assert.equal((await subscribe(env, verifiedBody({ email: `m${i}@example.com` }), '::ffff:198.51.100.77', HOST, t0)).status, 200)
    }
    assert.deepEqual(
      await subscribe(env, verifiedBody({ email: 'm9@example.com' }), '::ffff:c633:644d', HOST, t0),
      { status: 429, body: { error: 'too_many' } },
    )
    assert.equal(sendCalls().length, 17)
  } finally {
    restore()
    close()
  }
})

test('limits reset the next UTC day and delete earlier days salts and counters', async () => {
  const { db, allLimits, allSalts, close } = sqliteDb()
  const { sendCalls, restore } = defaultFetch()
  try {
    const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }
    const day1 = new Date('2026-12-21T23:59:59.000Z')
    const day2 = new Date('2026-12-22T00:00:00.000Z')

    for (let i = 1; i <= 3; i++) {
      assert.equal((await subscribe(env, body({ email: `d1_${i}@example.com` }), '198.51.100.5', HOST, day1)).status, 200)
    }
    assert.equal((await subscribe(env, body({ email: 'd1_4@example.com' }), '198.51.100.5', HOST, day1)).status, 403)
    const saltDay1 = allSalts().find((s) => s.day === '2026-12-21')?.salt
    assert.ok(saltDay1)

    // Next UTC day: same IP succeeds unverified again, and day 1 salt & counters are deleted
    const rDay2 = await subscribe(env, body({ email: 'd2_1@example.com' }), '198.51.100.5', HOST, day2)
    assert.deepEqual(rDay2, { status: 200, body: { ok: true } })
    assert.equal(sendCalls().length, 4)

    const saltsAfter = allSalts()
    assert.equal(saltsAfter.length, 1)
    assert.equal(saltsAfter[0].day, '2026-12-22')
    assert.notEqual(saltsAfter[0].salt, saltDay1)

    const limitsAfter = allLimits()
    assert.ok(limitsAfter.every((r) => r.day === '2026-12-22'))
    assert.equal(limitsAfter.find((r) => r.key === 'site')?.count, 1)
    assert.equal(limitsAfter.find((r) => r.key === 'site:unv')?.count, 1)
  } finally {
    restore()
    close()
  }
})

test('D1 error fails closed with 503 unavailable and sends nothing', async () => {
  for (const mode of ['throw_salt', 'throw_limit', 'false_limit'] as const) {
    const { db, close } = sqliteDb({
      failOn: (sql) => {
        if (mode === 'throw_salt' && sql.includes('signup_salts')) return new Error('D1 read error for 198.51.100.1')
        if (mode === 'throw_limit' && sql.includes('signup_limits')) return new Error('D1 limit write error')
        if (mode === 'false_limit' && sql.includes('INSERT INTO signup_limits')) return { success: false }
        return null
      },
    })
    const { calls, restore: restoreFetch } = stubFetch(() => {
      throw new Error('Must never send email when D1 fails')
    })
    const { all: logs, restore: restoreConsole } = captureConsole()
    try {
      const env = { DB: db, RESEND_API_KEY: 're_secret_key', TURNSTILE_SECRET: 'ts_secret_key' }
      const res = await subscribe(env, body({ email: 'fail@example.com' }), '198.51.100.1', HOST, new Date('2026-12-21T10:00:00Z'))
      assert.deepEqual(res, { status: 503, body: { error: 'unavailable' } }, mode)
      assert.equal(calls.length, 0)
      for (const line of logs) {
        assert.ok(!line.includes('fail@example.com'), 'must never log email')
        assert.ok(!line.includes('198.51.100.1'), 'must never log IP')
        assert.ok(!line.includes('re_secret_key'), 'must never log API key')
        assert.ok(!line.includes('ts_secret_key'), 'must never log Turnstile secret')
      }
    } finally {
      restoreConsole()
      restoreFetch()
      close()
    }
  }
})

test('missing or blank RESEND_API_KEY or missing DB returns 503 unavailable and stores/sends nothing', async () => {
  const { db, allSubscribers, allLimits, close } = sqliteDb()
  const { calls, restore } = stubFetch(() => {
    throw new Error('Should not call fetch when unconfigured')
  })
  try {
    assert.deepEqual(await subscribe({ DB: db }, body(), '198.51.100.1', HOST), { status: 503, body: { error: 'unavailable' } })
    assert.deepEqual(await subscribe({ DB: db, RESEND_API_KEY: '   ' }, body(), '198.51.100.1', HOST), { status: 503, body: { error: 'unavailable' } })
    assert.deepEqual(await subscribe({ RESEND_API_KEY: 're_key' }, body(), '198.51.100.1', HOST), { status: 503, body: { error: 'unavailable' } })
    assert.equal(calls.length, 0)
    assert.equal(allSubscribers().length, 0)
    assert.equal(allLimits().length, 0)
    assert.equal((await confirmPage({}, generateToken())).status, 503)
    assert.equal((await confirmSubscription({}, generateToken())).status, 503)
  } finally {
    restore()
    close()
  }
})

test('refused send (429/500) clears cooldown for immediate retry while keeping daily counters used', async () => {
  for (const mode of ['429', '500'] as const) {
    const { db, getSubscriber, allLimits, close } = sqliteDb()
    let attempt = 0
    const { sendCalls, restore: restoreFetch } = defaultFetch({
      onSend: () => {
        attempt++
        if (attempt === 1) {
          return new Response(JSON.stringify({ message: 'err for ann@example.com' }), { status: Number(mode) })
        }
        return Response.json({ id: 'msg_retry_ok' })
      },
    })
    const { warnings, all: logs, restore: restoreConsole } = captureConsole()
    try {
      const env = { DB: db, RESEND_API_KEY: 're_secret_123' }
      const t0 = new Date('2026-12-21T12:00:00.000Z')

      // 1st attempt is refused by Resend
      const r1 = await subscribe(env, body(), '198.51.100.9', HOST, t0)
      assert.deepEqual(r1, { status: 200, body: { ok: true } })
      const subAfterFail = getSubscriber('ann@example.com')!
      assert.equal(subAfterFail.status, 'pending')
      assert.equal(subAfterFail.token_expires, null, 'cooldown cleared on refused send')
      assert.equal(subAfterFail.confirm_sends, 0, 'refused send does not burn per-row send cap')
      assert.equal(allLimits().find((r) => r.key === 'site')?.count, 1, 'daily site count stays used')
      assert.equal(allLimits().find((r) => r.key.startsWith('net:'))?.count, 1, 'daily network count stays used')

      assert.equal(warnings.length, 1)
      const logged = JSON.parse(warnings[0]) as { event: string; op: string; status: number; count: number }
      assert.equal(logged.event, 'resend_error')
      assert.equal(logged.op, 'confirm_email')
      assert.equal(logged.count, 1)
      assert.equal(logged.status, Number(mode))
      for (const line of logs) {
        assert.ok(!line.includes('ann@example.com'), 'must never log email')
        assert.ok(!line.includes('198.51.100.9'), 'must never log IP')
        assert.ok(!line.includes('re_secret'), 'must never log API key')
      }

      // Immediate retry (same timestamp, 0ms later) succeeds and sends the email
      const r2 = await subscribe(env, body(), '198.51.100.9', HOST, t0)
      assert.deepEqual(r2, { status: 200, body: { ok: true } })
      assert.equal(sendCalls().length, 2)
      const subAfterRetry = getSubscriber('ann@example.com')!
      assert.equal(subAfterRetry.confirm_sends, 1)
      assert.ok(subAfterRetry.token_expires !== null)
      assert.equal(allLimits().find((r) => r.key === 'site')?.count, 2)
      assert.equal(allLimits().find((r) => r.key.startsWith('net:'))?.count, 2)
    } finally {
      restoreConsole()
      restoreFetch()
      close()
    }
  }
})

test('Resend timeout keeps confirm_token and confirm_sends, lets timed-out link confirm, allows immediate retry, and stops six timeouts at 3 sends', async () => {
  // Part A: timed-out email link still confirms and cooldown moves back to resendCutoff for immediate retry.
  {
    const { db, getSubscriber, allLimits, close } = sqliteDb()
    let attempt = 0
    const sentTokens: string[] = []
    const { sendCalls, restore: restoreFetch } = defaultFetch({
      onSend: (call) => {
        attempt++
        const payload = JSON.parse(call.body ?? '{}') as { text: string }
        const m = payload.text.match(/\/api\/confirm\?t=([A-Za-z0-9_-]{43})/)
        assert.ok(m)
        sentTokens.push(m[1])
        if (attempt === 1) throw new Error('timeout for ann@example.com re_secret_123')
        return Response.json({ id: 'msg_retry_ok' })
      },
    })
    const { warnings, all: logs, restore: restoreConsole } = captureConsole()
    try {
      const env = { DB: db, RESEND_API_KEY: 're_secret_123' }
      const t0 = new Date('2026-12-21T12:00:00.000Z')
      const expectedCutoff = new Date(t0.getTime() + CONFIRM_TTL_MS - RESEND_COOLDOWN_MS).toISOString()

      const r1 = await subscribe(env, body(), '198.51.100.9', HOST, t0)
      assert.deepEqual(r1, { status: 200, body: { ok: true } })
      const subAfterTimeout = getSubscriber('ann@example.com')!
      assert.equal(subAfterTimeout.status, 'pending')
      assert.equal(subAfterTimeout.confirm_sends, 1, 'unknown delivery keeps confirm_sends incremented')
      assert.equal(subAfterTimeout.confirm_token, await sha256Hex(sentTokens[0]), 'unknown delivery keeps confirm_token')
      assert.equal(subAfterTimeout.token_expires, expectedCutoff, 'token_expires moves to resendCutoff for immediate retry')
      assert.equal(allLimits().find((r) => r.key === 'site')?.count, 1)
      assert.equal(allLimits().find((r) => r.key.startsWith('net:'))?.count, 1)

      assert.equal(warnings.length, 1)
      const logged = JSON.parse(warnings[0]) as { event: string; op: string; status: number; count: number }
      assert.deepEqual(logged, { event: 'resend_error', op: 'confirm_email', status: 0, count: 1 })
      for (const line of logs) {
        assert.ok(!line.includes('ann@example.com'), 'must never log email')
        assert.ok(!line.includes('198.51.100.9'), 'must never log IP')
        assert.ok(!line.includes('re_secret'), 'must never log API key')
      }

      // The timed-out link itself must still confirm.
      const confirmRes = await confirmSubscription(env, sentTokens[0], new Date(t0.getTime() + 60_000))
      assert.equal(confirmRes.status, 200)
      assert.equal(getSubscriber('ann@example.com')!.status, 'confirmed')
      assert.equal(sendCalls().length, 1)
    } finally {
      restoreConsole()
      restoreFetch()
      close()
    }
  }

  // Part B: six timeouts for one address (across 2 UTC days so inbox daily cap resets) stop at 3 sends.
  {
    const { db, getSubscriber, close } = sqliteDb()
    const { sendCalls, restore: restoreFetch } = defaultFetch({
      onSend: () => {
        throw new Error('network timeout')
      },
    })
    const { restore: restoreConsole } = captureConsole()
    try {
      const env = { DB: db, RESEND_API_KEY: 're_key' }
      const day1 = new Date('2026-12-21T12:00:00.000Z')
      const day2 = new Date('2026-12-22T12:00:00.000Z')

      for (let i = 1; i <= 3; i++) {
        const r = await subscribe(env, body({ email: 'six@example.com' }), '198.51.100.20', HOST, day1)
        assert.deepEqual(r, { status: 200, body: { ok: true } })
      }
      assert.equal(sendCalls().length, 3, 'immediate retry works on timeouts up to 3 sends')
      assert.equal(getSubscriber('six@example.com')!.confirm_sends, 3)

      for (let i = 1; i <= 3; i++) {
        const r = await subscribe(env, body({ email: 'six@example.com' }), '198.51.100.21', HOST, day2)
        assert.deepEqual(r, { status: 200, body: { ok: true } })
      }
      assert.equal(sendCalls().length, 3, 'six timeouts must stop at 3 sends')
      assert.equal(getSubscriber('six@example.com')!.confirm_sends, 3)
    } finally {
      restoreConsole()
      restoreFetch()
      close()
    }
  }

  // Part C: a slow timeout must not overwrite token_expires of a newer send.
  {
    const { db, getSubscriber, close } = sqliteDb()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let callNum = 0
    const { restore: restoreFetch } = defaultFetch({
      onSend: async () => {
        callNum++
        if (callNum === 1) {
          await firstGate
          throw new Error('late timeout')
        }
        return Response.json({ id: 'msg_2' })
      },
    })
    const { restore: restoreConsole } = captureConsole()
    const pending: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) }
    try {
      const env = { DB: db, RESEND_API_KEY: 're_key' }
      const t0 = new Date('2026-12-21T12:00:00.000Z')
      const t10m = new Date(t0.getTime() + RESEND_COOLDOWN_MS)

      await subscribe(env, body({ email: 'race-timeout@example.com' }), '198.51.100.30', HOST, t0, ctx)
      await subscribe(env, body({ email: 'race-timeout@example.com' }), '198.51.100.30', HOST, t10m, ctx)
      const newerExpiry = getSubscriber('race-timeout@example.com')!.token_expires
      const newerToken = getSubscriber('race-timeout@example.com')!.confirm_token
      assert.equal(newerExpiry, new Date(t10m.getTime() + CONFIRM_TTL_MS).toISOString())

      releaseFirst()
      await Promise.all(pending)
      assert.equal(getSubscriber('race-timeout@example.com')!.confirm_token, newerToken)
      assert.equal(getSubscriber('race-timeout@example.com')!.token_expires, newerExpiry)
    } finally {
      restoreConsole()
      restoreFetch()
      close()
    }
  }
})

test('canonical inbox daily limit stops plus-tag and Gmail variants at 3 for both lanes, stores and emails as typed, and handles empty local parts', async () => {
  const { db, allSubscribers, getSubscriber, allLimits, close } = sqliteDb()
  const sentTo: string[] = []
  const { restore } = defaultFetch({
    onSend: (call) => {
      const payload = JSON.parse(call.body ?? '{}') as { to: string[] }
      sentTo.push(...payload.to)
      return Response.json({ id: 'msg' })
    },
  })
  try {
    const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }
    const t0 = new Date('2026-12-21T10:00:00.000Z')

    // 5 Gmail / googlemail dot & plus-tag variants across distinct networks (mix of verified and unverified) -> only first 3 sent, as typed.
    const gmailVariants = [
      'alice.smith+1@gmail.com',
      'a.l.i.c.e.s.m.i.t.h+2@googlemail.com',
      'alicesmith@gmail.com',
      'alice.smith+3@gmail.com',
      'alicesmith+4@googlemail.com',
    ]
    for (let i = 0; i < gmailVariants.length; i++) {
      const payload = i % 2 === 0 ? verifiedBody({ email: gmailVariants[i] }) : body({ email: gmailVariants[i] })
      const r = await subscribe(env, payload, `198.51.100.${i + 1}`, HOST, t0)
      assert.deepEqual(r, { status: 200, body: { ok: true } }, gmailVariants[i])
    }
    assert.deepEqual(sentTo, gmailVariants.slice(0, 3))
    assert.ok(getSubscriber('alice.smith+1@gmail.com'))
    assert.ok(getSubscriber('a.l.i.c.e.s.m.i.t.h+2@googlemail.com'))
    assert.ok(getSubscriber('alicesmith@gmail.com'))
    assert.equal(getSubscriber('alice.smith+3@gmail.com'), null, '4th variant blocked before subscriber lookup')
    assert.equal(getSubscriber('alicesmith+4@googlemail.com'), null, '5th variant blocked before subscriber lookup')

    // Non-Gmail domain drops +tag but keeps dots.
    const nonGmail = ['ann+1@example.com', 'ann+2@example.com', 'ann+3@example.com', 'ann+4@example.com', 'a.nn@example.com']
    for (let i = 0; i < nonGmail.length; i++) {
      const r = await subscribe(env, verifiedBody({ email: nonGmail[i] }), `203.0.113.${i + 1}`, HOST, t0)
      assert.deepEqual(r, { status: 200, body: { ok: true } }, nonGmail[i])
    }
    assert.equal(sentTo.filter((e) => e.endsWith('@example.com')).length, 4)
    assert.equal(getSubscriber('ann+4@example.com'), null)
    assert.ok(getSubscriber('a.nn@example.com'))

    // Empty local part after stripping must not merge unrelated addresses or throw.
    const emptyLocals = ['+x@gmail.com', '+y@gmail.com', '...+z@gmail.com', '+a@example.com']
    for (let i = 0; i < emptyLocals.length; i++) {
      const r = await subscribe(env, verifiedBody({ email: emptyLocals[i] }), `192.0.2.${i + 1}`, HOST, t0)
      assert.deepEqual(r, { status: 200, body: { ok: true } }, emptyLocals[i])
    }
    for (const addr of emptyLocals) {
      assert.ok(sentTo.includes(addr), `${addr} must be sent independently`)
    }
    assert.equal(allSubscribers().length, 11)

    // Network limit still runs before inbox limit (429 too_many / 403 verify_needed even for a capped inbox).
    for (let i = 0; i < 3; i++) {
      assert.equal((await subscribe(env, body({ email: `fillu${i}@other.org` }), '198.51.100.249', HOST, t0)).status, 200)
    }
    assert.deepEqual(
      await subscribe(env, body({ email: 'alice.smith+99@gmail.com' }), '198.51.100.249', HOST, t0),
      { status: 403, body: { error: 'verify_needed' } },
    )

    for (let i = 0; i < MAX_NETWORK_SIGNUPS_PER_DAY; i++) {
      assert.equal((await subscribe(env, verifiedBody({ email: `fill${i}@other.org` }), '198.51.100.250', HOST, t0)).status, 200)
    }
    assert.deepEqual(
      await subscribe(env, verifiedBody({ email: 'alice.smith+99@gmail.com' }), '198.51.100.250', HOST, t0),
      { status: 429, body: { error: 'too_many' } },
    )

    // Inbox keys in signup_limits are HMACs, never raw addresses.
    const inboxKeys = allLimits().filter((r) => r.key.startsWith('inbox:')).map((r) => r.key)
    assert.ok(inboxKeys.length > 0)
    for (const k of inboxKeys) assert.match(k, /^inbox:[0-9a-f]{64}$/)
  } finally {
    restore()
    close()
  }
})

test('stale day request does not recreate purged old day salt or counters', async () => {
  const { db, sqlite, allSalts, allLimits, close } = sqliteDb()
  const { sendCalls, restore } = defaultFetch()
  try {
    const env = { DB: db, RESEND_API_KEY: 're_key' }
    const day2 = new Date('2026-12-22T00:00:05.000Z')
    const day1Late = new Date('2026-12-21T23:59:59.999Z')

    assert.deepEqual(await subscribe(env, body({ email: 'fresh@example.com' }), '198.51.100.1', HOST, day2), {
      status: 200,
      body: { ok: true },
    })
    assert.deepEqual(allSalts().map((s) => s.day), ['2026-12-22'])

    const stale = await subscribe(env, body({ email: 'stale@example.com' }), '198.51.100.1', HOST, day1Late)
    assert.deepEqual(stale, { status: 503, body: { error: 'unavailable' } })
    assert.equal(sendCalls().length, 1)
    assert.deepEqual(allSalts().map((s) => s.day), ['2026-12-22'])
    assert.ok(allLimits().every((l) => l.day === '2026-12-22'))
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS c FROM signup_salts WHERE day = ?1').get('2026-12-21')?.c, 0)
  } finally {
    restore()
    close()
  }
})

test('day rollover during siteverify wait does not recreate purged day-1 counters or allow extra unverified sends', async () => {
  const { db, allSalts, allLimits, close } = sqliteDb()
  let releaseVerify!: () => void
  let verifyStarted!: () => void
  const startedPromise = new Promise<void>((r) => (verifyStarted = r))
  const gatePromise = new Promise<void>((r) => (releaseVerify = r))

  const { sendCalls, restore } = defaultFetch({
    onVerify: async () => {
      verifyStarted()
      await gatePromise
      return Response.json({ success: false, 'error-codes': ['invalid-input-response'] })
    },
  })
  try {
    const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }
    const day1 = new Date('2026-12-21T23:59:59.000Z')
    const day2 = new Date('2026-12-22T00:00:01.000Z')

    // Fill 19 of 20 unverified on day 1
    for (let i = 0; i < 19; i++) {
      assert.equal(
        (await subscribe(env, body({ email: `pre${i}@example.com` }), `198.51.100.${Math.floor(i / 3) + 1}`, HOST, day1)).status,
        200,
      )
    }

    // Start a day-1 request that pauses inside siteverify
    const inFlight = subscribe(
      env,
      body({ email: 'straddle@example.com', token: 'bad_tok' }),
      '203.0.113.50',
      HOST,
      day1,
    )
    await startedPromise

    // Meanwhile day 2 starts and purges day 1's salt and counters
    assert.deepEqual(await subscribe(env, body({ email: 'day2@example.com' }), '203.0.113.51', HOST, day2), {
      status: 200,
      body: { ok: true },
    })
    assert.deepEqual(allSalts().map((s) => s.day), ['2026-12-22'])

    // Release day-1 request: must NOT recreate day-1 rows and must NOT send a 20th/extra day-1 email
    releaseVerify()
    const straddleRes = await inFlight
    assert.notEqual(straddleRes.status, 200, 'straddling request must not succeed after day-1 salt was purged')
    assert.equal(sendCalls().length, 20, 'no extra email sent for straddling request')
    assert.deepEqual(allSalts().map((s) => s.day), ['2026-12-22'])
    assert.ok(allLimits().every((l) => l.day === '2026-12-22'), 'no stale day-1 counters may be recreated')
  } finally {
    releaseVerify()
    restore()
    close()
  }
})

test('salt insert and purge run in one atomic batch so a failed delete rolls back and retries', async () => {
  let failDeleteSalts = false
  const { db, allSalts, allLimits, close } = sqliteDb({
    failOn: (sql) => (failDeleteSalts && sql.startsWith('DELETE FROM signup_salts') ? new Error('d1_delete_failed') : null),
  })
  const { sendCalls, restore } = defaultFetch()
  const { restore: restoreConsole } = captureConsole()
  try {
    const env = { DB: db, RESEND_API_KEY: 're_key' }
    const day1 = new Date('2026-12-21T10:00:00.000Z')
    const day2 = new Date('2026-12-22T10:00:00.000Z')

    assert.deepEqual(await subscribe(env, body({ email: 'd1@example.com' }), '198.51.100.1', HOST, day1), {
      status: 200,
      body: { ok: true },
    })
    assert.deepEqual(allSalts().map((s) => s.day), ['2026-12-21'])

    failDeleteSalts = true
    const failed = await subscribe(env, body({ email: 'd2a@example.com' }), '198.51.100.2', HOST, day2)
    assert.deepEqual(failed, { status: 503, body: { error: 'unavailable' } })
    assert.equal(sendCalls().length, 1)
    assert.deepEqual(allSalts().map((s) => s.day), ['2026-12-21'], 'salt insert must roll back with failed delete')
    assert.ok(allLimits().every((l) => l.day === '2026-12-21'))

    failDeleteSalts = false
    assert.deepEqual(await subscribe(env, body({ email: 'd2b@example.com' }), '198.51.100.2', HOST, day2), {
      status: 200,
      body: { ok: true },
    })
    assert.equal(sendCalls().length, 2)
    assert.deepEqual(allSalts().map((s) => s.day), ['2026-12-22'])
    assert.ok(allLimits().every((l) => l.day === '2026-12-22'))
  } finally {
    restoreConsole()
    restore()
    close()
  }
})

test('no raw IP, IPv6 prefix, email, Turnstile token, or secret reaches D1 counters/salts or logs', async () => {
  const { db, allLimits, allSalts, close } = sqliteDb()
  const { restore: restoreFetch } = defaultFetch({
    onList: () => new Response('list err private.person@example.org', { status: 403 }),
  })
  const { all: logs, restore: restoreConsole } = captureConsole()
  try {
    const env = { DB: db, RESEND_API_KEY: 're_top_secret_value', TURNSTILE_SECRET: 'ts_top_secret_value' }
    const t0 = new Date('2026-12-21T10:00:00Z')
    await subscribe(env, body({ email: 'private.person@example.org', token: 'valid_secret_turnstile_tok' }), '198.51.100.42', HOST, t0)
    await subscribe(env, body({ email: 'other.person@example.org' }), '2001:db8:cafe:babe::42', HOST, t0)

    const dump = JSON.stringify({ limits: allLimits(), salts: allSalts(), logs })
    for (const forbidden of [
      '198.51.100.42',
      '2001:db8:cafe:babe',
      '2001:0db8:cafe:babe',
      'private.person@example.org',
      'other.person@example.org',
      're_top_secret_value',
      'ts_top_secret_value',
      'valid_secret_turnstile_tok',
    ]) {
      assert.ok(!dump.includes(forbidden), `must not store or log ${forbidden}`)
    }
    const keys = allLimits().map((r) => r.key)
    for (const k of keys.filter((k) => k.startsWith('net:'))) assert.match(k, /^net:[0-9a-f]{64}$/)
    for (const k of keys.filter((k) => k.startsWith('netu:'))) assert.match(k, /^netu:[0-9a-f]{64}$/)
    for (const k of keys.filter((k) => k.startsWith('inbox:'))) assert.match(k, /^inbox:[0-9a-f]{64}$/)
  } finally {
    restoreConsole()
    restoreFetch()
    close()
  }
})

test('subscribe sends confirmation and checks bounces via ctx.waitUntil without blocking response (timing oracle fix)', async () => {
  const { db, getSubscriber, close } = sqliteDb()
  let releaseResend!: () => void
  const resendGate = new Promise<void>((resolve) => {
    releaseResend = resolve
  })
  let releaseList!: () => void
  const listGate = new Promise<void>((resolve) => {
    releaseList = resolve
  })
  let resendFinished = false
  let listFinished = false
  const { sendCalls, listCalls, restore } = defaultFetch({
    onSend: async () => {
      await resendGate
      resendFinished = true
      return Response.json({ id: 'msg_async' })
    },
    onList: async () => {
      await listGate
      listFinished = true
      return Response.json({ object: 'list', has_more: false, data: [] })
    },
  })
  const pending: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) }
  try {
    const env = { DB: db, RESEND_API_KEY: 're_key' }
    const res = await subscribe(env, body(), '198.51.100.1', HOST, new Date('2026-12-21T10:00:00Z'), ctx)
    assert.deepEqual(res, { status: 200, body: { ok: true } })
    assert.equal(pending.length, 1, 'send and bounce check must be scheduled via ctx.waitUntil')
    assert.equal(resendFinished, false, 'subscribe must return before Resend send finishes')
    assert.equal(listFinished, false, 'subscribe must return before Resend list finishes')
    assert.equal(getSubscriber('ann@example.com')!.confirm_sends, 1)

    releaseResend()
    releaseList()
    await Promise.all(pending)
    assert.equal(resendFinished, true)
    assert.equal(listFinished, true)
    assert.equal(sendCalls().length, 1)
    assert.equal(listCalls().length, 1)
  } finally {
    restore()
    close()
  }
})

test('bounce stop: Resend documented date format + ISO, per-lane counts (20 unverified leave verified open, 10 verified close both), since 00:00 UTC only, fixed subjects per lane, unparseable date count-only warning, throttles to once per 5 min, and resets next day', async () => {
  const t0 = new Date('2026-12-21T12:00:00.000Z')
  const formatResendDate = (d: Date) =>
    `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')} ` +
    `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}.${String(d.getUTCMilliseconds()).padStart(3, '0')}981+00`
  const makeEmail = (
    id: string,
    lastEvent: string,
    opts?: { subject?: string; createdAt?: string; ageMs?: number; format?: 'iso' | 'resend' },
  ) => {
    const dt = new Date(t0.getTime() - (opts?.ageMs ?? 60_000))
    const createdAt = opts?.createdAt ?? (opts?.format === 'iso' ? dt.toISOString() : formatResendDate(dt))
    return {
      id,
      subject: opts?.subject ?? CONFIRM_EMAIL_SUBJECT_UNVERIFIED,
      last_event: lastEvent,
      created_at: createdAt,
    }
  }

  // Part A: 4 unverified bounces (both Resend format and ISO) + irrelevant emails (newsletter, yesterday's <24h bounces, delivered) -> stays OPEN.
  //         Then >= 5 min later, 20 unverified bounces -> closes UNVERIFIED lane ONLY (verified stays OPEN).
  //         Then >= 5 min later, 10 verified bounces -> closes BOTH lanes.
  //         Unparseable date on a confirmation email logs one count-only warning.
  {
    const { db, allLimits, close } = sqliteDb()
    let listData: unknown[] = [
      makeEmail('e1', 'bounced', { format: 'resend' }),
      makeEmail('e2', 'complained', { format: 'iso' }),
      makeEmail('e3', 'bounced', { format: 'resend' }),
      makeEmail('e4', 'complained', { format: 'iso' }),
      // Unparseable dates on confirmation emails -> logged as a single count-only warning
      makeEmail('bad_date_1', 'bounced', { createdAt: 'not-a-timestamp' }),
      makeEmail('bad_date_2', 'bounced', { createdAt: '2026-04-03T22:13:42.674981+00' }),
      // Must NOT count:
      makeEmail('bad_date_nl', 'bounced', { subject: 'Git of Anton Weekly #12', createdAt: 'not-a-timestamp' }),
      makeEmail('e5', 'bounced', { subject: 'Git of Anton Weekly #12' }),
      makeEmail('e6', 'complained', { subject: 'Git of Anton Weekly #12' }),
      // Yesterday 23:59:59 UTC (only ~12 h ago, inside rolling 24h, MUST NOT count today!)
      makeEmail('e7_yesterday', 'bounced', { createdAt: '2026-12-20 23:59:59.000000+00' }),
      makeEmail('e7_yesterday_v', 'bounced', { subject: CONFIRM_EMAIL_SUBJECT, createdAt: '2026-12-20T23:59:59.000Z' }),
      makeEmail('e8', 'delivered'),
      makeEmail('e9', 'opened'),
      makeEmail('e10', 'sent'),
      makeEmail('e11', 'delivery_delayed'),
    ]
    const { sendCalls, listCalls, restore } = defaultFetch({
      onList: (call) => {
        assert.equal(call.headers['authorization'], 'Bearer re_key')
        return Response.json({ object: 'list', has_more: false, data: listData })
      },
    })
    const { warnings, all: logs, restore: restoreConsole } = captureConsole()
    try {
      const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }

      // Send 1 (unverified) at t0 -> uses unverified subject, claims 5-min slot, sees only 4 matching -> lanes remain open
      assert.deepEqual(await subscribe(env, body({ email: 'a1@example.com' }), '198.51.100.1', HOST, t0), {
        status: 200,
        body: { ok: true },
      })
      assert.equal(JSON.parse(sendCalls()[0].body ?? '{}').subject, CONFIRM_EMAIL_SUBJECT_UNVERIFIED)
      assert.equal(listCalls().length, 1)
      // Exactly one count-only warning for the 2 unparseable confirmation email dates (newsletter row excluded)
      assert.equal(warnings.length, 1)
      assert.deepEqual(JSON.parse(warnings[0]), {
        event: 'resend_unparseable_date',
        op: 'list_emails',
        count: 2,
      })
      for (const line of logs) {
        assert.ok(!line.includes('not-a-timestamp'))
        assert.ok(!line.includes('bad_date_1'))
        assert.ok(!line.includes('a1@example.com'))
      }

      // Update listData to 20 unverified bounces, but send 2 is only 2 minutes later -> throttled, does NOT call list API!
      listData = Array.from({ length: 20 }, (_, i) =>
        makeEmail(`u_b${i}`, i % 2 === 0 ? 'bounced' : 'complained', { format: i % 2 === 0 ? 'resend' : 'iso' }),
      )
      const t2m = new Date(t0.getTime() + 2 * 60_000)
      assert.deepEqual(await subscribe(env, body({ email: 'a2@example.com' }), '198.51.100.2', HOST, t2m), {
        status: 200,
        body: { ok: true },
      })
      assert.equal(listCalls().length, 1, 'must not re-check Resend within 5 minutes')

      // Send 3 at t0 + 5 min -> claims slot, sees 20 unverified bounces -> closes UNVERIFIED lane ONLY (verified stays OPEN!)
      const t5m = new Date(t0.getTime() + BOUNCE_CHECK_INTERVAL_MS)
      assert.deepEqual(await subscribe(env, body({ email: 'a3@example.com' }), '198.51.100.3', HOST, t5m), {
        status: 200,
        body: { ok: true },
      })
      assert.equal(listCalls().length, 2)

      // Snapshot counters BEFORE unverified request on closed unverified lane
      const limitsBeforeClosedUnv = allLimits()
      const rClosedUnv = await subscribe(env, body({ email: 'blocked-unv@example.com' }), '198.51.100.99', HOST, t5m)
      assert.deepEqual(rClosedUnv, { status: 403, body: { error: 'verify_needed' } })
      assert.deepEqual(allLimits(), limitsBeforeClosedUnv, 'closed unverified lane must reject BEFORE any counter is used')

      // Verified request STILL succeeds even with 20 unverified bounces!
      const t10m = new Date(t5m.getTime() + BOUNCE_CHECK_INTERVAL_MS)
      assert.deepEqual(await subscribe(env, verifiedBody({ email: 'v1@example.com' }), '198.51.100.4', HOST, t10m), {
        status: 200,
        body: { ok: true },
      })
      assert.equal(JSON.parse(sendCalls()[3].body ?? '{}').subject, CONFIRM_EMAIL_SUBJECT)
      assert.equal(listCalls().length, 3)

      // Verified lane MUST still be open after re-checking 20 unverified bounces!
      // Now set listData to 10 verified bounces so at t15m BOTH lanes close.
      listData = Array.from({ length: 10 }, (_, i) =>
        makeEmail(`v_c${i}`, i % 2 === 0 ? 'bounced' : 'complained', {
          subject: CONFIRM_EMAIL_SUBJECT,
          format: i % 2 === 0 ? 'resend' : 'iso',
        }),
      )
      const t15m = new Date(t10m.getTime() + BOUNCE_CHECK_INTERVAL_MS)
      assert.deepEqual(await subscribe(env, verifiedBody({ email: 'v2@example.com' }), '198.51.100.5', HOST, t15m), {
        status: 200,
        body: { ok: true },
      })
      assert.equal(listCalls().length, 4)

      // Snapshot counters BEFORE requests on fully closed day
      const limitsBeforeClosedAll = allLimits()
      assert.deepEqual(
        await subscribe(env, verifiedBody({ email: 'v3@example.com' }), '198.51.100.6', HOST, t15m),
        { status: 429, body: { error: 'too_many' } },
      )
      assert.deepEqual(
        await subscribe(env, body({ email: 'u5@example.com' }), '198.51.100.7', HOST, t15m),
        { status: 429, body: { error: 'too_many' } },
      )
      assert.deepEqual(allLimits(), limitsBeforeClosedAll, 'closed all lanes must reject BEFORE any counter is used')
      assert.equal(sendCalls().length, 5)

      // Next UTC day (only 5 min past midnight, < 24 h since yesterday's bounces): closed state resets and yesterday's bounces do NOT count!
      const nextDay = new Date('2026-12-22T00:05:00.000Z')
      assert.deepEqual(await subscribe(env, body({ email: 'nextday@example.com' }), '198.51.100.8', HOST, nextDay), {
        status: 200,
        body: { ok: true },
      })
      // A subsequent unverified request STILL succeeds because yesterday's 10 verified bounces do not count today!
      assert.deepEqual(await subscribe(env, body({ email: 'nextday2@example.com' }), '198.51.100.8', HOST, nextDay), {
        status: 200,
        body: { ok: true },
      })
      assert.equal(sendCalls().length, 7)
    } finally {
      restoreConsole()
      restore()
      close()
    }
  }

  // Part A2: Minor 2 — when unverified lane is closed by bounces AND the visitor's network already used 8 total,
  // answer 429 too_many (never ask for Turnstile via 403 verify_needed).
  {
    const { db, close } = sqliteDb()
    const { restore } = defaultFetch({
      onList: () =>
        Response.json({
          object: 'list',
          has_more: false,
          data: Array.from({ length: 5 }, (_, i) => makeEmail(`ub_${i}`, 'bounced')),
        }),
    })
    try {
      const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }
      // 8 verified signups fill network 198.51.100.55; the 1st triggers the bounce check and closes unverified lane.
      for (let i = 1; i <= 8; i++) {
        assert.equal((await subscribe(env, verifiedBody({ email: `nm${i}@example.com` }), '198.51.100.55', HOST, t0)).status, 200)
      }
      assert.deepEqual(
        await subscribe(env, body({ email: 'nm9@example.com' }), '198.51.100.55', HOST, t0),
        { status: 429, body: { error: 'too_many' } },
      )
    } finally {
      restore()
      close()
    }
  }

  // Part B: Concurrent sends claim the 5-minute slot atomically so GET /emails runs at most ONCE.
  {
    const { db, close } = sqliteDb()
    const { listCalls, restore } = defaultFetch()
    try {
      const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          subscribe(env, verifiedBody({ email: `conc${i}@example.com` }), `198.51.100.${i + 1}`, HOST, t0),
        ),
      )
      assert.ok(results.every((r) => r.status === 200))
      assert.equal(listCalls().length, 1, 'atomic D1 slot claim must run bounce check at most once across concurrent sends')
    } finally {
      restore()
      close()
    }
  }

  // Part C: Pagination via `after` when page 1 has newsletter emails and has_more=true.
  {
    const { db, close } = sqliteDb()
    const { listCalls, restore } = defaultFetch({
      onList: (call) => {
        if (!call.url.includes('after=')) {
          return Response.json({
            object: 'list',
            has_more: true,
            data: [
              makeEmail('nl_1', 'bounced', { subject: 'Git of Anton Weekly #12' }),
              makeEmail('nl_2', 'delivered', { subject: 'Git of Anton Weekly #12' }),
            ],
          })
        }
        assert.ok(call.url.includes('after=nl_2'))
        return Response.json({
          object: 'list',
          has_more: false,
          data: Array.from({ length: 5 }, (_, i) => makeEmail(`p2_${i}`, 'bounced')),
        })
      },
    })
    try {
      const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }
      assert.equal((await subscribe(env, body({ email: 'pg1@example.com' }), '198.51.100.1', HOST, t0)).status, 200)
      assert.equal(listCalls().length, 2)
      assert.deepEqual(
        await subscribe(env, body({ email: 'pg2@example.com' }), '198.51.100.2', HOST, t0),
        { status: 403, body: { error: 'verify_needed' } },
      )
    } finally {
      restore()
      close()
    }
  }
})

test('failed Resend list call (HTTP 401/403/500 or network error) logs status only and leaves lanes unchanged', async () => {
  for (const mode of [401, 403, 500, 'throw'] as const) {
    const { db, allLimits, close } = sqliteDb()
    const { restore: restoreFetch } = defaultFetch({
      onList: () => {
        if (mode === 'throw') throw new Error('network error for re_secret_key')
        return new Response('Forbidden: sending_access key re_secret_key', { status: mode })
      },
    })
    const { warnings, all: logs, restore: restoreConsole } = captureConsole()
    try {
      const env = { DB: db, RESEND_API_KEY: 're_secret_key', TURNSTILE_SECRET: 'ts_sec' }
      const t0 = new Date('2026-12-21T12:00:00.000Z')

      const r1 = await subscribe(env, body({ email: 'ok1@example.com' }), '198.51.100.1', HOST, t0)
      assert.deepEqual(r1, { status: 200, body: { ok: true } })

      // Lanes stay open
      assert.equal(allLimits().some((l) => l.key.startsWith('closed:')), false)
      const r2 = await subscribe(env, body({ email: 'ok2@example.com' }), '198.51.100.2', HOST, t0)
      assert.deepEqual(r2, { status: 200, body: { ok: true } })

      assert.equal(warnings.length, 1)
      assert.deepEqual(JSON.parse(warnings[0]), {
        event: 'resend_error',
        op: 'list_emails',
        status: mode === 'throw' ? 0 : mode,
        count: 1,
      })
      for (const line of logs) {
        assert.ok(!line.includes('re_secret_key'))
        assert.ok(!line.includes('ok1@example.com'))
        assert.ok(!line.includes('Forbidden'))
      }
    } finally {
      restoreConsole()
      restoreFetch()
      close()
    }
  }
})

test('subscribe enforces 10-min cooldown, allows unsubscribed resubscribe, ignores confirmed, and enforces 3-send per-row cap', async () => {
  const { db, sqlite, getSubscriber, close } = sqliteDb()
  const { sendCalls, restore } = defaultFetch()
  try {
    assert.equal(MAX_CONFIRM_SENDS, 3)
    const env = { DB: db, RESEND_API_KEY: 're_secret', TURNSTILE_SECRET: 'ts_sec' }
    const t0 = new Date('2026-12-21T10:00:00.000Z')

    // 1. Initial signup (send #1).
    const r1 = await subscribe(env, verifiedBody(), '198.51.100.1', HOST, t0)
    assert.deepEqual(r1, { status: 200, body: { ok: true } })
    assert.equal(sendCalls().length, 1)
    assert.equal(sendCalls()[0].headers['authorization'], 'Bearer re_secret')
    const payload1 = JSON.parse(sendCalls()[0].body ?? '{}') as {
      from: string
      to: string[]
      reply_to: string[]
      subject: string
      html: string
      text: string
    }
    assert.equal(payload1.from, FROM_ADDRESS)
    assert.deepEqual(payload1.to, ['ann@example.com'])
    assert.deepEqual(payload1.reply_to, [REPLY_TO_ADDRESS])
    assert.equal(payload1.subject, CONFIRM_EMAIL_SUBJECT)
    const linkMatch1 = payload1.text.match(/https:\/\/gitofanton\.com\/api\/confirm\?t=([A-Za-z0-9_-]{43})/)
    assert.ok(linkMatch1)
    assert.ok(payload1.html.includes(linkMatch1[0]))

    const row1 = getSubscriber('ann@example.com')!
    assert.equal(row1.status, 'pending')
    assert.equal(row1.confirm_sends, 1)
    assert.equal(row1.confirm_token, await sha256Hex(linkMatch1[1]))
    assert.equal(row1.token_expires, new Date(t0.getTime() + CONFIRM_TTL_MS).toISOString())

    // 2. Retry 5 minutes later: throttled (no resend, same token, send count stays 1).
    const r2 = await subscribe(env, verifiedBody(), '198.51.100.1', HOST, new Date(t0.getTime() + 5 * 60_000))
    assert.deepEqual(r2, { status: 200, body: { ok: true } })
    assert.equal(sendCalls().length, 1)
    assert.equal(getSubscriber('ann@example.com')!.confirm_sends, 1)

    // 3. Retry 10 minutes later: allowed (send #2), rotates token.
    const t10m = new Date(t0.getTime() + RESEND_COOLDOWN_MS)
    await subscribe(env, verifiedBody(), '198.51.100.1', HOST, t10m)
    assert.equal(sendCalls().length, 2)
    assert.equal(getSubscriber('ann@example.com')!.confirm_sends, 2)

    // 4. Confirmed subscriber (next UTC day so daily inbox limit resets): no email sent, same 200 { ok: true }.
    sqlite
      .prepare("UPDATE subscribers SET status = 'confirmed', token_expires = NULL, resend_synced = 1 WHERE email = 'ann@example.com'")
      .run()
    const tConfirmed = new Date(t0.getTime() + 24 * 60 * 60_000)
    const rConfirmed = await subscribe(env, verifiedBody(), '198.51.100.1', HOST, tConfirmed)
    assert.deepEqual(rConfirmed, { status: 200, body: { ok: true } })
    assert.equal(sendCalls().length, 2)
    assert.equal(getSubscriber('ann@example.com')!.status, 'confirmed')

    // 5. Unsubscribed subscriber: starts fresh double opt-in (send #3), sets pending + resend_synced=0.
    sqlite
      .prepare("UPDATE subscribers SET status = 'unsubscribed', token_expires = NULL, resend_synced = 0 WHERE email = 'ann@example.com'")
      .run()
    const tResub = new Date(tConfirmed.getTime() + 60 * 60_000)
    const rUnsub = await subscribe(env, verifiedBody(), '198.51.100.1', HOST, tResub)
    assert.deepEqual(rUnsub, { status: 200, body: { ok: true } })
    assert.equal(getSubscriber('ann@example.com')!.status, 'pending')
    assert.equal(getSubscriber('ann@example.com')!.confirm_sends, 3)
    assert.equal(getSubscriber('ann@example.com')!.resend_synced, 0)
    assert.equal(sendCalls().length, 3)

    // 6. Send #4 and #5 (on a later UTC day so per-row cap is tested directly) are blocked by MAX_CONFIRM_SENDS (3).
    const tDay3 = new Date(tConfirmed.getTime() + 24 * 60 * 60_000)
    for (let i = 1; i <= 2; i++) {
      const rCap = await subscribe(env, verifiedBody(), '198.51.100.1', HOST, new Date(tDay3.getTime() + i * 20 * 60_000))
      assert.deepEqual(rCap, { status: 200, body: { ok: true } })
    }
    assert.equal(getSubscriber('ann@example.com')!.confirm_sends, 3)
    assert.equal(sendCalls().length, 3)
  } finally {
    restore()
    close()
  }
})

test('concurrent signups across lanes: unverified can never take more than 20 of the 80, per-network/site/inbox/address caps hold', async () => {
  // Part A: Mixed concurrent flood (40 unverified across 20 networks + 70 verified across 20 networks)
  // Proves unverified traffic NEVER takes more than 20 of the 80, leaving 60 for verified.
  {
    const { db, allLimits, close } = sqliteDb()
    const { sendCalls, restore } = defaultFetch({
      // Introduce async microtask yield in siteverify so verified and unverified interleave genuinely.
      onVerify: async () => {
        await Promise.resolve()
        return Response.json({ success: true, action: SUBSCRIBE_ACTION, hostname: HOST })
      },
    })
    try {
      const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }
      const t0 = new Date('2026-12-21T10:00:00.000Z')

      const unverifiedReqs = Array.from({ length: 40 }, (_, i) =>
        subscribe(env, body({ email: `cu${i}@example.com` }), `198.51.100.${(i % 20) + 1}`, HOST, t0).then((r) => ({
          lane: 'unverified' as const,
          r,
        })),
      )
      const verifiedReqs = Array.from({ length: 70 }, (_, i) =>
        subscribe(env, verifiedBody({ email: `cv${i}@example.com` }), `203.0.113.${(i % 20) + 1}`, HOST, t0).then((r) => ({
          lane: 'verified' as const,
          r,
        })),
      )

      const all = await Promise.all([...unverifiedReqs, ...verifiedReqs])
      const unvOk = all.filter((x) => x.lane === 'unverified' && x.r.status === 200).length
      const unvBlocked = all.filter((x) => x.lane === 'unverified' && x.r.status !== 200)
      const verOk = all.filter((x) => x.lane === 'verified' && x.r.status === 200).length
      const verBlocked = all.filter((x) => x.lane === 'verified' && x.r.status !== 200)

      assert.ok(unvOk <= 20, `unverified took ${unvOk}, must never exceed 20`)
      assert.equal(unvOk, 20, '20 unverified slots filled')
      assert.equal(verOk, 60, '60 verified slots preserved')
      assert.equal(unvOk + verOk, 80, 'total site cap is 80')
      assert.ok(unvBlocked.every((x) => x.r.status === 403 || x.r.status === 429))
      assert.ok(verBlocked.every((x) => x.r.status === 429 && x.r.body.error === 'too_many'))
      assert.equal(sendCalls().length, 80)
      assert.equal(allLimits().find((l) => l.key === 'site:unv')?.count, 20)
      assert.equal(allLimits().find((l) => l.key === 'site')?.count, 80)
    } finally {
      restore()
      close()
    }
  }

  // Part B: Single-IP concurrent unverified (10 -> 3 ok, 7 verify_needed) + single-IP verified (15 -> 10 ok, 5 too_many) + same-address/inbox bursts
  {
    const { db, allLimits, close } = sqliteDb()
    const { sendCalls, restore } = defaultFetch()
    try {
      const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }
      const t0 = new Date('2026-12-21T10:00:00.000Z')

      const unvBurstOneIp = await Promise.all(
        Array.from({ length: 10 }, (_, i) => subscribe(env, body({ email: `ub${i}@example.com` }), '198.51.100.199', HOST, t0)),
      )
      assert.equal(unvBurstOneIp.filter((r) => r.status === 200).length, 3)
      assert.equal(unvBurstOneIp.filter((r) => r.status === 403 && r.body.error === 'verify_needed').length, 7)
      assert.equal(allLimits().find((l) => l.key === 'site:unv')?.count, 3)
      assert.equal(allLimits().find((l) => l.key === 'site')?.count, 3)

      const verBurstOneIp = await Promise.all(
        Array.from({ length: 15 }, (_, i) => subscribe(env, verifiedBody({ email: `vb${i}@example.com` }), '198.51.100.200', HOST, t0)),
      )
      assert.equal(verBurstOneIp.filter((r) => r.status === 200).length, 8)
      assert.equal(verBurstOneIp.filter((r) => r.status === 429 && r.body.error === 'too_many').length, 7)
      assert.equal(sendCalls().length, 11)

      // Next UTC days: concurrent requests for the SAME email address never exceed cooldown (1), daily inbox cap (3), or per-row cap (3)
      const day2 = new Date('2026-12-22T10:00:00.000Z')
      const day3 = new Date('2026-12-23T10:00:00.000Z')
      const day4 = new Date('2026-12-24T10:00:00.000Z')
      const day5 = new Date('2026-12-25T10:00:00.000Z')
      const sameEmail1 = await Promise.all(
        Array.from({ length: 5 }, (_, i) => subscribe(env, verifiedBody({ email: 'race@example.com' }), `198.51.100.${i + 1}`, HOST, day2)),
      )
      assert.ok(sameEmail1.every((r) => r.status === 200))
      assert.equal(sendCalls().length, 12)

      await Promise.all(
        Array.from({ length: 3 }, (_, i) =>
          subscribe(env, verifiedBody({ email: 'race@example.com' }), `198.51.100.${i + 10}`, HOST, day3),
        ),
      )
      await Promise.all(
        Array.from({ length: 3 }, (_, i) =>
          subscribe(env, verifiedBody({ email: 'race@example.com' }), `198.51.100.${i + 20}`, HOST, day4),
        ),
      )
      assert.equal(sendCalls().length, 14)

      await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          subscribe(env, verifiedBody({ email: 'race@example.com' }), `198.51.100.${i + 30}`, HOST, day5),
        ),
      )
      assert.equal(sendCalls().length, 14, 'per-row cap of 3 per address holds under concurrent bursts')

      // Concurrent inbox variant burst on day 5 stops at 3 emails total.
      const variantBurst = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          subscribe(env, verifiedBody({ email: `flood.user+${i}@gmail.com` }), `203.0.113.${i + 1}`, HOST, day5),
        ),
      )
      assert.ok(variantBurst.every((r) => r.status === 200))
      assert.equal(sendCalls().length, 17, 'concurrent Gmail variant burst stops at 3 per day')
    } finally {
      restore()
      close()
    }
  }
})

test('GET /api/confirm shows POST button without mutating state; POST confirms, keeps token, sets resend_synced=1, and repeats show already subscribed', async () => {
  const { db, sqlite, getSubscriber, close } = sqliteDb()
  const rawToken = generateToken()
  const t0 = new Date('2026-12-20T10:00:00.000Z')
  sqlite
    .prepare(
      'INSERT INTO subscribers (email, created_at, status, source, confirm_token, token_expires, confirmed_at, confirm_sends, resend_synced) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)',
    )
    .run('ann@example.com', t0.toISOString(), 'pending', '', await sha256Hex(rawToken), new Date(t0.getTime() + CONFIRM_TTL_MS).toISOString(), null, 1, 0)

  const { calls, restore } = stubFetch((call) => {
    if (call.url === 'https://api.resend.com/contacts' && call.method === 'POST') {
      return Response.json({ object: 'contact', id: 'cnt_123' })
    }
    throw new Error(`Unexpected fetch: ${call.method} ${call.url}`)
  })

  try {
    const env = { DB: db, RESEND_API_KEY: 're_key', RESEND_AUDIENCE_ID: 'seg_abc' }

    const getRes = await confirmPage(env, rawToken, new Date('2026-12-20T10:30:00.000Z'))
    assert.equal(getRes.status, 200)
    assert.equal(getRes.headers.get('cache-control'), 'no-store')
    assert.equal(getRes.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(getRes.headers.get('x-robots-tag'), 'noindex')
    assert.ok(getRes.headers.get('content-security-policy')?.includes("form-action 'self'"))
    const getHtml = await getRes.text()
    assert.ok(getHtml.includes('method="post"'))
    assert.ok(getHtml.includes('action="/api/confirm"'))
    assert.ok(getHtml.includes('Confirm subscription'))
    assert.ok(getHtml.includes(`name="t" value="${rawToken}"`))
    assert.ok(!getHtml.includes('ann@example.com'), 'HTML must not display email')
    assert.equal(getSubscriber('ann@example.com')!.status, 'pending')
    assert.equal(calls.length, 0)

    const tConfirm = new Date('2026-12-20T11:00:00.000Z')
    const postRes = await confirmSubscription(env, rawToken, tConfirm)
    assert.equal(postRes.status, 200)
    const postHtml = await postRes.text()
    assert.ok(postHtml.includes("You&#39;re in"))
    assert.ok(!postHtml.includes('ann@example.com'))
    assert.ok(!postHtml.includes(rawToken))

    const row = getSubscriber('ann@example.com')!
    assert.equal(row.status, 'confirmed')
    assert.equal(row.confirmed_at, tConfirm.toISOString())
    assert.equal(row.confirm_token, await sha256Hex(rawToken))
    assert.equal(row.token_expires, null)
    assert.equal(row.confirm_sends, 0, 'confirming must reset confirm_sends so a later unsubscribe can resubscribe')
    assert.equal(row.resend_synced, 1)

    assert.equal(calls.length, 1)
    assert.deepEqual(JSON.parse(calls[0].body ?? '{}'), {
      email: 'ann@example.com',
      unsubscribed: false,
      segments: [{ id: 'seg_abc' }],
    })

    const secondPost = await confirmSubscription(env, rawToken, new Date('2026-12-20T11:05:00.000Z'))
    assert.equal(secondPost.status, 200)
    assert.ok((await secondPost.text()).includes("You&#39;re already subscribed"))
    assert.equal(calls.length, 1)

    const secondGet = await confirmPage(env, rawToken, new Date('2026-12-20T11:10:00.000Z'))
    assert.equal(secondGet.status, 200)
    assert.ok((await secondGet.text()).includes("You&#39;re already subscribed"))
    assert.equal(calls.length, 1)
  } finally {
    restore()
    close()
  }
})

test('confirm handles empty segment id, 409 resubscribe contact fallback, Resend 5xx (leaves resend_synced=0), expired, malformed, and unsubscribed rows', async () => {
  const seed = async (
    sqlite: DatabaseSync,
    email: string,
    status: string,
    tok: string,
    tokenExpires: string | null,
    confirmedAt: string | null,
    sends: number,
  ) => {
    sqlite
      .prepare(
        'INSERT INTO subscribers (email, created_at, status, source, confirm_token, token_expires, confirmed_at, confirm_sends, resend_synced) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0)',
      )
      .run(email, '2026-12-20T00:00:00.000Z', status, '', await sha256Hex(tok), tokenExpires, confirmedAt, sends)
  }

  // 1. Empty RESEND_AUDIENCE_ID skips Resend call and leaves resend_synced=0 for pre-send retry.
  {
    const { db, sqlite, getSubscriber, close } = sqliteDb()
    const tok = generateToken()
    await seed(sqlite, 'a@example.com', 'pending', tok, '2026-12-22T00:00:00.000Z', null, 1)
    const { calls, restore } = stubFetch(() => {
      throw new Error('should not call fetch')
    })
    try {
      const res = await confirmSubscription(
        { DB: db, RESEND_API_KEY: 're_key', RESEND_AUDIENCE_ID: '' },
        tok,
        new Date('2026-12-20T01:00:00.000Z'),
      )
      assert.equal(res.status, 200)
      assert.equal(getSubscriber('a@example.com')!.status, 'confirmed')
      assert.equal(getSubscriber('a@example.com')!.resend_synced, 0)
      assert.equal(calls.length, 0)
    } finally {
      restore()
      close()
    }
  }

  // 2. 409 existing (e.g. previously unsubscribed) contact triggers PATCH unsubscribed:false + POST segment and sets resend_synced=1.
  {
    const { db, sqlite, getSubscriber, close } = sqliteDb()
    const tok = generateToken()
    await seed(sqlite, 'b@example.com', 'pending', tok, '2026-12-22T00:00:00.000Z', null, 2)
    const { calls, restore } = stubFetch((call) => {
      if (call.method === 'POST' && call.url === 'https://api.resend.com/contacts') return new Response('{}', { status: 409 })
      if (call.method === 'PATCH' && call.url === 'https://api.resend.com/contacts/b%40example.com') return Response.json({ object: 'contact', id: 'c1' })
      if (call.method === 'POST' && call.url === 'https://api.resend.com/contacts/b%40example.com/segments/seg_1') return Response.json({ id: 'seg_1' })
      throw new Error(`Unexpected: ${call.method} ${call.url}`)
    })
    try {
      const res = await confirmSubscription(
        { DB: db, RESEND_API_KEY: 're_key', RESEND_AUDIENCE_ID: 'seg_1' },
        tok,
        new Date('2026-12-20T01:00:00.000Z'),
      )
      assert.equal(res.status, 200)
      assert.equal(getSubscriber('b@example.com')!.resend_synced, 1)
      assert.equal(calls.length, 3)
      assert.deepEqual(JSON.parse(calls[1].body ?? '{}'), { unsubscribed: false })
    } finally {
      restore()
      close()
    }
  }

  // 3. Resend 500 during contact sync still returns 200, leaves resend_synced=0 for pre-send retry, logs count only.
  {
    const { db, sqlite, getSubscriber, close } = sqliteDb()
    const tok = generateToken()
    await seed(sqlite, 'c@example.com', 'pending', tok, '2026-12-22T00:00:00.000Z', null, 1)
    const { restore: restoreFetch } = stubFetch(() => new Response('upstream err c@example.com', { status: 500 }))
    const { warnings, restore: restoreWarn } = captureConsole()
    try {
      const res = await confirmSubscription(
        { DB: db, RESEND_API_KEY: 're_key', RESEND_AUDIENCE_ID: 'seg_1' },
        tok,
        new Date('2026-12-20T01:00:00.000Z'),
      )
      assert.equal(res.status, 200)
      assert.equal(getSubscriber('c@example.com')!.status, 'confirmed')
      assert.equal(getSubscriber('c@example.com')!.resend_synced, 0)
      assert.equal(warnings.length, 1)
      assert.ok(!warnings[0].includes('c@example.com'))
      assert.ok(!warnings[0].includes('re_key'))
    } finally {
      restoreWarn()
      restoreFetch()
      close()
    }
  }

  // 4. Expired token returns 400 and leaves row pending.
  {
    const { db, sqlite, getSubscriber, close } = sqliteDb()
    const tok = generateToken()
    await seed(sqlite, 'd@example.com', 'pending', tok, '2026-12-20T00:00:00.000Z', null, 1)
    try {
      assert.equal((await confirmPage({ DB: db }, tok, new Date('2026-12-20T00:00:01.000Z'))).status, 400)
      assert.equal((await confirmSubscription({ DB: db }, tok, new Date('2026-12-20T00:00:01.000Z'))).status, 400)
      assert.equal(getSubscriber('d@example.com')!.status, 'pending')
    } finally {
      close()
    }
  }

  // 5. Malformed token rejected before querying D1.
  {
    const { db, getQueryCount, close } = sqliteDb()
    try {
      assert.equal((await confirmPage({ DB: db }, 'not-a-valid-token')).status, 400)
      assert.equal((await confirmSubscription({ DB: db }, 'not-a-valid-token')).status, 400)
      assert.equal(getQueryCount(), 0)
    } finally {
      close()
    }
  }

  // 6. Old confirm token belonging to an unsubscribed row cannot re-confirm without fresh signup.
  {
    const { db, sqlite, getSubscriber, close } = sqliteDb()
    const tok = generateToken()
    await seed(sqlite, 'u@example.com', 'unsubscribed', tok, null, '2026-12-10T01:00:00.000Z', 1)
    try {
      assert.equal((await confirmPage({ DB: db }, tok, new Date('2026-12-20T02:00:00.000Z'))).status, 400)
      assert.equal((await confirmSubscription({ DB: db }, tok, new Date('2026-12-20T02:00:00.000Z'))).status, 400)
      assert.equal(getSubscriber('u@example.com')!.status, 'unsubscribed')
    } finally {
      close()
    }
  }
})

test('rejects invalid email and malformed JSON without consuming D1 limits', async () => {
  const { db, allSubscribers, allLimits, close } = sqliteDb()
  try {
    const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' }
    assert.deepEqual(await subscribe(env, body({ email: 'nope' }), '198.51.100.1', HOST), { status: 400, body: { error: 'invalid_email' } })
    assert.deepEqual(await subscribe(env, '{', '198.51.100.1', HOST), { status: 400, body: { error: 'bad_request' } })
    assert.deepEqual(await subscribe(env, 'null', '198.51.100.1', HOST), { status: 400, body: { error: 'bad_request' } })
    assert.equal(allSubscribers().length, 0)
    assert.equal(allLimits().length, 0)
  } finally {
    close()
  }
})

test('routes: /api/subscribe passes url.hostname, uses cf-connecting-ip (never x-forwarded-for), /api/confirm GET+POST, and removed /api/unsubscribe (404)', async () => {
  const { db, sqlite, getSubscriber, close } = sqliteDb()
  const rawToken = generateToken()
  sqlite
    .prepare(
      'INSERT INTO subscribers (email, created_at, status, source, confirm_token, token_expires, confirmed_at, confirm_sends, resend_synced) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0)',
    )
    .run('ann@example.com', new Date().toISOString(), 'pending', '', await sha256Hex(rawToken), new Date(Date.now() + CONFIRM_TTL_MS).toISOString(), null, 1)

  const { restore } = defaultFetch()

  try {
    const env = { DB: db, RESEND_API_KEY: 're_key', TURNSTILE_SECRET: 'ts_sec' } as never
    const pending: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as never
    const call = (path: string, init: RequestInit) =>
      worker.fetch(new Request(`https://gitofanton.com${path}`, init) as never, env, ctx)

    // /api/subscribe basic guards
    assert.equal((await call('/api/subscribe', { method: 'GET' })).status, 405)
    assert.equal((await call('/api/subscribe', { method: 'POST', body: body() })).status, 403)
    assert.equal((await call('/api/subscribe', { method: 'POST', body: body(), headers: { origin: 'https://evil.example' } })).status, 403)
    assert.equal((await call('/api/subscribe', { method: 'POST', body: 'x'.repeat(5000), headers: { origin: 'https://gitofanton.com' } })).status, 413)

    // Spoofing x-forwarded-for cannot bypass cf-connecting-ip unverified (3) or verified (10) per-network caps
    for (let i = 1; i <= 3; i++) {
      const r = await call('/api/subscribe', {
        method: 'POST',
        headers: {
          origin: 'https://gitofanton.com',
          'cf-connecting-ip': '198.51.100.88',
          'x-forwarded-for': `203.0.113.${i}`,
        },
        body: body({ email: `spoof_u${i}@example.com` }),
      })
      assert.equal(r.status, 200, `unverified attempt ${i}`)
    }
    const r4Unv = await call('/api/subscribe', {
      method: 'POST',
      headers: {
        origin: 'https://gitofanton.com',
        'cf-connecting-ip': '198.51.100.88',
        'x-forwarded-for': '203.0.113.99',
      },
      body: body({ email: 'spoof_u4@example.com' }),
    })
    assert.equal(r4Unv.status, 403)
    assert.deepEqual(await r4Unv.json(), { error: 'verify_needed' })

    // 5 more verified signups reach 8 total, then 9th gets 429 too_many
    for (let i = 4; i <= 8; i++) {
      const r = await call('/api/subscribe', {
        method: 'POST',
        headers: {
          origin: 'https://gitofanton.com',
          'cf-connecting-ip': '198.51.100.88',
          'x-forwarded-for': `203.0.113.${i}`,
        },
        body: verifiedBody({ email: `spoof_v${i}@example.com` }),
      })
      assert.equal(r.status, 200, `verified attempt ${i}`)
    }
    const r9 = await call('/api/subscribe', {
      method: 'POST',
      headers: {
        origin: 'https://gitofanton.com',
        'cf-connecting-ip': '198.51.100.88',
        'x-forwarded-for': '203.0.113.100',
      },
      body: verifiedBody({ email: 'spoof9@example.com' }),
    })
    assert.equal(r9.status, 429)
    assert.deepEqual(await r9.json(), { error: 'too_many' })
    await Promise.all(pending)

    // /api/confirm: GET shows button (no mutation), POST form body confirms, PUT 405, oversized 413
    assert.equal((await call('/api/confirm', { method: 'PUT' })).status, 405)
    assert.equal((await call('/api/confirm?t=invalid', { method: 'GET' })).status, 400)
    assert.equal((await call('/api/confirm', { method: 'POST', body: 'x'.repeat(2048) })).status, 413)
    const getRes = await call(`/api/confirm?t=${rawToken}`, { method: 'GET' })
    assert.equal(getRes.status, 200)
    assert.ok((await getRes.text()).includes('Confirm subscription'))
    assert.equal(getSubscriber('ann@example.com')!.status, 'pending')

    const postRes = await call('/api/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `t=${encodeURIComponent(rawToken)}`,
    })
    assert.equal(postRes.status, 200)
    assert.ok((await postRes.text()).includes("You&#39;re in"))
    assert.equal(getSubscriber('ann@example.com')!.status, 'confirmed')

    // /api/unsubscribe was removed in favor of Resend broadcast unsubscribe.
    assert.equal((await call(`/api/unsubscribe?t=${rawToken}`, { method: 'GET' })).status, 404)
    assert.equal((await call(`/api/unsubscribe?t=${rawToken}`, { method: 'POST', body: 'List-Unsubscribe=One-Click' })).status, 404)
  } finally {
    restore()
    close()
  }
})
