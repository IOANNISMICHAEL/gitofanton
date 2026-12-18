import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeD1 } from './d1-fake.ts'
import { initWriteBudget } from '../src/cf.ts'
import { restStats } from '../src/github.ts'
import { BACKFILL_ID, fillGaps, gapDaysFor, historyByDay, type HistoryWeek } from '../src/gap-fill.ts'
import { readHistoryCached } from '../src/items.ts'
import { prepareRollover, prevDayShare, rollingTodayGain } from '../src/rollover.ts'
import { rank, type Scored } from '../src/score.ts'
import { emptyState, type State, type Tracked } from '../src/state.ts'

// Real response for ccch1mneyyy/dsh-Go (week of Sun 2026-11-29), fetched 2026-12-18.
const DSH_WEEK: HistoryWeek = { week: 1795910400, total: 4831, days: [603, 820, 838, 685, 609, 568, 708] }
const DSH_PREV: HistoryWeek = { week: 1795305600, total: 4290, days: [592, 576, 546, 688, 674, 575, 639] }

const tracked = (stars: number, start: number): Tracked => ['R_node', stars, 5, start, 5, 20800, 0, 0]
const week = (sunday: string, days: number[]): HistoryWeek => ({ week: Date.parse(`${sunday}T00:00:00Z`) / 1000, total: days.reduce((a, b) => a + b, 0), days })

/** A fake D1 plus a fake GitHub REST answering star history from `histories` (owner/name → body or HTTP status). */
function setup(t: TestContext, histories: Record<string, HistoryWeek[] | number | object>, remaining = 4000) {
  const fake = fakeD1(t)
  initWriteBudget(0)
  restStats.remaining = -1 // module state: a previous test may have left it low
  const calls: string[] = []
  fake.other = (url) => {
    const m = /\/repos\/(.+)\/stargazers\/history$/.exec(url)
    if (!m) throw new Error(`unexpected request: ${url}`)
    calls.push(m[1])
    const h = histories[m[1]]
    const headers = { 'x-ratelimit-remaining': String(remaining) }
    if (h === undefined || h === 404) return Response.json({ message: 'Not Found' }, { status: 404, headers })
    if (typeof h === 'number') return Response.json({ message: 'err' }, { status: h, headers })
    return Response.json(h, { headers })
  }
  const insert = fake.db.prepare('INSERT INTO daily_stats (repo_id, day, stars, forks, pushes, issues) VALUES (?, ?, ?, ?, ?, ?)')
  const rowsOf = (id: number) =>
    fake.db.prepare('SELECT day, stars, forks FROM daily_stats WHERE repo_id = ? ORDER BY day').all(id).map((r) => [r.day, r.stars, r.forks])
  return { fake, calls, insert, rowsOf }
}

/** A rollover over `missed` days with the lump row written the way run.ts writes it. */
function rollover(ins: ReturnType<typeof setup>['insert'], day: string, today: string, repos: Record<string, Tracked>) {
  const state = emptyState(day)
  state.repos = repos
  const r = prepareRollover(state, today)
  for (const row of r.rows) ins.run(...row)
  state.day = today
  return { state, ...r }
}

test('historyByDay maps each week index to its UTC day; non-arrays are not history', () => {
  const m = historyByDay([DSH_WEEK])!
  assert.equal(m.get('2026-11-29'), 603)
  assert.equal(m.get('2026-11-30'), 820)
  assert.equal(m.get('2026-12-03'), 609)
  assert.equal(m.get('2026-12-05'), 708)
  assert.equal(historyByDay({}), null)
  assert.equal(historyByDay([{ week: 'x' }]), null)
})

