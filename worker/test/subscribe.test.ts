// Phase 3.4 + Phase 6 step 6: signup, double opt-in confirmation (GET button + POST confirm),
// ctx.waitUntil timing protection, lifetime send cap, resubscribe, resend_synced, and removed /api/unsubscribe.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.ts'
import {
  CONFIRM_TTL_MS,
  FROM_ADDRESS,
  MAX_CONFIRM_SENDS,
  REPLY_TO_ADDRESS,
  RESEND_COOLDOWN_MS,
  confirmPage,
  confirmSubscription,
  generateToken,
  isValidToken,
  normalizeEmail,
  sha256Hex,
  subscribe,
} from '../src/subscribe.ts'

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

function fakeDb() {
  const rows = new Map<string, SubRow>()
  let queryCount = 0
  const db = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        run: async () => {
          queryCount++
          if (sql.startsWith('INSERT INTO subscribers')) {
            const email = String(args[0])
            if (!rows.has(email)) {
              rows.set(email, {
                email,
                created_at: String(args[1]),
                status: String(args[2]),
                source: String(args[3]),
                confirm_token: null,
                token_expires: null,
                confirmed_at: null,
                confirm_sends: 0,
                resend_synced: 0,
              })
              return { success: true, meta: { changes: 1 } }
            }
            return { success: true, meta: { changes: 0 } }
          }
          if (sql.startsWith("UPDATE subscribers SET status = 'pending', confirm_token = ?1, token_expires = ?2")) {
            const [tokenHash, expiresAt, email, maxSends, cutoff] = args as [string, string, string, number, string]
            const row = rows.get(email)
            if (
              row &&
              (row.status === 'pending' || row.status === 'unsubscribed') &&
              row.confirm_sends < maxSends &&
              (row.token_expires === null || row.token_expires <= cutoff)
            ) {
              row.status = 'pending'
              row.confirm_token = tokenHash
              row.token_expires = expiresAt
              row.confirm_sends += 1
              row.resend_synced = 0
              return { success: true, meta: { changes: 1 } }
            }
            return { success: true, meta: { changes: 0 } }
          }
          if (sql.startsWith("UPDATE subscribers SET status = 'confirmed'")) {
            const [nowIso, email, tokenHash] = args as [string, string, string]
            const row = rows.get(email)
            if (
              row &&
              row.status === 'pending' &&
              row.confirm_token === tokenHash &&
              row.token_expires !== null &&
              row.token_expires > nowIso
            ) {
              row.status = 'confirmed'
              row.confirmed_at = row.confirmed_at ?? nowIso
              row.token_expires = null
              row.resend_synced = 0
              return { success: true, meta: { changes: 1 } }
            }
            return { success: true, meta: { changes: 0 } }
          }
          if (sql.startsWith('UPDATE subscribers SET resend_synced = 1')) {
            const [email] = args as [string]
            const row = rows.get(email)
            if (row && row.status === 'confirmed') {
              row.resend_synced = 1
              return { success: true, meta: { changes: 1 } }
            }
            return { success: true, meta: { changes: 0 } }
          }
          throw new Error(`Unhandled SQL run: ${sql}`)
        },
        first: async <T>() => {
          queryCount++
          if (sql.includes('WHERE confirm_token = ?1')) {
            const hash = String(args[0])
            for (const row of rows.values()) {
              if (row.confirm_token === hash) return { ...row } as unknown as T
            }
            return null
          }
          if (sql.includes('WHERE email = ?1')) {
            const row = rows.get(String(args[0]))
            return (row ? { ...row } : null) as unknown as T
          }
          throw new Error(`Unhandled SQL first: ${sql}`)
        },
      }),
    }),
  }
  return { db: db as unknown as D1Database, rows, getQueryCount: () => queryCount }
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
  return { calls, restore: () => void (globalThis.fetch = real) }
}

function captureConsoleWarnings() {
  const real = console.warn
  const messages: string[] = []
  console.warn = (...args: unknown[]) => {
    messages.push(args.map((a) => String(a)).join(' '))
  }
  return { messages, restore: () => void (console.warn = real) }
}

const goodTurnstile = { success: true, action: 'subscribe', hostname: 'gitofanton.com' }
const body = (o: Record<string, unknown>) => JSON.stringify({ email: 'Ann@Example.com ', source: '/repo/a/b/', token: 't', ...o })

