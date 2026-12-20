// Phase 4 monthly snapshot: period maths, SQL safety, and that one failed source never loses the rest.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { breakdownSql, buildSnapshot, lastWindow, period, type Runner } from '../src/metrics-snapshot.ts'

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

function fakeRunner(graphqlFails: boolean): Runner {
  return {
    async d1(q, params) {
      assert.match(q, /FROM subscribers/)
      assert.deepEqual(params, ['2026-12-01T00:00:00.000Z', params[1]])
      return [{ period: 2, total: 5 }]
    },
    async sql(q) {
      if (q.includes("blob1 = 'badge'")) return [{ key: 'repo/a/b', n: 5 }, { key: 'repo/c/d', n: 2 }]
      if (q.includes("blob1 = 'mcp'")) return [{ key: 'get_trending', n: 3 }]
      return [{ event: 'badge', n: 7 }, { event: 'click', n: 4 }, { event: 'og', n: 9 }, { event: 'mcp', n: 3 }]
    },
    async graphql(q) {
      if (graphqlFails) throw new Error('not authorized')
      if (q.includes('httpRequests1dGroups')) {
        return { viewer: { zones: [{ httpRequests1dGroups: [
          { sum: { requests: 100, pageViews: 40 }, uniq: { uniques: 10 } },
          { sum: { requests: 50, pageViews: 20 }, uniq: { uniques: 5 } },
        ] }] } }
      }
      return { viewer: { zones: [{ httpRequestsAdaptiveGroups: [
        { count: 30, dimensions: { clientRefererHost: 'gitofanton.com' } },
        { count: 12, dimensions: { clientRefererHost: 'news.ycombinator.com' } },
        { count: 3, dimensions: { clientRefererHost: '' } },
      ] }] } }
    },
  }
}

test('buildSnapshot collects events, traffic and outside referrers', async () => {
  const s = await buildSnapshot(new Date('2027-01-02T00:00:00Z'), { from: '2026-12-01', to: '2027-01-01' }, fakeRunner(false), 'zone')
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
  assert.deepEqual(s.traffic, { days: 2, requests: 150, pageViews: 60, dailyUniquesSum: 15 })
  assert.deepEqual(s.referrers, [{ host: 'news.ycombinator.com', n: 12 }])
  assert.deepEqual(s.signups, { period: 2, totalAtEnd: 5 })
})

test('buildSnapshot keeps the events when zone analytics is unavailable', async () => {
  const s = await buildSnapshot(new Date(), { from: '2026-12-01', to: '2026-12-20' }, fakeRunner(true), 'zone')
  assert.equal((s.events as { badgeLoads: number }).badgeLoads, 7)
  assert.deepEqual(s.traffic, { error: 'not authorized' })
  assert.deepEqual(s.referrers, { error: 'not authorized' })
  const noZone = await buildSnapshot(new Date(), { from: '2026-12-01', to: '2026-12-20' }, fakeRunner(false), null)
  assert.deepEqual(noZone.traffic, { error: 'no zone id' })
})
