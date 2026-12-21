import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CARD_SHARDS, bestPerItem, bestText, buildCards, chartPoints, repoKeys, freezeWeek, imageFields, itemCard, lastDays, pageBestRanks, restoreCards, shardOf, writeCards, type Card } from '../src/cards.ts'
import { COUNTS_DAY_LIMIT, COUNTS_ROW_LIMIT, countsSql, dumpCounts, weekStart } from '../src/counts-dump.ts'
import { gunzipJson } from '../src/util.ts'
import type { PageData } from '../src/items.ts'

const NOW = new Date('2026-12-19T12:00:00Z') // a Saturday
const labels = { ai: 'AI & agents' }

const page = (p: Partial<PageData> = {}): PageData => ({
  p: 'repo/o/r', k: 'repo', n: 'o/r', d: null, c: 'ai', repo: 'o/r', u: 'https://github.com/o/r', s: 1000,
  g: { today: 1, week: 50, month: 80, all: 90 }, f: 0, l: null, lic: null, home: null, t: [], a: null, cr: null, pu: null,
  seen: null, arch: 0, flag: null, dl: null, pk: null, reg: null, rm: 0, path: null, hist: [], gaps: [], same: [], similar: [], ...p,
})

test('bestPerItem: lowest rank, then the whole list over a category, then list order', () => {
  const best = bestPerItem([
    { item: 'repo:1', list: 'trending.week', category: 'ai', rank: 2 },
    { item: 'repo:1', list: 'rising', category: 'all', rank: 2 },
    { item: 'repo:1', list: 'trending.today', category: 'all', rank: 5 },
    { item: 'repo:2', list: 'gems', category: 'all', rank: 3 },
    { item: 'repo:2', list: 'trending.week', category: 'all', rank: 3 },
    { item: 'repo:3', list: 'not-a-list', category: 'all', rank: 1 },
  ])
  assert.deepEqual(best.get('repo:1'), { rank: 2, list: 'rising', category: 'all' })
  assert.deepEqual(best.get('repo:2'), { rank: 3, list: 'trending.week', category: 'all' })
  assert.equal(best.has('repo:3'), false)
  assert.equal(bestText({ rank: 4, list: 'trending.week', category: 'ai' }, labels), '#4 trending this week in AI & agents')
  assert.equal(bestText({ rank: 1, list: 'mcp.trending', category: 'all' }, labels), '#1 trending MCP servers')
})

test('lastDays: the 30 finished days before today, zeros where no row', () => {
  const h = lastDays([['2026-12-18', 7], ['2026-11-19', 3], ['2026-11-18', 99]], NOW)
  assert.equal(h.length, 30)
  assert.equal(h[29], 7)
  assert.equal(h[0], 3)
  assert.equal(h.reduce((a, b) => a + b), 10)
})

test('itemCard keeps the badge rank and drops empty fields', () => {
  const c = itemCard(page(), { rank: 1, list: 'rising', category: 'all' }, labels, NOW)
  assert.equal(c.b, '#1 rising')
  assert.equal(c.c, 'AI & agents')
  assert.equal(c.g, 50)
  const t = itemCard(page({ k: 'mcp', repo: null, s: 0, g: { today: 0, week: 0, month: 0, all: 0 }, dl: 12 }), undefined, labels, NOW)
  assert.deepEqual(t, { k: 'MCP server', n: 'o/r', c: 'AI & agents', dl: 12 })
})

test('writeCards writes every shard, each card in the shard its path hashes to', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cards-'))
  writeCards(dir, { 'repo/a/b': { k: 'Repository', n: 'a/b' }, 'category/ai': { k: 'Category', n: 'AI', top: [] } })
  const files = readdirSync(join(dir, 'data', 'cards'))
  assert.equal(files.length, CARD_SHARDS)
  const shard = JSON.parse(readFileSync(join(dir, 'data', 'cards', `${String(shardOf('repo/a/b')).padStart(2, '0')}.json`), 'utf8'))
  assert.equal(shard['repo/a/b'].n, 'a/b')
})

