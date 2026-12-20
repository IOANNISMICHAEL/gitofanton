// Phase 3.4 signup endpoint: validation, Turnstile check, same reply for repeat signups, same-site only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.ts'
import { normalizeEmail, subscribe } from '../src/subscribe.ts'

function fakeDb() {
  const rows = new Map<string, unknown[]>()
  const db = {
    prepare: (sql: string) => ({
      bind: (...args: unknown[]) => ({
        run: async () => {
          assert.match(sql, /ON CONFLICT\(email\) DO NOTHING/)
          if (!rows.has(String(args[0]))) rows.set(String(args[0]), args)
          return { success: true }
        },
      }),
    }),
  }
  return { db: db as unknown as D1Database, rows }
}

function stubSiteverify(reply: Record<string, unknown>, seen: URLSearchParams[] = []) {
  const real = globalThis.fetch
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    seen.push(new URLSearchParams(String(init?.body)))
    return Response.json(reply)
  }) as typeof fetch
  return () => void (globalThis.fetch = real)
}

const good = { success: true, action: 'subscribe', hostname: 'gitofanton.com' }
const body = (o: Record<string, unknown>) => JSON.stringify({ email: 'Ann@Example.com ', source: '/repo/a/b/', token: 't', ...o })

test('normalizeEmail', () => {
  assert.equal(normalizeEmail(' Ann@Example.COM '), 'ann@example.com')
  for (const bad of ['', 'ann', 'ann@', '@x.com', 'a b@x.com', 'ann@x', 'ann@-x.com', `${'a'.repeat(65)}@x.com`, 42, null]) {
    assert.equal(normalizeEmail(bad), null, String(bad))
  }
})

test('stores a valid signup once; a repeat gets the same reply', async () => {
  const { db, rows } = fakeDb()
  const seen: URLSearchParams[] = []
  const restore = stubSiteverify(good, seen)
  try {
    const env = { DB: db, TURNSTILE_SECRET: 's' }
    const a = await subscribe(env, body({}), '198.51.100.1', 'gitofanton.com', new Date('2026-12-20T00:00:00Z'))
    const b = await subscribe(env, body({ source: '' }), '198.51.100.1', 'gitofanton.com')
    assert.deepEqual(a, b)
    assert.deepEqual(a, { status: 200, body: { ok: true } })
    assert.deepEqual([...rows.values()], [['ann@example.com', '2026-12-20T00:00:00.000Z', 'pending', 'repo/a/b']])
    assert.equal(seen[0].get('secret'), 's')
    assert.equal(seen[0].get('remoteip'), '198.51.100.1')
  } finally {
    restore()
  }
})

test('rejects failed, wrong-action or wrong-host challenges and bad input', async () => {
  const { db, rows } = fakeDb()
  const env = { DB: db, TURNSTILE_SECRET: 's' }
  for (const reply of [{ success: false }, { ...good, action: 'login' }, { ...good, hostname: 'evil.example' }]) {
    const restore = stubSiteverify(reply)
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
})

test('route: POST only, same-site only', async () => {
  const env = { DB: fakeDb().db, TURNSTILE_SECRET: 's' } as never
  const ctx = { waitUntil() {}, passThroughOnException() {} } as never
  const req = (init: RequestInit) => worker.fetch(new Request('https://gitofanton.com/api/subscribe', init) as never, env, ctx)
  assert.equal((await req({ method: 'GET' })).status, 405)
  assert.equal((await req({ method: 'POST', body: body({}) })).status, 403)
  assert.equal((await req({ method: 'POST', body: body({}), headers: { origin: 'https://evil.example' } })).status, 403)
  assert.equal((await req({ method: 'POST', body: 'x'.repeat(5000), headers: { origin: 'https://gitofanton.com' } })).status, 413)
})
