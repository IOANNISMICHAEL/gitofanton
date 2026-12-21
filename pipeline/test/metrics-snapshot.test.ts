// Phase 4 monthly snapshot: period maths, SQL safety, RUM parsing, confirmed-only signups, and failure isolation.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  SITE_HOST,
  breakdownSql,
  buildSnapshot,
  collectReferrers,
  collectRum,
  collectSignups,
  lastWindow,
  period,
  type Runner,
} from '../src/metrics-snapshot.ts'

test('lastWindow covers the 20th to the 20th just ended, across a year end', () => {
  assert.deepEqual(lastWindow(new Date('2027-01-21T06:41:00Z')), { from: '2026-12-20', to: '2027-01-20', label: '2027-01' })
  assert.deepEqual(lastWindow(new Date('2027-03-21T00:00:00Z')), { from: '2027-02-20', to: '2027-03-20', label: '2027-03' })
  // Run early (on the 20th itself): the window ending today is not finished, so the previous one.
  assert.deepEqual(lastWindow(new Date('2027-02-20T12:00:00Z')), { from: '2026-12-20', to: '2027-01-20', label: '2027-01' })
})

test('period: custom range is validated (dates go into SQL)', () => {
  assert.deepEqual(period(new Date(), '2026-12-01', '2026-12-20'), { from: '2026-12-01', to: '2026-12-20', label: '2026-12-01_2026-12-20' })
  assert.throws(() => period(new Date(), "2026-12-01' OR 1=1", '2026-12-20'))
  assert.throws(() => period(new Date(), '2026-12-20', '2026-12-01'))
  assert.throws(() => period(new Date(), '2026-12-01', undefined))
})

test('breakdownSql filters by event and caps rows', () => {
  const q = breakdownSql('mcp', 'blob3', '2026-12-01', '2027-01-01', 20)
  assert.match(q, /blob1 = 'mcp'/)
  assert.match(q, /LIMIT 20/)
})

function fakeRunner(graphqlFails: boolean, calls: { q: string; vars: Record<string, unknown> }[] = []): Runner {
  return {
    async d1(q, params) {
      assert.match(q, /FROM subscribers/)
      assert.match(q, /status = 'confirmed'/)
      assert.deepEqual(params, ['2026-12-01T00:00:00.000Z', params[1]])
      return [{ period: 2, total: 5, pending: 4, unsubscribed: 1 }]
    },
    async sql(q) {
      if (q.includes("blob1 = 'badge'")) return [{ key: 'repo/a/b', n: 5 }, { key: 'repo/c/d', n: 2 }]
      if (q.includes("blob1 = 'mcp'")) return [{ key: 'get_trending', n: 3 }]
      return [{ event: 'badge', n: 7 }, { event: 'click', n: 4 }, { event: 'og', n: 9 }, { event: 'mcp', n: 3 }]
    },
    async graphql(q, vars) {
      calls.push({ q, vars })
      if (graphqlFails) throw new Error('not authorized')
      if (q.includes('httpRequests1dGroups')) {
        return {
          viewer: {
            zones: [
              {
                httpRequests1dGroups: [
                  { sum: { requests: 100, pageViews: 40 }, uniq: { uniques: 10 } },
                  { sum: { requests: 50, pageViews: 20 }, uniq: { uniques: 5 } },
                ],
              },
            ],
          },
        }
      }
      if (q.includes('totals: rumPageloadEventsAdaptiveGroups')) {
        return {
          viewer: {
            accounts: [
              {
                totals: [{ count: 6650, sum: { visits: 6320 } }],
                byDay: [{ dimensions: { date: '2026-12-01' } }, { dimensions: { date: '2026-12-02' } }],
              },
            ],
          },
        }
      }
      if (q.includes('rumPageloadEventsAdaptiveGroups')) {
        return {
          viewer: {
            accounts: [
              {
                rumPageloadEventsAdaptiveGroups: [
                  { count: 6170, sum: { visits: 6170 }, dimensions: { refererHost: '' } },
                  { count: 330, sum: { visits: 0 }, dimensions: { refererHost: 'gitofanton.com' } },
                  { count: 15, sum: { visits: 10 }, dimensions: { refererHost: 'www.gitofanton.com' } },
                  { count: 40, sum: { visits: 40 }, dimensions: { refererHost: 'www.bing.com' } },
                  { count: 25, sum: { visits: 20 }, dimensions: { refererHost: 'news.ycombinator.com' } },
                  { count: 5, sum: { visits: 0 }, dimensions: { refererHost: 'zero-visit.example' } },
                ],
              },
            ],
          },
        }
      }
      throw new Error(`unexpected graphql query: ${q}`)
    },
  }
}