test('1-, 2- and 3-day gaps are filled from history and the lump day is replaced', async (t) => {
  const h = { 'o/a': [week('2026-12-06', [9, 8, 7, 6, 5, 4, 3]), week('2026-11-29', [10, 11, 12, 13, 14, 15, 16])] }
  const io = setup(t, h)
  // 1-day gap: lump on 1 Dec covers 1+2 Dec. 2-day gap: lump on 3 Dec covers 3-5 Dec. 3-day gap: lump on 6 Dec covers 6-9 Dec.
  const cases: [string, string, number, number][] = [
    ['2026-12-01', '2026-12-03', 12 + 13, 1],
    ['2026-12-03', '2026-12-06', 14 + 15 + 16, 2],
    ['2026-12-06', '2026-12-10', 9 + 8 + 7 + 6, 3],
  ]
  for (const [day, today, lump, gapDays] of cases) {
    io.fake.db.exec('DELETE FROM daily_stats')
    const { state, missed } = rollover(io.insert, day, today, { '1': tracked(100 + lump, 100) })
    assert.equal(missed.length, gapDays)
    assert.deepEqual(state.gapFill![day].queue, [1])
    assert.deepEqual(gapDaysFor(state.gapFill, 1), missed)
    state.backfill1129 = 'done'
    const changed = await fillGaps(state, { today, names: new Map([[1, 'o/a']]), pageRepoIds: [1] })
    assert.deepEqual([...changed], [1])
    const byDay = historyByDay(h['o/a'])!
    // The lump day gets its true count; every missed day gets a row of its own.
    assert.deepEqual(io.rowsOf(1), [day, ...missed].map((d) => [d, byDay.get(d), 0]))
    assert.equal(state.gapFill![day], undefined, 'job removed once filled')
    assert.equal(state.gaps?.[day], undefined, 'gap removed from state once filled')
    assert.deepEqual(gapDaysFor(state.gapFill, 1), [])
  }
})

test('lump day row is overwritten with the true count, keeping forks and activity; days under 3 are deleted', async (t) => {
  const io = setup(t, { 'o/a': [week('2026-11-29', [0, 2, 40, 1, 0, 0, 0])] })
  const state = emptyState('2026-12-01')
  state.backfill1129 = 'done'
  state.gaps = { '2026-11-30': ['2026-12-01', '2026-12-02'] }
  state.gapFill = { '2026-11-30': { days: ['2026-11-30', '2026-12-01', '2026-12-02'], missed: ['2026-12-01', '2026-12-02'], queue: [1], failed: [] } }
  io.insert.run(1, '2026-11-30', 43, 7, 3, 2) // lump: 2 + 40 + 1, forks 7, pushes 3, issues 2
  await fillGaps(state, { today: '2026-12-03', names: new Map([[1, 'o/a']]), pageRepoIds: [] })
  const rows = io.fake.db.prepare('SELECT day, stars, forks, pushes, issues FROM daily_stats WHERE repo_id = 1 ORDER BY day').all()
  // 30 Nov had 2 (< 3): lump row deleted; 1 Dec 40 inserted; 2 Dec 1 not stored.
  assert.deepEqual(rows.map((r) => [r.day, r.stars, r.forks]), [['2026-12-01', 40, 0]])
  assert.equal(state.gapFill['2026-11-30'], undefined)

  // Same again with a true count >= 3 on the lump day: forks/pushes/issues stay.
  io.insert.run(2, '2026-11-30', 43, 7, 3, 2)
  state.gapFill = { x: { days: ['2026-11-30'], missed: [], queue: [2], failed: [] } }
  io.fake.other = () => Response.json([week('2026-11-29', [0, 30, 0, 0, 0, 0, 0])], { headers: { 'x-ratelimit-remaining': '4000' } })
  await fillGaps(state, { today: '2026-12-03', names: new Map([[2, 'o/b']]), pageRepoIds: [] })
  assert.deepEqual({ ...io.fake.db.prepare('SELECT stars, forks, pushes, issues FROM daily_stats WHERE repo_id = 2').get() }, { stars: 30, forks: 7, pushes: 3, issues: 2 })
})

