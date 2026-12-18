import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fakeD1, plan } from './d1-fake.ts'
import { initWriteBudget } from '../src/cf.ts'
import { BEST_RANK_DAILY_WRITES, BEST_RANK_RESERVE_WRITES, CATEGORIES } from '../src/config.ts'
import { collectRanks, diffBestRanks, loadBestRanks, recordBestRanks, writeBestRanks, type BestRankRow } from '../src/best-ranks.ts'
import { rank, type Scored } from '../src/score.ts'
import type { ToolRead } from '../src/tools.ts'

const NOW = new Date('2026-12-18T12:00:00Z')
const TODAY = '2026-12-18'

const repo = (id: number, p: Partial<Scored> = {}): Scored => ({
  id, fullName: `o/r${id}`, description: null, language: null, topics: [], avatarUrl: null,
  createdAt: '2024-01-01T00:00:00Z', pushedAt: null, category: 'ai', stars: 1000,
  gain: { today: id, week: id, month: id, all: id }, forks: { today: 0, week: 0, month: 0, all: 0 },
  activity7: 0, isFork: false, isArchived: false, hidden: false, flag: null, ...p,
})

const tool = (id: number, p: Partial<ToolRead> = {}): ToolRead => ({
  id, type: 'skill', slug: `s/${id}`, name: `s/${id}`, title: null, description: null, repo_url: null, repo_id: null, path: null,
  package: null, package_registry: null, remote: 0, website: null, status: 'active', category: 'ai',
  first_seen: '2026-01-01T00:00:00Z', changed_at: null, ...p,
})

const rows = (db: ReturnType<typeof fakeD1>['db']) =>
  db.prepare('SELECT item, list, category, best_rank, reached FROM best_ranks ORDER BY item, list, category').all().map((r) => ({ ...r }))
const writes = (fake: ReturnType<typeof fakeD1>) => fake.queries.filter((q) => q.sql.startsWith('INSERT INTO best_ranks'))

const row = (item: string, rank: number, reached = TODAY, list = 'trending.week', category = 'all'): BestRankRow => ({ item, list, category, rank, reached })

test('collectRanks: 1-based, in the order of rank(), per category, capped at N', () => {
  const repos = [...Array.from({ length: 6 }, (_, i) => repo(i + 1)), repo(50, { category: 'data' }), repo(60, { stars: 10 })]
  const r = collectRanks(repos, [], new Map(), NOW, 3)
  const week = r.filter((x) => x.list === 'trending.week' && x.category === 'all')
  const expected = rank('trending', repos, 'week', NOW).slice(0, 3).map((s, i) => ({ item: `repo:${s.id}`, list: 'trending.week', category: 'all', rank: i + 1 }))
  assert.deepEqual(week, expected)
  assert.equal(week[0].item, 'repo:50') // most stars gained
  assert.deepEqual(r.filter((x) => x.list === 'trending.week' && x.category === 'data'), [{ item: 'repo:50', list: 'trending.week', category: 'data', rank: 1 }])
  assert.equal(r.filter((x) => x.list === 'trending.week' && x.category === 'ai').length, 3)
  assert.ok(!r.some((x) => x.item === 'repo:60'), 'under MIN_STARS_LISTED: never ranked')
  assert.deepEqual(new Set(r.map((x) => x.list)), new Set(['trending.today', 'trending.week', 'trending.month', 'trending.all']) /* fixtures fit neither rising (age) nor gems (activity) */)
  assert.ok(r.every((x) => x.category === 'all' || (CATEGORIES as readonly string[]).includes(x.category)))
})

test('collectRanks: toolbox trending records items with growth only, category views at most 20', () => {
  const repos = Array.from({ length: 30 }, (_, i) => repo(i + 1))
  const tools = [...Array.from({ length: 30 }, (_, i) => tool(100 + i, { repo_id: i + 1 })), tool(999)] // 999: no repo, no growth
  const r = collectRanks(repos, tools, new Map(), NOW)
  const all = r.filter((x) => x.list === 'skills.trending' && x.category === 'all')
  assert.equal(all.length, 30)
  assert.equal(all[0].item, 'tool:129') // fastest-growing repo
  assert.ok(!r.some((x) => x.item === 'tool:999'))
  assert.equal(r.filter((x) => x.list === 'skills.trending' && x.category === 'ai').length, 20)
})

test('collectRanks: toolbox ranks match the written file (per-repo cap, flagged, shrinking and flat repos)', () => {
  const repos = [repo(1), repo(2, { flag: 'burst' }), repo(3, { gain: { today: 0, week: -5, month: 0, all: 0 } }), repo(4, { gain: { today: 0, week: 0, month: 0, all: 0 } }), repo(5)]
  // repo 5 has 5 skills: only MAX_PER_REPO (3) are listed; repo 2 is flagged; repos 3 and 4 do not grow.
  const tools = [tool(10, { repo_id: 1 }), tool(20, { repo_id: 2 }), tool(30, { repo_id: 3 }), tool(40, { repo_id: 4 }), ...[51, 52, 53, 54, 55].map((id) => tool(id, { repo_id: 5 }))]
  const all = collectRanks(repos, tools, new Map(), NOW).filter((x) => x.list === 'skills.trending' && x.category === 'all')
  assert.deepEqual(all.map((x) => x.item), ['tool:51', 'tool:52', 'tool:53', 'tool:10'])
  assert.deepEqual(all.map((x) => x.rank), [1, 2, 3, 4])
})

