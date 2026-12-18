import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepareRollover, prevDayShare, rollingTodayGain } from '../src/rollover.ts'
import { rank, type Scored } from '../src/score.ts'
import { emptyState, type State, type Tracked } from '../src/state.ts'
import { BURST_MIN_DAY_GAIN } from '../src/config.ts'
import { gunzipJson, gzipJson } from '../src/util.ts'

const tracked = (stars: number, forks: number, startStars: number, startForks: number): Tracked => [
  'R_node',
  stars,
  forks,
  startStars,
  startForks,
  20800,
  0,
  0,
]

function makeScored(id: number, fullName: string, stars: number, todayGain: number): Scored {
  return {
    id,
    fullName,
    description: null,
    language: 'TypeScript',
    topics: [],
    avatarUrl: null,
    createdAt: '2026-01-01T00:00:00Z',
    pushedAt: '2026-12-05T00:00:00Z',
    category: 'ai',
    stars,
    gain: { today: todayGain, week: todayGain, month: todayGain, all: todayGain },
    forks: { today: 1, week: 5, month: 10, all: 50 },
    activity7: 10,
    isFork: false,
    isArchived: false,
    hidden: false,
    flag: null,
  }
}

test('rollover with no gap matches normal 1-day behaviour and adds no gaps entry', () => {
  // Simulate loading state persisted before `gaps` existed.
  const state = gunzipJson<State>(gzipJson(emptyState('2026-12-10')))
  state.repos = {
    '1': tracked(112, 13, 100, 10), // +12 stars, +3 forks
    '2': tracked(52, 4, 50, 4), // +2 stars (< DAILY_MIN_STARS, still in prevDay)
    '3': tracked(79, 5, 80, 6), // -1 star (omitted from prevDay and rows)
  }
  state.activity['2026-12-10'] = { '1': [0, 0, 5, 2] }

  const res = prepareRollover(state, '2026-12-11')
  assert.equal(res.day, '2026-12-10')
  assert.equal(res.elapsed, 1)
  assert.deepEqual(res.missed, [])
  assert.deepEqual(res.prevDay, { '1': 12, '2': 2 })
  assert.deepEqual(res.rows, [[1, '2026-12-10', 12, 3, 2, 5]])
  assert.equal(state.gaps, undefined)
  assert.deepEqual(state.repos['1'].slice(1, 5), [112, 13, 112, 13])
  assert.deepEqual(state.repos['2'].slice(1, 5), [52, 4, 52, 4])
  assert.deepEqual(state.repos['3'].slice(1, 5), [79, 5, 79, 5])
})