test('repos without history (404) or with too-short history keep their gap and rows', async (t) => {
  const io = setup(t, { 'o/none': 404, 'o/young': [week('2026-12-06', [5, 5, 5, 5, 5, 5, 5])] })
  const { state, missed } = rollover(io.insert, '2026-12-03', '2026-12-07', { '1': tracked(150, 100), '2': tracked(130, 100) })
  state.backfill1129 = 'done'
  const names = new Map([[1, 'o/none'], [2, 'o/young']])
  const changed = await fillGaps(state, { today: '2026-12-07', names, pageRepoIds: [] })
  assert.equal(changed.size, 0)
  assert.deepEqual(state.gapFill!['2026-12-03'].failed.sort(), [1, 2])
  assert.deepEqual(state.gapFill!['2026-12-03'].queue, [])
  assert.deepEqual(gapDaysFor(state.gapFill, 1), missed)
  assert.deepEqual(gapDaysFor(state.gapFill, 2, '2026-12-05'), ['2026-12-05', '2026-12-06'])
  assert.deepEqual(io.rowsOf(1), [['2026-12-03', 50, 0]], 'lump row untouched')
  assert.ok(state.gaps!['2026-12-03'], 'gap kept while repos without history still need it')

  // Once its last missed day leaves the 90-day chart window the job and gap are dropped.
  await fillGaps(state, { today: '2027-03-15', names, pageRepoIds: [] })
  assert.equal(state.gapFill!['2026-12-03'], undefined)
  assert.equal(state.gaps!['2026-12-03'], undefined)
})

test('a response that is not ready is retried on later runs, then counted as no history', async (t) => {
  const io = setup(t, { 'o/a': {} })
  const state = emptyState('2026-12-07')
  state.backfill1129 = 'done'
  state.gapFill = { d: { days: ['2026-12-01', '2026-12-02'], missed: ['2026-12-02'], queue: [1], failed: [] } }
  const opts = { today: '2026-12-07', names: new Map([[1, 'o/a']]), pageRepoIds: [] }
  await fillGaps(state, opts)
  await fillGaps(state, opts)
  assert.deepEqual(state.gapFill.d.queue, [1])
  assert.deepEqual(state.gapFill.d.tries, { '1': 2 })
  await fillGaps(state, opts)
  assert.deepEqual(state.gapFill.d.queue, [])
  assert.deepEqual(state.gapFill.d.failed, [1])
})