test("today's best-rank share caps the writes; the guard reserve still applies inside it", async (t) => {
  const fake = fakeD1(t)
  t.after(() => initWriteBudget(0))
  initWriteBudget(0)
  const diff = diffBestRanks([row('repo:9', 9), row('repo:1', 1), row('repo:5', 5)], new Map(), TODAY)
  assert.deepEqual(await writeBestRanks(diff, BEST_RANK_DAILY_WRITES), { written: 0, deferred: 3 })
  assert.deepEqual(await writeBestRanks(diff, BEST_RANK_DAILY_WRITES - 1), { written: 1, deferred: 2 })
  assert.deepEqual(rows(fake.db).map((r) => r.item), ['repo:1'])
})

test('a new key is inserted with its rank and today', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  await writeBestRanks(diffBestRanks([row('repo:1', 4)], new Map(), TODAY))
  assert.deepEqual(rows(fake.db), [{ item: 'repo:1', list: 'trending.week', category: 'all', best_rank: 4, reached: TODAY }])
})

test('a better rank updates best_rank and the date', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  await writeBestRanks([row('repo:1', 4, '2026-12-01')])
  const stored = await loadBestRanks(['repo:1'])
  await writeBestRanks(diffBestRanks([row('repo:1', 2)], stored, TODAY))
  assert.deepEqual(rows(fake.db), [{ item: 'repo:1', list: 'trending.week', category: 'all', best_rank: 2, reached: TODAY }])
})

test('an equal or worse rank writes nothing', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  await writeBestRanks([row('repo:1', 4, '2026-12-01')])
  const before = writes(fake).length
  const stored = await loadBestRanks(['repo:1'])
  const diff = diffBestRanks([row('repo:1', 4), row('repo:1', 9)], stored, TODAY)
  assert.deepEqual(diff, [])
  assert.deepEqual(await writeBestRanks(diff), { written: 0, deferred: 0 })
  assert.equal(writes(fake).length, before, 'no write query sent')
  assert.deepEqual(rows(fake.db), [{ item: 'repo:1', list: 'trending.week', category: 'all', best_rank: 4, reached: '2026-12-01' }])
})

test('a stale read never replaces a better stored rank', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  await writeBestRanks([row('repo:1', 2, '2026-12-01')])
  await writeBestRanks([row('repo:1', 5)]) // as if the run had not seen the stored rank
  assert.deepEqual(rows(fake.db), [{ item: 'repo:1', list: 'trending.week', category: 'all', best_rank: 2, reached: '2026-12-01' }])
})

test('an exhausted write guard skips the writes without failing; a partial one writes the best ranks first', async (t) => {
  const fake = fakeD1(t)
  t.after(() => initWriteBudget(0))
  const diff = diffBestRanks([row('repo:9', 9), row('repo:1', 1), row('repo:5', 5)], new Map(), TODAY)

  initWriteBudget(0, BEST_RANK_RESERVE_WRITES) // nothing left above the reserve
  assert.deepEqual(await writeBestRanks(diff), { written: 0, deferred: 3 })
  initWriteBudget(1000, 500) // already past the guard
  assert.deepEqual(await writeBestRanks(diff), { written: 0, deferred: 3 })
  assert.equal(writes(fake).length, 0)

  initWriteBudget(0, BEST_RANK_RESERVE_WRITES + 2)
  assert.deepEqual(await writeBestRanks(diff), { written: 2, deferred: 1 })
  assert.deepEqual(rows(fake.db).map((r) => r.item), ['repo:1', 'repo:5'])
})

test('the load reads by primary key, not by scanning the table', async (t) => {
  const fake = fakeD1(t)
  await loadBestRanks(['repo:1', 'tool:2'])
  const q = fake.queries.find((x) => x.sql.includes('FROM best_ranks'))!
  const lines = plan(fake.db, q)
  assert.ok(lines.some((l) => /SEARCH best_ranks USING PRIMARY KEY \(item=\?\)/.test(l)), lines.join('\n'))
  assert.ok(!lines.some((l) => /SCAN best_ranks/.test(l)), lines.join('\n'))
})

test('recordBestRanks: first run inserts, the next run writes only improvements', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  const repos = [repo(1), repo(2), repo(3)]
  const first = await recordBestRanks(repos, [], new Map(), NOW, '2026-12-17')
  assert.equal(first.written, first.ranks)
  assert.equal(first.stored, 0)
  repos[0].gain.week = 100 // repo 1 climbs to #1 this week
  const second = await recordBestRanks(repos, [], new Map(), NOW, TODAY)
  assert.equal(second.stored, first.ranks)
  assert.ok(second.improved > 0)
  const r1 = rows(fake.db).find((r) => r.item === 'repo:1' && r.list === 'trending.week' && r.category === 'all')
  assert.deepEqual(r1, { item: 'repo:1', list: 'trending.week', category: 'all', best_rank: 1, reached: TODAY })
  const r3 = rows(fake.db).find((r) => r.item === 'repo:3' && r.list === 'trending.week' && r.category === 'all')
  assert.deepEqual(r3, { item: 'repo:3', list: 'trending.week', category: 'all', best_rank: 1, reached: '2026-12-17' }) // dropped to #2: kept
})
