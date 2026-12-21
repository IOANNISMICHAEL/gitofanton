// Weekly counts dump: protects core events (badge, click, mcp) from high-cardinality og eviction.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { COUNTS_DAY_LIMIT, countsSql, dumpCounts, type CountRow } from '../src/counts-dump.ts'
import { gunzipJson } from '../src/util.ts'

const NOW = new Date('2026-12-19T12:00:00Z') // Saturday -> dumps week 2026-12-07..2026-12-14

test('countsSql validates dates, limits, and scope filters', () => {
  assert.throws(() => countsSql("2026-12-07'; DROP", '2026-12-08'))
  assert.throws(() => countsSql('2026-12-07', '2026-12-08', 0))
  assert.throws(() => countsSql('2026-12-07', '2026-12-08', COUNTS_DAY_LIMIT + 1))
  assert.throws(() => countsSql('2026-12-07', '2026-12-08', 1.5))

  const core = countsSql('2026-12-07', '2026-12-08', COUNTS_DAY_LIMIT, 'core')
  assert.match(core, /AND blob1 != 'og'/)
  assert.match(core, new RegExp(`LIMIT ${COUNTS_DAY_LIMIT}\n`))

  const og = countsSql('2026-12-07', '2026-12-08', 123, 'og')
  assert.match(og, /AND blob1 = 'og'/)
  assert.match(og, /LIMIT 123\n/)
})

test('high-cardinality og rows never evict low-count badge, click, and mcp rows', async () => {
  const puts: Buffer[] = []
  const ogLimits: number[] = []
  const run = async (sql: string): Promise<CountRow[]> => {
    const day = sql.match(/toDateTime\('(\d{4}-\d{2}-\d{2})/)![1]
    if (sql.includes("blob1 != 'og'")) {
      return [
        { day, event: 'badge', path: 'repo/a/b', detail: 'light', n: 1 },
        { day, event: 'click', path: 'home', detail: 'a/b', n: 1 },
        { day, event: 'mcp', path: 'mcp', detail: 'get_trending', n: 2 },
      ]
    }
    const limit = Number(sql.match(/LIMIT (\d+)/)![1])
    ogLimits.push(limit)
    // Simulate >7k/day crawler flood on /og/ on Monday: hits the remaining og budget exactly.
    if (day === '2026-12-07') {
      return Array.from({ length: limit }, (_, i) => ({ day, event: 'og', path: `repo/o/r${i}`, detail: '', n: 10 }))
    }
    return [{ day, event: 'og', path: 'repo/o/top', detail: '', n: 4 }]
  }

  await dumpCounts(NOW, undefined, run, async (_k, v) => void puts.push(v))
  const dump = gunzipJson<{ rows: CountRow[]; truncated: boolean }>(puts[0])

  // Every day's og query receives COUNTS_DAY_LIMIT - 3 (the remaining daily budget).
  assert.equal(ogLimits.length, 7)
  assert.ok(ogLimits.every((l) => l === COUNTS_DAY_LIMIT - 3))
  assert.equal(dump.truncated, true)

  // Monday has at most COUNTS_DAY_LIMIT total rows, and ALL three low-count core events survived!
  const monRows = dump.rows.filter((r) => r.day === '2026-12-07')
  assert.equal(monRows.length, COUNTS_DAY_LIMIT)
  assert.deepEqual(
    monRows.filter((r) => r.event !== 'og').map((r) => `${r.event}:${r.n}`),
    ['badge:1', 'click:1', 'mcp:2'],
  )
})

test('when core events fill COUNTS_DAY_LIMIT, og query is skipped and week is marked truncated', async () => {
  const puts: Buffer[] = []
  const sqls: string[] = []
  const run = async (sql: string): Promise<CountRow[]> => {
    sqls.push(sql)
    const day = sql.match(/toDateTime\('(\d{4}-\d{2}-\d{2})/)![1]
    if (day === '2026-12-07' && sql.includes("blob1 != 'og'")) {
      return Array.from({ length: COUNTS_DAY_LIMIT }, (_, i) => ({ day, event: 'click', path: 'home', detail: `o/r${i}`, n: 1 }))
    }
    return []
  }

  await dumpCounts(NOW, undefined, run, async (_k, v) => void puts.push(v))
  const dump = gunzipJson<{ rows: CountRow[]; truncated: boolean }>(puts[0])
  assert.equal(dump.truncated, true)
  // Monday skipped the og query: 1 query for Monday + 2 queries each for Tue-Sun = 13 queries.
  assert.equal(sqls.length, 13)
  assert.ok(!sqls.some((s) => s.includes("2026-12-07 00:00:00") && s.includes("blob1 = 'og'")))
})