test('per-run cap leaves the rest queued; the next run resumes; a spent REST budget stops early', async (t) => {
  const hist = [week('2026-11-29', [0, 0, 5, 6, 0, 0, 0])]
  const io = setup(t, { 'o/1': hist, 'o/2': hist, 'o/3': hist })
  const state = emptyState('2026-12-07')
  state.backfill1129 = 'done'
  state.gaps = { '2026-12-01': ['2026-12-02'] }
  state.gapFill = { '2026-12-01': { days: ['2026-12-01', '2026-12-02'], missed: ['2026-12-02'], queue: [1, 2, 3], failed: [] } }
  const names = new Map([[1, 'o/1'], [2, 'o/2'], [3, 'o/3']])
  await fillGaps(state, { today: '2026-12-07', names, pageRepoIds: [], cap: 2 })
  assert.deepEqual(io.calls, ['o/1', 'o/2'])
  assert.deepEqual(state.gapFill['2026-12-01'].queue, [3])
  assert.deepEqual(gapDaysFor(state.gapFill, 3), ['2026-12-02'])

  // REST core limit reached (403 with 0 remaining): nothing is lost, the repo stays queued.
  io.fake.other = () => Response.json({ message: 'rate limit' }, { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
  await fillGaps(state, { today: '2026-12-07', names, pageRepoIds: [] })
  assert.deepEqual(state.gapFill['2026-12-01'].queue, [3])

  // Budget back on the next run (a new process): it finishes the job and removes the gap.
  restStats.remaining = -1
  io.fake.other = () => Response.json(hist, { headers: { 'x-ratelimit-remaining': '4000' } })
  await fillGaps(state, { today: '2026-12-07', names, pageRepoIds: [] })
  assert.equal(state.gapFill['2026-12-01'], undefined)
  assert.equal(state.gaps['2026-12-01'], undefined)
  assert.deepEqual(io.rowsOf(3), [['2026-12-01', 5, 0], ['2026-12-02', 6, 0]])
})

test('no room under the D1 write guard: nothing is fetched or written', async (t) => {
  const io = setup(t, { 'o/1': [week('2026-11-29', [0, 0, 5, 6, 0, 0, 0])] })
  initWriteBudget(54_999)
  const state = emptyState('2026-12-07')
  state.backfill1129 = 'done'
  state.gapFill = { a: { days: ['2026-12-01', '2026-12-02'], missed: ['2026-12-02'], queue: [1], failed: [] } }
  await fillGaps(state, { today: '2026-12-07', names: new Map([[1, 'o/1']]), pageRepoIds: [] })
  assert.deepEqual(io.calls, [])
  assert.deepEqual(state.gapFill.a.queue, [1])
})

test('acceptance: the 29 Nov-3 Dec backfill gives dsh-go its real days, no false +0 on 30 Nov, 2 Dec, 3 Dec', async (t) => {
  const DSH = 1_100_000_001
  const QUIET = 1_100_000_002 // has a page but no row in the window: gained under 3 a day, needs no call
  const io = setup(t, { 'ccch1mneyyy/dsh-Go': [DSH_WEEK, DSH_PREV] })
  // What the old rollover stored: 29 Nov = 29+30 Nov, 1 Dec = 1-3 Dec, nothing on 30 Nov, 2 Dec, 3 Dec.
  io.insert.run(DSH, '2026-11-28', 674, 9, 0, 0)
  io.insert.run(DSH, '2026-11-29', 603 + 820, 9, 0, 0)
  io.insert.run(DSH, '2026-12-01', 838 + 685 + 609, 9, 0, 0)
  io.insert.run(DSH, '2026-12-04', 568, 9, 0, 0)
  const state: State = emptyState('2026-12-18')
  const names = new Map([[DSH, 'ccch1mneyyy/dsh-Go'], [QUIET, 'o/quiet']])

  // Before the backfill the page data marks the three missed days as gaps (not +0).
  await fillGaps(state, { today: '2026-12-18', names, pageRepoIds: [DSH, QUIET], cap: 0 })
  assert.equal(state.backfill1129, 'done')
  assert.deepEqual(state.gapFill![BACKFILL_ID].queue, [DSH])
  assert.deepEqual(gapDaysFor(state.gapFill, DSH), ['2026-11-30', '2026-12-02', '2026-12-03'])
  assert.deepEqual(gapDaysFor(state.gapFill, QUIET), [])

  // The next run repairs it, and the job is created only once.
  const changed = await fillGaps(state, { today: '2026-12-18', names, pageRepoIds: [DSH, QUIET] })
  assert.deepEqual([...changed], [DSH])
  assert.deepEqual(io.calls, ['ccch1mneyyy/dsh-Go'])
  assert.equal(state.gapFill![BACKFILL_ID], undefined)
  await fillGaps(state, { today: '2026-12-18', names, pageRepoIds: [DSH, QUIET] })
  assert.equal(io.calls.length, 1, 'backfill runs once')

  // The item page reads exactly this history (same query and cache the page writer uses), with no gaps.
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'gap-fill-'))
  const hist = await readHistoryCached(dir, [DSH], new Date('2026-12-18T12:00:00Z'), changed)
  assert.deepEqual(hist.get(DSH), [
    ['2026-11-28', 674],
    ['2026-11-29', 603],
    ['2026-11-30', 820],
    ['2026-12-01', 838],
    ['2026-12-02', 685],
    ['2026-12-03', 609],
    ['2026-12-04', 568],
  ])
  assert.deepEqual(gapDaysFor(state.gapFill, DSH), [])
})