test('counts dump: once a week, the previous Monday-to-Monday, into KV only', async () => {
  assert.equal(weekStart(NOW), '2026-12-14')
  assert.equal(weekStart(new Date('2026-12-14T00:00:00Z')), '2026-12-14')
  const puts: [string, Buffer][] = []
  const sqls: string[] = []
  const run = async (sql: string) => {
    sqls.push(sql)
    return sql.includes("blob1 != 'og'")
      ? [{ day: '2026-12-08', event: 'badge', path: 'repo/a/b', detail: 'light', n: 3 }]
      : [{ day: '2026-12-08', event: 'og', path: 'repo/a/b', detail: '', n: 2 }]
  }
  const put = async (k: string, v: Buffer) => void puts.push([k, v])
  assert.equal(await dumpCounts(NOW, undefined, run, put), '2026-12-07')
  assert.equal(puts[0][0], 'counts:2026-12-07')
  // Two queries per day (core non-og then og), Monday to Sunday.
  assert.equal(sqls.length, 14)
  assert.match(sqls[0], /toDateTime\('2026-12-07 00:00:00'\).*toDateTime\('2026-12-08 00:00:00'\).*blob1 != 'og'/s)
  assert.match(sqls[1], /toDateTime\('2026-12-07 00:00:00'\).*toDateTime\('2026-12-08 00:00:00'\).*blob1 = 'og'/s)
  assert.match(sqls[12], /toDateTime\('2026-12-13 00:00:00'\).*toDateTime\('2026-12-14 00:00:00'\).*blob1 != 'og'/s)
  assert.equal(gunzipJson<{ rows: unknown[] }>(puts[0][1]).rows.length, 14)
  assert.equal(await dumpCounts(NOW, '2026-12-07', run, put), '2026-12-07')
  assert.equal(puts.length, 1)
  assert.throws(() => countsSql("2026-12-07'; DROP", '2026-12-14'))
})

test('chartPoints: 0-100 integers, nothing when every day is 0', () => {
  assert.deepEqual(chartPoints([0, 5, 10, -1]), [0, 50, 100, 0])
  assert.equal(chartPoints([0, 0, 0]), undefined)
  const c = itemCard(page({ hist: [['2026-12-18', 4], ['2026-12-17', 2]] }), undefined, labels, NOW)
  assert.equal(c.h!.length, 30)
  assert.equal(Math.max(...c.h!), 100)
})

test("freezeWeek keeps a path's image fields for the week; only the badge text and new paths are fresh", () => {
  const a = { k: 'Repository', n: 'a/b', s: 10, g: 1, h: [0, 100], b: '#5 rising' }
  const first = freezeWeek({ 'repo/a/b': a }, null, '2026-12-14')
  assert.deepEqual(first.cards['repo/a/b'], { k: 'Repository', n: 'a/b', s: 10, g: 1, h: [0, 100], r: '#5 rising', w: '2026-12-14', b: '#5 rising' })
  const second = freezeWeek({ 'repo/a/b': { ...a, s: 99, g: 9, h: [100, 0], b: '#1 rising' }, 'repo/c/d': { k: 'Repository', n: 'c/d', s: 3 } }, first.snapshot, '2026-12-14')
  const { b: _b1, ...img2 } = second.cards['repo/a/b']
  const { b: _b2, ...img1 } = first.cards['repo/a/b']
  assert.deepEqual(img2, img1)
  assert.equal(second.cards['repo/a/b'].b, '#1 rising')
  assert.deepEqual(second.cards['repo/c/d'], { ...imageFields({ k: 'Repository', n: 'c/d', s: 3 }), w: '2026-12-14' })
})

