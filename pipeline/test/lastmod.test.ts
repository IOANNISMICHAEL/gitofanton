// Sitemap lastmod (phase 0 step 12): the change rule, the write cap, and the D1 queries.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initWriteBudget } from '../src/cf.ts'
import { D1_DAILY_WRITE_GUARD, PAGE_CHANGE_RESERVE_WRITES, PAGE_CHANGE_WRITES_PER_RUN } from '../src/config.ts'
import { affordableWrites, detectChanges, itemHash, listHash, memberKey, normStars, pageLastmods, readLists, readPageChanges, type Entry, type ItemFields, type Stored } from '../src/lastmod.ts'
import { fakeD1, plan } from './d1-fake.ts'

const base: ItemFields = { d: 'A fast thing', c: 'devtools', pu: '2026-12-10', s: 1000 }
const T0 = '2026-12-01T00:00:00.000Z'
const NOW = '2026-12-18T10:00:00.000Z'
const storedFor = (f: ItemFields): Stored => ({ hash: itemHash(f, f.s), stars: f.s, changed_at: T0 })

test('same inputs give the same hash; whitespace in the description does not count', () => {
  assert.equal(itemHash(base, 1000), itemHash({ ...base }, 1000))
  assert.equal(itemHash(base, 1000), itemHash({ ...base, d: '  A  fast\nthing ' }, 1000))
  assert.match(itemHash(base, 1000), /^[0-9a-f]{16}$/)
})

test('a 0.5% star move keeps the hash, a 1% move changes it (both directions)', () => {
  const h = itemHash(base, 1000)
  assert.equal(itemHash({ ...base, s: 1005 }, 1000), h)
  assert.equal(itemHash({ ...base, s: 995 }, 1000), h)
  assert.equal(itemHash({ ...base, s: 1009 }, 1000), h)
  assert.notEqual(itemHash({ ...base, s: 1010 }, 1000), h)
  assert.notEqual(itemHash({ ...base, s: 990 }, 1000), h)
})

test('small repos: any whole-star move of 1% or more counts; 0 stays 0', () => {
  assert.equal(normStars(50, 50), 50)
  assert.equal(normStars(51, 50), 51) // 2%
  assert.equal(normStars(0, 0), 0)
  assert.equal(normStars(1, 0), 1)
  assert.equal(normStars(7, null), 7)
})

test('description, category and last commit day changes change the hash; time of day does not', () => {
  const h = itemHash(base, 1000)
  assert.notEqual(itemHash({ ...base, d: 'A faster thing' }, 1000), h)
  assert.notEqual(itemHash({ ...base, d: null }, 1000), h)
  assert.notEqual(itemHash({ ...base, c: 'ai' }, 1000), h)
  assert.notEqual(itemHash({ ...base, pu: '2026-12-11' }, 1000), h)
  assert.equal(itemHash({ ...base, pu: '2026-12-10T23:59:00Z' }, 1000), h)
})

test('a list changes with its members or their order, not otherwise', () => {
  const h = listHash(['repo:1', 'repo:2'])
  assert.equal(listHash(['repo:1', 'repo:2']), h)
  assert.notEqual(listHash(['repo:2', 'repo:1']), h)
  assert.notEqual(listHash(['repo:1', 'repo:3']), h)
  assert.equal(memberKey({ id: 5, ty: 'repo' }), 'repo:5')
  assert.equal(memberKey({ id: 5, ty: 'mcp' }), 'tool:5')
  assert.equal(memberKey({ ty: 'repo', n: 'o/r' }), 'repo:o/r')
})

test('detectChanges keeps the stored time when unchanged and sets now (re-based) when changed', () => {
  const stored = new Map([['repo:1', storedFor(base)], ['repo:2', storedFor(base)]])
  const { changedAt, writes, pending } = detectChanges(
    [{ key: 'repo:1', fields: { ...base, s: 1005 } }, { key: 'repo:2', fields: { ...base, s: 1010 } }],
    stored,
    NOW,
  )
  assert.equal(changedAt.get('repo:1'), T0)
  assert.equal(changedAt.get('repo:2'), NOW)
  assert.deepEqual(writes, [['repo:2', itemHash({ ...base, s: 1010 }, 1010), 1010, NOW]])
  assert.equal(pending, 0)
  // Re-based: the next 1% is measured from 1010, so 1015 is no change; slow drift isn't either.
  const next = new Map([['repo:2', { hash: writes[0][1], stars: 1010, changed_at: NOW }]])
  assert.equal(detectChanges([{ key: 'repo:2', fields: { ...base, s: 1015 } }], next, 'later').writes.length, 0)
})

test('a description change with a small star move stores the current stars', () => {
  const { writes } = detectChanges([{ key: 'repo:1', fields: { ...base, d: 'new', s: 1004 } }], new Map([['repo:1', storedFor(base)]]), NOW)
  assert.deepEqual(writes, [['repo:1', itemHash({ ...base, d: 'new', s: 1004 }, 1004), 1004, NOW]])
})

