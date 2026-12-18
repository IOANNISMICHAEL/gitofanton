// The real SQL against an in-memory SQLite with all migrations applied, behind a fake D1 HTTP endpoint.
// Row counts are what a test sets, not what D1 would bill. Needs Node 22.20+: older node:sqlite versions
// can't bind D1's numbered parameters (?1) by position.
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { TestContext } from 'node:test'

const MIGRATIONS = new URL('../../migrations/', import.meta.url)

/**
 * `rowsRead` / `rowsWritten`: what the fake endpoint reports for the next queries.
 * `other`: answers requests to any other service; without it they fail, so no test reaches the network.
 */
export function fakeD1(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  for (const f of readdirSync(MIGRATIONS).sort()) db.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'))
  const env = { ...process.env }
  Object.assign(process.env, { CLOUDFLARE_API_TOKEN: 't', CLOUDFLARE_ACCOUNT_ID: 'a', D1_DATABASE_ID: 'd', KV_NAMESPACE_ID: 'k', GH_TOKEN: 'g' })
  const fake = { db, queries: [] as { sql: string; params: SQLInputValue[] }[], rowsRead: 0, rowsWritten: 0, limitReached: false, other: null as null | ((url: string, init?: RequestInit) => Response) }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (!url.startsWith('https://api.cloudflare.com/')) {
      if (!fake.other) throw new Error(`unexpected request: ${url}`)
      return fake.other(url, init)
    }
    if (fake.limitReached) return Response.json({ success: false, errors: [{ code: 7500, message: 'daily limit' }] }, { status: 400 })
    const q = JSON.parse(String(init.body)) as { sql: string; params: SQLInputValue[] }
    fake.queries.push(q)
    const results = db.prepare(q.sql).all(...q.params)
    return Response.json({ success: true, result: [{ results, meta: { rows_read: fake.rowsRead, rows_written: fake.rowsWritten } }] })
  })
  t.mock.method(globalThis, 'setTimeout', (fn: () => void) => setImmediate(fn)) // retries don't wait
  t.mock.method(console, 'log', () => {})
  t.after(() => {
    process.env = env
    db.close()
  })
  return fake
}

/** The EXPLAIN QUERY PLAN lines for a query. */
export const plan = (db: DatabaseSync, q: { sql: string; params: SQLInputValue[] }) =>
  db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params).map((r) => String(r.detail))