test('normalizeEmail and token helpers', async () => {
  assert.equal(normalizeEmail(' Ann@Example.COM '), 'ann@example.com')
  for (const bad of ['', 'ann', 'ann@', '@x.com', 'a b@x.com', 'ann@x', 'ann@-x.com', `${'a'.repeat(65)}@x.com`, 42, null]) {
    assert.equal(normalizeEmail(bad), null, String(bad))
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

test('subscribe without RESEND_API_KEY stores pending and skips sending without incrementing confirm_sends', async () => {
  const { db, rows } = fakeDb()
  const { calls, restore } = stubFetch((call) => {
    if (call.url.includes('siteverify')) return Response.json(goodTurnstile)
    throw new Error(`Unexpected fetch to ${call.url}`)
  })
  try {
    const env = { DB: db, TURNSTILE_SECRET: 's' }
    const t0 = new Date('2026-12-20T00:00:00Z')
    const a = await subscribe(env, body({}), '198.51.100.1', 'gitofanton.com', t0)
    const b = await subscribe(env, body({ source: '' }), '198.51.100.1', 'gitofanton.com', t0)
    assert.deepEqual(a, b)
    assert.deepEqual(a, { status: 200, body: { ok: true } })
    assert.equal(rows.size, 1)
    assert.deepEqual(rows.get('ann@example.com'), {
      email: 'ann@example.com',
      created_at: '2026-12-20T00:00:00.000Z',
      status: 'pending',
      source: 'repo/a/b',
      confirm_token: null,
      token_expires: null,
      confirmed_at: null,
      confirm_sends: 0,
      resend_synced: 0,
    })
    assert.equal(calls.length, 2)
    assert.equal(new URLSearchParams(calls[0].body ?? '').get('remoteip'), '198.51.100.1')
  } finally {
    restore()
  }
})

test('subscribe sends confirmation via ctx.waitUntil without blocking response (timing oracle fix)', async () => {
  const { db, rows } = fakeDb()
  let resolveResend!: () => void
  const resendGate = new Promise<void>((resolve) => {
    resolveResend = resolve
  })
  let resendFinished = false
  const { calls, restore } = stubFetch(async (call) => {
    if (call.url.includes('siteverify')) return Response.json(goodTurnstile)
    if (call.url === 'https://api.resend.com/emails') {
      await resendGate
      resendFinished = true
      return Response.json({ id: 'msg_async' })
    }
    throw new Error(`Unexpected fetch: ${call.url}`)
  })
  const pending: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) }
  try {
    const env = { DB: db, TURNSTILE_SECRET: 'ts', RESEND_API_KEY: 're_key' }
    const res = await subscribe(env, body({}), '198.51.100.1', 'gitofanton.com', new Date('2026-12-20T10:00:00Z'), ctx)
    assert.deepEqual(res, { status: 200, body: { ok: true } })
    assert.equal(pending.length, 1, 'send must be scheduled via ctx.waitUntil')
    assert.equal(resendFinished, false, 'subscribe must return before Resend request finishes')
    assert.equal(rows.get('ann@example.com')!.confirm_sends, 1)

    resolveResend()
    await Promise.all(pending)
    assert.equal(resendFinished, true)
    assert.equal(calls.filter((c) => c.url === 'https://api.resend.com/emails').length, 1)
  } finally {
    restore()
  }
})

test('subscribe enforces 10-min cooldown, allows unsubscribed resubscribe, ignores confirmed, and enforces 5-send lifetime cap', async () => {
  const { db, rows } = fakeDb()
  const { calls, restore } = stubFetch((call) => {
    if (call.url.includes('siteverify')) return Response.json(goodTurnstile)
    if (call.url === 'https://api.resend.com/emails') return Response.json({ id: 'msg_1' })
    throw new Error(`Unexpected fetch to ${call.url}`)
  })
  try {
    const env = { DB: db, TURNSTILE_SECRET: 'ts_secret', RESEND_API_KEY: 're_secret' }
    const t0 = new Date('2026-12-20T10:00:00.000Z')

    // 1. Initial signup (send #1).
    const r1 = await subscribe(env, body({}), '198.51.100.1', 'gitofanton.com', t0)
    assert.deepEqual(r1, { status: 200, body: { ok: true } })
    const emailCalls1 = calls.filter((c) => c.url === 'https://api.resend.com/emails')
    assert.equal(emailCalls1.length, 1)
    assert.equal(emailCalls1[0].headers['authorization'], 'Bearer re_secret')
    const payload1 = JSON.parse(emailCalls1[0].body ?? '{}') as {
      from: string
      to: string[]
      reply_to: string[]
      html: string
      text: string
    }
    assert.equal(payload1.from, FROM_ADDRESS)
    assert.deepEqual(payload1.to, ['ann@example.com'])
    assert.deepEqual(payload1.reply_to, [REPLY_TO_ADDRESS])
    const linkMatch1 = payload1.text.match(/https:\/\/gitofanton\.com\/api\/confirm\?t=([A-Za-z0-9_-]{43})/)
    assert.ok(linkMatch1)
    assert.ok(payload1.html.includes(linkMatch1[0]))

    const row1 = rows.get('ann@example.com')!
    assert.equal(row1.status, 'pending')
    assert.equal(row1.confirm_sends, 1)
    assert.equal(row1.confirm_token, await sha256Hex(linkMatch1[1]))
    assert.equal(row1.token_expires, new Date(t0.getTime() + CONFIRM_TTL_MS).toISOString())

    // 2. Retry 5 minutes later: throttled (no resend, same token, send count stays 1).
    const r2 = await subscribe(env, body({}), '198.51.100.1', 'gitofanton.com', new Date(t0.getTime() + 5 * 60_000))
    assert.deepEqual(r2, { status: 200, body: { ok: true } })
    assert.equal(calls.filter((c) => c.url === 'https://api.resend.com/emails').length, 1)
    assert.equal(rows.get('ann@example.com')!.confirm_sends, 1)

    // 3. Retry 10 minutes later: allowed (send #2), rotates token.
    const t10m = new Date(t0.getTime() + RESEND_COOLDOWN_MS)
    await subscribe(env, body({}), '198.51.100.1', 'gitofanton.com', t10m)
    const emailCalls2 = calls.filter((c) => c.url === 'https://api.resend.com/emails')
    assert.equal(emailCalls2.length, 2)
    assert.equal(rows.get('ann@example.com')!.confirm_sends, 2)

    // 4. Confirmed subscriber: no email sent, same 200 { ok: true }.
    const row = rows.get('ann@example.com')!
    row.status = 'confirmed'
    row.token_expires = null
    row.resend_synced = 1
    const rConfirmed = await subscribe(env, body({}), '198.51.100.1', 'gitofanton.com', new Date(t10m.getTime() + 60 * 60_000))
    assert.deepEqual(rConfirmed, { status: 200, body: { ok: true } })
    assert.equal(calls.filter((c) => c.url === 'https://api.resend.com/emails').length, 2)
    assert.equal(row.status, 'confirmed')

    // 5. Unsubscribed subscriber: starts fresh double opt-in (send #3), sets pending + resend_synced=0.
    row.status = 'unsubscribed'
    row.token_expires = null
    row.resend_synced = 0
    const tResub = new Date(t10m.getTime() + 120 * 60_000)
    const rUnsub = await subscribe(env, body({}), '198.51.100.1', 'gitofanton.com', tResub)
    assert.deepEqual(rUnsub, { status: 200, body: { ok: true } })
    assert.equal(row.status, 'pending')
    assert.equal(row.confirm_sends, 3)
    assert.equal(row.resend_synced, 0)
    assert.equal(calls.filter((c) => c.url === 'https://api.resend.com/emails').length, 3)

    // 6. Send #4 and #5 succeed; send #6 is blocked by lifetime cap of MAX_CONFIRM_SENDS (5).
    for (let i = 4; i <= MAX_CONFIRM_SENDS + 2; i++) {
      await subscribe(env, body({}), '198.51.100.1', 'gitofanton.com', new Date(tResub.getTime() + i * 20 * 60_000))
    }
    assert.equal(MAX_CONFIRM_SENDS, 5)
    assert.equal(row.confirm_sends, 5)
    assert.equal(calls.filter((c) => c.url === 'https://api.resend.com/emails').length, 5)
  } finally {
    restore()
  }
})

test('subscribe on Resend 429/5xx or network error keeps pending, logs count only (no PII/secrets), still 200', async () => {
  for (const mode of ['429', '500', 'throw'] as const) {
    const { db, rows } = fakeDb()
    const { restore: restoreFetch } = stubFetch((call) => {
      if (call.url.includes('siteverify')) return Response.json(goodTurnstile)
      if (mode === 'throw') throw new Error('network error for ann@example.com re_secret')
      return new Response(JSON.stringify({ message: 'Rate limited for ann@example.com' }), { status: Number(mode) })
    })
    const { messages, restore: restoreWarn } = captureConsoleWarnings()
    try {
      const env = { DB: db, TURNSTILE_SECRET: 's', RESEND_API_KEY: 're_secret_123' }
      const res = await subscribe(env, body({}), null, 'gitofanton.com', new Date('2026-12-20T12:00:00Z'))
      assert.deepEqual(res, { status: 200, body: { ok: true } })
      assert.equal(rows.get('ann@example.com')?.status, 'pending')
      assert.equal(messages.length, 1)
      const logged = JSON.parse(messages[0]) as { event: string; op: string; status: number; count: number }
      assert.equal(logged.event, 'resend_error')
      assert.equal(logged.op, 'confirm_email')
      assert.equal(logged.count, 1)
      assert.equal(logged.status, mode === 'throw' ? 0 : Number(mode))
      assert.ok(!messages[0].includes('ann@example.com'), 'must never log email')
      assert.ok(!messages[0].includes('re_secret'), 'must never log API key')
    } finally {
      restoreWarn()
      restoreFetch()
    }
  }
})

test('GET /api/confirm shows POST button without mutating state; POST confirms, keeps token, sets resend_synced=1, and repeats show already subscribed', async () => {
  const { db, rows } = fakeDb()
  const rawToken = generateToken()
  const t0 = new Date('2026-12-20T10:00:00.000Z')
  rows.set('ann@example.com', {
    email: 'ann@example.com',
    created_at: t0.toISOString(),
    status: 'pending',
    source: '',
    confirm_token: await sha256Hex(rawToken),
    token_expires: new Date(t0.getTime() + CONFIRM_TTL_MS).toISOString(),
    confirmed_at: null,
    confirm_sends: 1,
    resend_synced: 0,
  })

  const { calls, restore } = stubFetch((call) => {
    if (call.url === 'https://api.resend.com/contacts' && call.method === 'POST') {
      return Response.json({ object: 'contact', id: 'cnt_123' })
    }
    throw new Error(`Unexpected fetch: ${call.method} ${call.url}`)
  })

  try {
    const env = { DB: db, RESEND_API_KEY: 're_key', RESEND_AUDIENCE_ID: 'seg_abc' }

    // 1. GET renders confirmation form page; does NOT confirm or call Resend (scanner-safe).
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
    assert.equal(rows.get('ann@example.com')!.status, 'pending')
    assert.equal(calls.length, 0)

    // 2. POST confirms, preserves confirm_token, clears token_expires, syncs Resend, sets resend_synced=1.
    const tConfirm = new Date('2026-12-20T11:00:00.000Z')
    const postRes = await confirmSubscription(env, rawToken, tConfirm)
    assert.equal(postRes.status, 200)
    const postHtml = await postRes.text()
    assert.ok(postHtml.includes("You&#39;re in"))
    assert.ok(!postHtml.includes('ann@example.com'))
    assert.ok(!postHtml.includes(rawToken))

    const row = rows.get('ann@example.com')!
    assert.equal(row.status, 'confirmed')
    assert.equal(row.confirmed_at, tConfirm.toISOString())
    assert.equal(row.confirm_token, await sha256Hex(rawToken))
    assert.equal(row.token_expires, null)
    assert.equal(row.resend_synced, 1)

    assert.equal(calls.length, 1)
    assert.deepEqual(JSON.parse(calls[0].body ?? '{}'), {
      email: 'ann@example.com',
      unsubscribed: false,
      segments: [{ id: 'seg_abc' }],
    })

    // 3. Second POST with the same token returns 200 "You're already subscribed", never 400.
    const secondPost = await confirmSubscription(env, rawToken, new Date('2026-12-20T11:05:00.000Z'))
    assert.equal(secondPost.status, 200)
    assert.ok((await secondPost.text()).includes("You&#39;re already subscribed"))
    assert.equal(calls.length, 1)

    // 4. Second GET with the same token also returns 200 "You're already subscribed".
    const secondGet = await confirmPage(env, rawToken, new Date('2026-12-20T11:10:00.000Z'))
    assert.equal(secondGet.status, 200)
    assert.ok((await secondGet.text()).includes("You&#39;re already subscribed"))
    assert.equal(calls.length, 1)
  } finally {
    restore()
  }
})

test('confirm handles empty segment id, 409 resubscribe contact fallback, Resend 5xx (leaves resend_synced=0), expired, malformed, and unsubscribed rows', async () => {
  // 1. Empty RESEND_AUDIENCE_ID skips Resend call and leaves resend_synced=0 for pre-send retry.
  {
    const { db, rows } = fakeDb()
    const tok = generateToken()
    rows.set('a@example.com', {
      email: 'a@example.com',
      created_at: '2026-12-20T00:00:00.000Z',
      status: 'pending',
      source: '',
      confirm_token: await sha256Hex(tok),
      token_expires: '2026-12-22T00:00:00.000Z',
      confirmed_at: null,
      confirm_sends: 1,
      resend_synced: 0,
    })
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
      assert.equal(rows.get('a@example.com')!.status, 'confirmed')
      assert.equal(rows.get('a@example.com')!.resend_synced, 0)
      assert.equal(calls.length, 0)
    } finally {
      restore()
    }
  }

  // 2. 409 existing (e.g. previously unsubscribed) contact triggers PATCH unsubscribed:false + POST segment and sets resend_synced=1.
  {
    const { db, rows } = fakeDb()
    const tok = generateToken()
    rows.set('b@example.com', {
      email: 'b@example.com',
      created_at: '2026-12-20T00:00:00.000Z',
      status: 'pending',
      source: '',
      confirm_token: await sha256Hex(tok),
      token_expires: '2026-12-22T00:00:00.000Z',
      confirmed_at: null,
      confirm_sends: 2,
      resend_synced: 0,
    })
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
      assert.equal(rows.get('b@example.com')!.resend_synced, 1)
      assert.equal(calls.length, 3)
      assert.deepEqual(JSON.parse(calls[1].body ?? '{}'), { unsubscribed: false })
    } finally {
      restore()
    }
  }

  // 3. Resend 500 during contact sync still returns 200, leaves resend_synced=0 for pre-send retry, logs count only.
  {
    const { db, rows } = fakeDb()
    const tok = generateToken()
    rows.set('c@example.com', {
      email: 'c@example.com',
      created_at: '2026-12-20T00:00:00.000Z',
      status: 'pending',
      source: '',
      confirm_token: await sha256Hex(tok),
      token_expires: '2026-12-22T00:00:00.000Z',
      confirmed_at: null,
      confirm_sends: 1,
      resend_synced: 0,
    })
    const { restore: restoreFetch } = stubFetch(() => new Response('upstream err c@example.com', { status: 500 }))
    const { messages, restore: restoreWarn } = captureConsoleWarnings()
    try {
      const res = await confirmSubscription(
        { DB: db, RESEND_API_KEY: 're_key', RESEND_AUDIENCE_ID: 'seg_1' },
        tok,
        new Date('2026-12-20T01:00:00.000Z'),
      )
      assert.equal(res.status, 200)
      assert.equal(rows.get('c@example.com')!.status, 'confirmed')
      assert.equal(rows.get('c@example.com')!.resend_synced, 0)
      assert.equal(messages.length, 1)
      assert.ok(!messages[0].includes('c@example.com'))
      assert.ok(!messages[0].includes('re_key'))
    } finally {
      restoreWarn()
      restoreFetch()
    }
  }

  // 4. Expired token returns 400 and leaves row pending.
  {
    const { db, rows } = fakeDb()
    const tok = generateToken()
    rows.set('d@example.com', {
      email: 'd@example.com',
      created_at: '2026-12-18T00:00:00.000Z',
      status: 'pending',
      source: '',
      confirm_token: await sha256Hex(tok),
      token_expires: '2026-12-20T00:00:00.000Z',
      confirmed_at: null,
      confirm_sends: 1,
      resend_synced: 0,
    })
    assert.equal((await confirmPage({ DB: db }, tok, new Date('2026-12-20T00:00:01.000Z'))).status, 400)
    assert.equal((await confirmSubscription({ DB: db }, tok, new Date('2026-12-20T00:00:01.000Z'))).status, 400)
    assert.equal(rows.get('d@example.com')!.status, 'pending')
  }

  // 5. Malformed token rejected before querying D1.
  {
    const { db, getQueryCount } = fakeDb()
    assert.equal((await confirmPage({ DB: db }, 'not-a-valid-token')).status, 400)
    assert.equal((await confirmSubscription({ DB: db }, 'not-a-valid-token')).status, 400)
    assert.equal(getQueryCount(), 0)
  }

  // 6. Old confirm token belonging to an unsubscribed row cannot re-confirm without fresh signup.
  {
    const { db, rows } = fakeDb()
    const tok = generateToken()
    rows.set('u@example.com', {
      email: 'u@example.com',
      created_at: '2026-12-10T00:00:00.000Z',
      status: 'unsubscribed',
      source: '',
      confirm_token: await sha256Hex(tok),
      token_expires: null,
      confirmed_at: '2026-12-10T01:00:00.000Z',
      confirm_sends: 1,
      resend_synced: 0,
    })
    assert.equal((await confirmPage({ DB: db }, tok, new Date('2026-12-20T02:00:00.000Z'))).status, 400)
    assert.equal((await confirmSubscription({ DB: db }, tok, new Date('2026-12-20T02:00:00.000Z'))).status, 400)
    assert.equal(rows.get('u@example.com')!.status, 'unsubscribed')
  }
})