/** Image input of every written card: all fields but the badge text. */
function imageInput(dir: string) {
  const out: Record<string, Card> = {}
  for (const f of readdirSync(join(dir, 'data', 'cards'))) {
    for (const [p, c] of Object.entries(JSON.parse(readFileSync(join(dir, 'data', 'cards', f), 'utf8')) as Record<string, Card>)) {
      const { b: _b, ...img } = c
      out[p] = img
    }
  }
  return out
}

test('two data runs in the same week write identical card image input; the next week refreshes', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'cards-cache-'))
  const run = async (now: Date, stars: number, week: number, rank: number) => {
    const out = mkdtempSync(join(tmpdir(), 'cards-out-'))
    const p = page({ s: stars, g: { today: 1, week, month: week, all: week }, hist: [['2026-12-15', stars % 7], ['2026-12-16', stars % 5]] })
    await buildCards(out, cache, [p], ['repo:1'], [], [{ item: 'repo:1', list: 'rising', category: 'all', rank }], now)
    return out
  }
  const badge = (dir: string) => JSON.parse(readFileSync(join(dir, 'data', 'cards', `${String(shardOf('repo/o/r')).padStart(2, '0')}.json`), 'utf8'))['repo/o/r'].b
  const mon = await run(new Date('2026-12-14T02:00:00Z'), 1000, 50, 7)
  const sat = await run(new Date('2026-12-19T22:00:00Z'), 1777, 93, 2)
  assert.deepEqual(imageInput(sat), imageInput(mon))
  assert.equal(imageInput(mon)['repo/o/r'].s, 1000)
  assert.equal(badge(mon), '#7 rising')
  assert.equal(badge(sat), '#2 rising') // badge stays fresh
  const next = await run(new Date('2026-12-21T02:00:00Z'), 1777, 93, 2)
  assert.equal(imageInput(next)['repo/o/r'].s, 1777)
  assert.equal(imageInput(next)['repo/o/r'].w, '2026-12-21')
})

test('restoreCards copies the last good shards after a failed cards step', () => {
  const good = mkdtempSync(join(tmpdir(), 'good-'))
  mkdirSync(join(good, 'cards'))
  writeFileSync(join(good, 'cards', '00.json'), '{"repo/a/b":{"k":"Repository","n":"a/b"}}')
  const out = mkdtempSync(join(tmpdir(), 'out-'))
  assert.equal(restoreCards(out, good), true)
  assert.ok(readFileSync(join(out, 'data', 'cards', '00.json'), 'utf8').includes('a/b'))
  assert.equal(restoreCards(out, join(good, 'nope')), false)
})

test('counts dump: row cap in the SQL; missed weeks are caught up, oldest first, at most 12', async () => {
  assert.ok(countsSql('2026-12-07', '2026-12-08').includes(`ORDER BY n DESC\nLIMIT ${COUNTS_DAY_LIMIT}\n`))
  assert.ok(COUNTS_DAY_LIMIT * 7 <= COUNTS_ROW_LIMIT)
  const keys: string[] = []
  const run = async () => []
  const put = async (k: string) => void keys.push(k)
  assert.equal(await dumpCounts(NOW, '2026-11-23', run, put), '2026-12-07')
  assert.deepEqual(keys, ['counts:2026-11-30', 'counts:2026-12-07'])
  keys.length = 0
  assert.equal(await dumpCounts(NOW, '2025-01-06', run, put), '2026-12-07')
  assert.equal(keys.length, 12)
  assert.equal(keys[0], 'counts:2026-09-21')
})