test('write cap: changes to stored rows first, then new lists, then new items; unwritten new rows get no time', () => {
  const stored = new Map([['repo:1', storedFor(base)]])
  const entries: Entry[] = [
    { key: 'repo:9', fields: base }, // new item
    { key: 'list:lists/a.json', members: ['repo:1'] }, // new list
    { key: 'repo:1', fields: { ...base, c: 'ai' } }, // changed stored item
  ]
  const one = detectChanges(entries, stored, NOW, 1)
  assert.deepEqual(one.writes.map((w) => w[0]), ['repo:1'])
  assert.equal(one.pending, 2)
  assert.equal(one.changedAt.get('repo:1'), NOW)
  assert.equal(one.changedAt.has('list:lists/a.json'), false)
  assert.equal(one.changedAt.has('repo:9'), false)
  assert.deepEqual(detectChanges(entries, stored, NOW, 2).writes.map((w) => w[0]), ['repo:1', 'list:lists/a.json'])
  // A changed stored row that doesn't fit still reports now: it really changed.
  const none = detectChanges(entries, stored, NOW, 0)
  assert.equal(none.writes.length, 0)
  assert.equal(none.changedAt.get('repo:1'), NOW)
})

test('affordableWrites keeps the reserve and the per-run cap', () => {
  initWriteBudget(0)
  assert.equal(affordableWrites(), PAGE_CHANGE_WRITES_PER_RUN)
  initWriteBudget(D1_DAILY_WRITE_GUARD - PAGE_CHANGE_RESERVE_WRITES - 100)
  assert.equal(affordableWrites(), 100)
  initWriteBudget(D1_DAILY_WRITE_GUARD - 10)
  assert.equal(affordableWrites(), 0)
  initWriteBudget(0)
})

test('readLists reads views, toolbox lists and radars, skipping files without items', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'goa-lastmod-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (rel: string, body: unknown) => {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), JSON.stringify(body))
  }
  put('lists/trending/week/all.json', { items: [{ id: 1, ty: 'repo' }, { id: 2, ty: 'repo' }] })
  put('toolbox/mcp/trending.json', { items: [{ id: 7, ty: 'mcp' }] })
  put('toolbox/meta.json', { counts: {} })
  put('radar/ai.json', { items: [{ ty: 'repo', n: 'o/r' }] })
  put('meta.json', { generatedAt: NOW })
  const lists = readLists(dir).sort((a, b) => a.rel.localeCompare(b.rel))
  assert.deepEqual(lists, [
    { rel: 'lists/trending/week/all.json', members: ['repo:1', 'repo:2'] },
    { rel: 'radar/ai.json', members: ['repo:o/r'] },
    { rel: 'toolbox/mcp/trending.json', members: ['tool:7'] },
  ])
})

test('pageLastmods: key lookups only, writes changes once, list time = newest of its own and its members', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  const items = new Map<string, ItemFields>([['repo:1', base], ['repo:2', { ...base, s: 50 }]])
  const lists = [{ rel: 'lists/a.json', members: ['repo:1', 'repo:2'] }]
  const first = await pageLastmods(items, lists, new Date(T0))
  assert.equal(first.items.get('repo:1'), T0)
  assert.equal(first.lists['lists/a.json'], T0)
  assert.equal(fake.db.prepare('SELECT count(*) AS n FROM page_changes').get()!.n, 3)

  // Nothing changed: no writes, stored times kept.
  fake.queries.length = 0
  const same = await pageLastmods(items, lists, new Date(NOW))
  assert.equal(same.items.get('repo:2'), T0)
  assert.equal(same.lists['lists/a.json'], T0)
  assert.equal(fake.queries.filter((q) => q.sql.includes('INSERT')).length, 0)
  const read = fake.queries.find((q) => q.sql.includes('FROM page_changes'))!
  assert.ok(plan(fake.db, read).every((l) => !/^SCAN page_changes/.test(l)), plan(fake.db, read).join('; '))

  // One member's stars move 2%: it and the list's lastmod move; the list's own membership time doesn't.
  items.set('repo:2', { ...base, s: 51 })
  const moved = await pageLastmods(items, lists, new Date(NOW))
  assert.equal(moved.items.get('repo:1'), T0)
  assert.equal(moved.items.get('repo:2'), NOW)
  assert.equal(moved.lists['lists/a.json'], NOW)
  const stored = await readPageChanges(['repo:2', 'list:lists/a.json'])
  assert.deepEqual(stored.get('repo:2'), { hash: itemHash({ ...base, s: 51 }, 51), stars: 51, changed_at: NOW })
  assert.equal(stored.get('list:lists/a.json')!.changed_at, T0)
})