test('rejects failed, wrong-action or wrong-host challenges and bad input', async () => {
  const { db, rows } = fakeDb()
  const env = { DB: db, TURNSTILE_SECRET: 's' }
  for (const reply of [{ success: false }, { ...goodTurnstile, action: 'login' }, { ...goodTurnstile, hostname: 'evil.example' }]) {
    const { restore } = stubFetch(() => Response.json(reply))
    try {
      assert.equal((await subscribe(env, body({}), null, 'gitofanton.com')).status, 403)
    } finally {
      restore()
    }
  }
  assert.equal((await subscribe(env, body({ token: '' }), null, 'gitofanton.com')).status, 403)
  assert.equal((await subscribe(env, body({ email: 'nope' }), null, 'gitofanton.com')).status, 400)
  assert.equal((await subscribe(env, '{', null, 'gitofanton.com')).status, 400)
  assert.equal(rows.size, 0)
})

test('503 until the secret and database are configured', async () => {
  assert.equal((await subscribe({}, body({}), null, 'gitofanton.com')).status, 503)
  assert.equal((await confirmPage({}, generateToken())).status, 503)
  assert.equal((await confirmSubscription({}, generateToken())).status, 503)
})

test('routes: /api/subscribe, /api/confirm GET+POST, and removed /api/unsubscribe (404)', async () => {
  const { db, rows } = fakeDb()
  const rawToken = generateToken()
  rows.set('ann@example.com', {
    email: 'ann@example.com',
    created_at: new Date().toISOString(),
    status: 'pending',
    source: '',
    confirm_token: await sha256Hex(rawToken),
    token_expires: new Date(Date.now() + CONFIRM_TTL_MS).toISOString(),
    confirmed_at: null,
    confirm_sends: 1,
    resend_synced: 0,
  })
  const env = { DB: db, TURNSTILE_SECRET: 's' } as never
  const ctx = { waitUntil() {}, passThroughOnException() {} } as never
  const call = (path: string, init: RequestInit) =>
    worker.fetch(new Request(`https://gitofanton.com${path}`, init) as never, env, ctx)

  // /api/subscribe
  assert.equal((await call('/api/subscribe', { method: 'GET' })).status, 405)
  assert.equal((await call('/api/subscribe', { method: 'POST', body: body({}) })).status, 403)
  assert.equal((await call('/api/subscribe', { method: 'POST', body: body({}), headers: { origin: 'https://evil.example' } })).status, 403)
  assert.equal((await call('/api/subscribe', { method: 'POST', body: 'x'.repeat(5000), headers: { origin: 'https://gitofanton.com' } })).status, 413)

  // /api/confirm: GET shows button (no mutation), POST form body confirms, PUT 405, oversized 413
  assert.equal((await call('/api/confirm', { method: 'PUT' })).status, 405)
  assert.equal((await call('/api/confirm?t=invalid', { method: 'GET' })).status, 400)
  assert.equal((await call('/api/confirm', { method: 'POST', body: 'x'.repeat(2048) })).status, 413)
  const getRes = await call(`/api/confirm?t=${rawToken}`, { method: 'GET' })
  assert.equal(getRes.status, 200)
  assert.ok((await getRes.text()).includes('Confirm subscription'))
  assert.equal(rows.get('ann@example.com')!.status, 'pending')

  const postRes = await call('/api/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `t=${encodeURIComponent(rawToken)}`,
  })
  assert.equal(postRes.status, 200)
  assert.ok((await postRes.text()).includes("You&#39;re in"))
  assert.equal(rows.get('ann@example.com')!.status, 'confirmed')

  // /api/unsubscribe was removed in favor of Resend broadcast unsubscribe.
  assert.equal((await call(`/api/unsubscribe?t=${rawToken}`, { method: 'GET' })).status, 404)
  assert.equal((await call(`/api/unsubscribe?t=${rawToken}`, { method: 'POST', body: 'List-Unsubscribe=One-Click' })).status, 404)
})