test('counts dump: a capped day keeps its top rows and the other days; the week is flagged truncated', async () => {
  const puts: Buffer[] = []
  const row = (day: string, n: number) => ({ day, event: 'click', path: 'home', detail: 'a/b', n })
  // Spam fills Monday to the cap; the later days still come through.
  const run = async (sql: string) => {
    const day = sql.match(/toDateTime\('(\d{4}-\d{2}-\d{2})/)![1]
    return day === '2026-12-07' ? Array.from({ length: COUNTS_DAY_LIMIT }, (_, i) => row(day, COUNTS_DAY_LIMIT - i)) : [row(day, 5)]
  }
  await dumpCounts(NOW, undefined, run, async (_k, v) => void puts.push(v))
  const dump = gunzipJson<{ rows: { day: string }[]; truncated: boolean }>(puts[0])
  assert.equal(dump.truncated, true)
  assert.deepEqual([...new Set(dump.rows.map((r) => r.day))], ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'])
  const small = async (sql: string) => [row(sql.match(/toDateTime\('(\d{4}-\d{2}-\d{2})/)![1], 1)]
  puts.length = 0
  await dumpCounts(NOW, undefined, small, async (_k, v) => void puts.push(v))
  assert.equal(gunzipJson<{ truncated: boolean }>(puts[0]).truncated, false)
})

test('repoKeys: one lower-case gh/<owner>/<name> key per repo behind a page, none for tools without a repo', () => {
  const keys = repoKeys([page({ repo: 'Vercel/Next.js' }), page({ p: 'mcp/x', k: 'mcp', repo: 'Acme/Tool' }), page({ p: 'agent/y', k: 'agent', repo: null })])
  assert.deepEqual(Object.keys(keys).sort(), ['gh/acme/tool', 'gh/vercel/next.js'])
})

function readAllCards(dir: string): Record<string, Card> {
  const out: Record<string, Card> = {}
  for (const f of readdirSync(join(dir, 'data', 'cards'))) {
    Object.assign(out, JSON.parse(readFileSync(join(dir, 'data', 'cards', f), 'utf8')) as Record<string, Card>)
  }
  return out
}

test('stored best rank persists when current = [] and when an item drops into longTailPages', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'cards-persist-cache-'))
  const out = mkdtempSync(join(tmpdir(), 'cards-persist-out-'))
  let d1Calls = 0
  const loadAll = async () => {
    d1Calls++
    return [
      { item: 'repo:1', list: 'trending.week', category: 'all', rank: 3 },
      { item: 'repo:2', list: 'rising', category: 'ai', rank: 2 },
    ]
  }
  const topPage = page({ p: 'repo/o/top', n: 'o/top', repo: 'o/top' })
  const rankedLongTail = page({ p: 'repo/o/graduated', n: 'o/graduated', repo: 'o/graduated' })
  const unrankedLongTail = page({ p: 'repo/o/never-ranked', n: 'o/never-ranked', repo: 'o/never-ranked' })

  const res = await buildCards(out, cache, [topPage], ['repo:1'], [], [], NOW, {
    longTailPages: [rankedLongTail, unrankedLongTail],
    longTailItems: ['repo:2', 'repo:3'],
    loadAllBestRanks: loadAll,
  })
  assert.equal(d1Calls, 1)
  assert.equal(res.ranked, 2)
  assert.equal(res.longTailRanked, 1)

  const cards = readAllCards(out)
  // Top item keeps stored best rank even with current = [].
  assert.equal(cards['repo/o/top'].b, '#3 trending this week')
  // Ranked long-tail item keeps badge rank, OG card, and click-tracking gh/ key.
  assert.equal(cards['repo/o/graduated'].b, '#2 rising in AI & agents')
  assert.equal(cards['repo/o/graduated'].r, '#2 rising in AI & agents')
  assert.deepEqual(cards['gh/o/graduated'], { k: 'GitHub', n: 'o/graduated' })
  // Unranked long-tail item is NOT written to shards (keeps shard sizes bounded).
  assert.equal(cards['repo/o/never-ranked'], undefined)
  assert.equal(cards['gh/o/never-ranked'], undefined)

  // Second call on the same UTC day reads from day cache (0 extra D1 reads) and merges a new better rank.
  const merged = await pageBestRanks(cache, [{ item: 'repo:2', list: 'rising', category: 'ai', rank: 1 }], NOW, loadAll)
  assert.equal(d1Calls, 1)
  assert.equal(bestPerItem(merged).get('repo:2')?.rank, 1)
})