test('rollover across 1-, 2- and 3-day gaps (including month boundary) divides prevDay, writes one full row, and preserves gaps', () => {
  // 1-day gap across Nov -> Dec boundary: state.day = 2026-11-30, today = 2026-12-02 (missed 2026-12-01, elapsed = 2).
  const s1 = emptyState('2026-11-30')
  s1.repos = { '10': tracked(121, 9, 100, 5) } // +21 stars -> Math.round(21 / 2) = 11
  const r1 = prepareRollover(s1, '2026-12-02')
  assert.equal(r1.elapsed, 2)
  assert.deepEqual(r1.missed, ['2026-12-01'])
  assert.deepEqual(r1.prevDay, { '10': 11 })
  assert.deepEqual(r1.rows, [[10, '2026-11-30', 21, 4, 0, 0]])
  assert.deepEqual(s1.gaps, { '2026-11-30': ['2026-12-01'] })
  assert.deepEqual(s1.repos['10'].slice(1, 5), [121, 9, 121, 9])

  // 2-day gap across Nov -> Dec boundary: state.day = 2026-11-29, today = 2026-12-02 (missed Nov 30 & Dec 1, elapsed = 3).
  const s2 = emptyState('2026-11-29')
  s2.repos = {
    '10': tracked(190, 8, 100, 6), // +90 -> 30/day
    '11': tracked(104, 2, 100, 2), // +4 (>= DAILY_MIN_STARS on full gain, 1/day)
    '12': tracked(101, 1, 100, 1), // +1 -> Math.round(1 / 3) = 0 (omitted from prevDay)
  }
  const r2 = prepareRollover(s2, '2026-12-02')
  assert.equal(r2.elapsed, 3)
  assert.deepEqual(r2.missed, ['2026-11-30', '2026-12-01'])
  assert.deepEqual(r2.prevDay, { '10': 30, '11': 1 })
  assert.deepEqual(r2.rows, [
    [10, '2026-11-29', 90, 2, 0, 0],
    [11, '2026-11-29', 4, 0, 0, 0],
  ])
  assert.deepEqual(s2.gaps, { '2026-11-29': ['2026-11-30', '2026-12-01'] })
  assert.deepEqual(s2.repos['10'].slice(1, 5), [190, 8, 190, 8])

  // 3-day gap on a state that already has an earlier gap, followed by a normal 1-day rollover.
  s1.day = '2026-12-02'
  s1.repos['10'] = tracked(361, 17, 121, 9) // +240 over 4 elapsed days -> 60/day
  const r3 = prepareRollover(s1, '2026-12-06')
  assert.equal(r3.elapsed, 4)
  assert.deepEqual(r3.missed, ['2026-12-03', '2026-12-04', '2026-12-05'])
  assert.deepEqual(r3.prevDay, { '10': 60 })
  assert.deepEqual(r3.rows, [[10, '2026-12-02', 240, 8, 0, 0]])
  assert.deepEqual(s1.gaps, {
    '2026-11-30': ['2026-12-01'],
    '2026-12-02': ['2026-12-03', '2026-12-04', '2026-12-05'],
  })
  assert.deepEqual(s1.repos['10'].slice(1, 5), [361, 17, 361, 17])

  // Subsequent normal rollover keeps earlier gaps and adds nothing for 2026-12-06.
  s1.day = '2026-12-06'
  s1.repos['10'][1] = 411
  const r4 = prepareRollover(s1, '2026-12-07')
  assert.deepEqual(r4.missed, [])
  assert.deepEqual(s1.gaps, {
    '2026-11-30': ['2026-12-01'],
    '2026-12-02': ['2026-12-03', '2026-12-04', '2026-12-05'],
  })
})

test('3-day gap acceptance: divided lump neither jumps steady repo ahead in today ranking nor exceeds BURST_MIN_DAY_GAIN', () => {
  // 3 missed days (Dec 2, 3, 4) → elapsed = 4 between 2026-12-01 and 2026-12-05.
  const state = emptyState('2026-12-01')
  // Repo 1 ("steady"): 80 stars/day → +320 lump across the 4 elapsed days (660 → 980).
  // Repo 2 ("hot"): 20 stars/day before (+80 across the 4 days, 805 → 885), then breaks out today.
  state.repos = {
    '1': tracked(980, 40, 660, 32),
    '2': tracked(885, 30, 805, 25),
  }
  const { prevDay } = prepareRollover(state, '2026-12-05')
  state.day = '2026-12-05'

  // Six hours into 2026-12-05: steady gains its normal +20 (total 1000); hot gains +115 (total 1000).
  const now = new Date('2026-12-05T06:00:00Z')
  const share = prevDayShare(now, '2026-12-05')
  const steadyToday = rollingTodayGain(20, prevDay['1'] ?? 0, share)
  const hotToday = rollingTodayGain(115, prevDay['2'] ?? 0, share)
  const undividedSteadyToday = rollingTodayGain(20, 320, share)

  assert.ok(undividedSteadyToday >= BURST_MIN_DAY_GAIN, `expected undivided lump (${undividedSteadyToday}) >= ${BURST_MIN_DAY_GAIN}`)
  assert.ok(steadyToday < BURST_MIN_DAY_GAIN, `expected divided gain (${steadyToday}) < ${BURST_MIN_DAY_GAIN}`)

  const ranked = rank('trending', [makeScored(1, 'org/steady', 1000, steadyToday), makeScored(2, 'org/hot', 1000, hotToday)], 'today', now)
  assert.deepEqual(ranked.map((r) => r.id), [2, 1])
})