test('item-page history cache: repos the fill rewrote are read again the same day', async (t) => {
  const io = setup(t, {})
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'gap-fill-'))
  const now = new Date('2026-12-18T12:00:00Z')
  io.insert.run(1, '2026-12-10', 50, 0, 0, 0)
  assert.deepEqual((await readHistoryCached(dir, [1], now)).get(1), [['2026-12-10', 50]])
  io.fake.db.exec("UPDATE daily_stats SET stars = 7 WHERE repo_id = 1")
  assert.deepEqual((await readHistoryCached(dir, [1], now)).get(1), [['2026-12-10', 50]], 'cached for the day')
  assert.deepEqual((await readHistoryCached(dir, [1], now, new Set([1]))).get(1), [['2026-12-10', 7]])
})

function scored(id: number, todayGain: number): Scored {
  return {
    id, fullName: `org/r${id}`, description: null, language: 'TypeScript', topics: [], avatarUrl: null,
    createdAt: '2026-01-01T00:00:00Z', pushedAt: '2026-12-05T00:00:00Z', category: 'ai', stars: 1000,
    gain: { today: todayGain, week: todayGain, month: todayGain, all: todayGain },
    forks: { today: 1, week: 5, month: 10, all: 50 }, activity7: 10, isFork: false, isArchived: false, hidden: false, flag: null,
  }
}

test('a simulated 3-day gap, filled or not, does not move the daily ranking', async (t) => {
  // Three repos with steady per-day gains of 90, 60 and 30; the same six hours into the new day.
  const perDay = { '1': 30, '2': 90, '3': 60 }
  const sinceMidnight = { '1': 10, '2': 25, '3': 15 }
  const order = (prevDay: Record<string, number>, now: Date) => {
    const share = prevDayShare(now)
    const list = Object.keys(perDay).map((id) => scored(Number(id), rollingTodayGain(sinceMidnight[id as keyof typeof perDay], prevDay[id] ?? 0, share)))
    return rank('trending', list, 'today', now).map((r) => r.id)
  }
  const io = setup(t, {
    'org/r1': [week('2026-11-29', [0, 0, 0, 30, 30, 30, 30])],
    'org/r2': [week('2026-11-29', [0, 0, 0, 90, 90, 90, 90])],
    'org/r3': [week('2026-11-29', [0, 0, 0, 60, 60, 60, 60])],
  })
  const now = new Date('2026-12-06T06:00:00Z')

  // No gap: 1-day rollover 5 Dec → 6 Dec.
  const normal = emptyState('2026-12-05')
  normal.repos = Object.fromEntries(Object.entries(perDay).map(([id, g]) => [id, tracked(1000 + g, 1000)]))
  const base = order(prepareRollover(normal, '2026-12-06').prevDay, now)

  // 3 missed days: rollover 2 Dec → 6 Dec books 4 days of gains on 2 Dec.
  const { state } = rollover(io.insert, '2026-12-02', '2026-12-06', Object.fromEntries(Object.entries(perDay).map(([id, g]) => [id, tracked(1000 + 4 * g, 1000)])))
  const prevBefore = structuredClone(state.prevDay)
  assert.deepEqual(order(state.prevDay!, now), base)

  state.backfill1129 = 'done'
  await fillGaps(state, { today: '2026-12-06', names: new Map([[1, 'org/r1'], [2, 'org/r2'], [3, 'org/r3']]), pageRepoIds: [] })
  assert.deepEqual(state.prevDay, prevBefore, 'the fill never touches the rolling-today input')
  assert.deepEqual(order(state.prevDay!, now), base)
  assert.deepEqual(io.rowsOf(2).map((r) => r[1]), [90, 90, 90, 90])
})