test('buildSnapshot collects events, RUM human visits, outside referrers, zone traffic, and confirmed signups', async () => {
  const calls: { q: string; vars: Record<string, unknown> }[] = []
  const s = await buildSnapshot(
    new Date('2027-01-02T00:00:00Z'),
    { from: '2026-12-01', to: '2027-01-01' },
    fakeRunner(false, calls),
    { account: 'acct', zone: 'zone' },
  )
  assert.deepEqual(s.events, {
    totals: { badge: 7, click: 4, og: 9, mcp: 3 },
    badgeLoads: 7,
    badgedItems: 2,
    badgedItemsCapped: false,
    topBadged: [{ path: 'repo/a/b', n: 5 }, { path: 'repo/c/d', n: 2 }],
    previewLoads: 9,
    outboundClicks: 4,
    mcpCalls: 3,
    mcpByTool: { get_trending: 3 },
  })
  assert.deepEqual(s.rum, { days: 2, visits: 6320, pageLoads: 6650 })
  assert.deepEqual(s.referrers, [
    { host: 'www.bing.com', visits: 40, pageLoads: 40 },
    { host: 'news.ycombinator.com', visits: 20, pageLoads: 25 },
  ])
  assert.deepEqual(s.traffic, { days: 2, requests: 150, pageViews: 60, dailyUniquesSum: 15 })
  assert.deepEqual(s.signups, { period: 2, totalAtEnd: 5, pending: 4, unsubscribed: 1 })
  // Default RUM queries filter by requestHost: SITE_HOST and bot: 0 without needing a siteTag.
  const rumCalls = calls.filter((c) => c.q.includes('rumPageloadEventsAdaptiveGroups'))
  assert.equal(rumCalls.length, 2)
  for (const c of rumCalls) {
    assert.match(c.q, /bot: 0/)
    assert.match(c.q, /requestHost: \$host/)
    assert.equal(c.vars.host, SITE_HOST)
  }
})

test('collectRum and collectReferrers support optional siteTag filter and empty responses', async () => {
  const calls: { q: string; vars: Record<string, unknown> }[] = []
  const emptyRunner: Runner = {
    async d1() { return [] },
    async sql() { return [] },
    async graphql(q, vars) {
      calls.push({ q, vars })
      return { viewer: { accounts: [{ totals: [], byDay: [], rumPageloadEventsAdaptiveGroups: [] }] } }
    },
  }
  assert.deepEqual(await collectRum(emptyRunner, 'acct', '2026-12-01', '2026-12-20', 'site-123'), { days: 0, visits: 0, pageLoads: 0 })
  assert.deepEqual(await collectReferrers(emptyRunner, 'acct', '2026-12-01', '2026-12-20', 'site-123'), [])
  for (const c of calls) {
    assert.match(c.q, /siteTag: \$siteTag/)
    assert.equal(c.vars.siteTag, 'site-123')
  }
})

test('buildSnapshot isolates GraphQL and missing-scope errors while keeping events and signups', async () => {
  const s = await buildSnapshot(
    new Date(),
    { from: '2026-12-01', to: '2026-12-20' },
    fakeRunner(true),
    { account: 'acct', zone: 'zone' },
  )
  assert.equal((s.events as { badgeLoads: number }).badgeLoads, 7)
  assert.deepEqual(s.rum, { error: 'not authorized' })
  assert.deepEqual(s.referrers, { error: 'not authorized' })
  assert.deepEqual(s.traffic, { error: 'not authorized' })

  const missingScope = await buildSnapshot(
    new Date(),
    { from: '2026-12-01', to: '2026-12-20' },
    fakeRunner(false),
    { account: null, zone: null },
  )
  assert.deepEqual(missingScope.rum, { error: 'no account id' })
  assert.deepEqual(missingScope.referrers, { error: 'no account id' })
  assert.deepEqual(missingScope.traffic, { error: 'no zone id' })
})

test('collectSignups counts only confirmed subscribers in period and totalAtEnd, reporting pending/unsubscribed separately', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE subscribers (
    email TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    confirmed_at TEXT
  )`)
  const ins = db.prepare('INSERT INTO subscribers (email, created_at, status, confirmed_at) VALUES (?, ?, ?, ?)')
  // Confirmed before window: in totalAtEnd only.
  ins.run('old@example.com', '2026-11-10T00:00:00.000Z', 'confirmed', '2026-11-10T01:00:00.000Z')
  // Signed up before window, confirmed inside window: in period and totalAtEnd.
  ins.run('late-confirm@example.com', '2026-11-30T23:00:00.000Z', 'confirmed', '2026-12-01T01:00:00.000Z')
  // Signed up & confirmed inside window (no confirmed_at fallback): in period and totalAtEnd.
  ins.run('in-window@example.com', '2026-12-10T12:00:00.000Z', 'confirmed', null)
  // Pending inside window: must NOT inflate period or totalAtEnd.
  ins.run('pending1@example.com', '2026-12-12T00:00:00.000Z', 'pending', null)
  ins.run('pending2@example.com', '2026-11-15T00:00:00.000Z', 'pending', null)
  // Unsubscribed before end: must NOT inflate period or totalAtEnd.
  ins.run('unsub@example.com', '2026-12-05T00:00:00.000Z', 'unsubscribed', '2026-12-05T01:00:00.000Z')
  // Signed up before end, confirmed AFTER window end: not confirmed at end yet.
  ins.run('after-end-confirm@example.com', '2026-12-19T23:00:00.000Z', 'confirmed', '2026-12-20T01:00:00.000Z')
  // Signed up after window end: excluded from everything.
  ins.run('future@example.com', '2026-12-21T00:00:00.000Z', 'confirmed', '2026-12-21T00:05:00.000Z')

  const sqliteRunner: Runner = {
    async d1(q, params) {
      return db.prepare(q).all(...(params as (string | number | null)[])) as Record<string, unknown>[]
    },
    async sql() { return [] },
    async graphql() { return {} },
  }

  const res = await collectSignups(sqliteRunner, '2026-12-01', '2026-12-20')
  assert.deepEqual(res, { period: 2, totalAtEnd: 3, pending: 2, unsubscribed: 1 })
  db.close()
})
