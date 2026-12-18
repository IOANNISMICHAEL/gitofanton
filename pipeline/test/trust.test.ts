import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as trust from '../src/trust.ts'
import { burstVerdicts, excludedDays, loadBlocklist, makeBlocker, recordSpikes, type Spike } from '../src/trust.ts'
import { prepareRollover, type DailyStatsRow } from '../src/rollover.ts'
import { emptyState, type Windows } from '../src/state.ts'

const DAY = '2026-12-01'
const TODAY = '2026-12-02'
const normal = { day: DAY, elapsed: 1, hoursAfterMidnight: 0.5, excluded: new Set<string>() }
const covered = { today: TODAY, excluded: new Set<string>(), lastHour: `${TODAY}T00` }
// [id, day, stars, forks, pushes, issues]
const row = (id: number, stars: number, forks: number, pushes = 0, issues = 0): DailyStatsRow => [id, DAY, stars, forks, pushes, issues]
const sums = (s30: number): Windows['sums'][string] => [0, s30, 0, 0, 0, s30]

function verdicts(rows: DailyStatsRow[], s: Windows['sums']) {
  const t: Record<string, Spike[]> = {}
  recordSpikes(t, rows, s, normal)
  return burstVerdicts(t, covered)
}

test('organic growth with matching forks and activity is not flagged', () => {
  // A launch day: 600 stars, 60 forks, 40 issues/PRs/pushes on a repo that usually gets ~5 a day.
  const { flags, spikes } = verdicts([row(1, 600, 60, 25, 15)], { 1: sums(150) })
  assert.equal(spikes, 1)
  assert.equal(flags.size, 0)
})

test('a spike with no forks or activity is flagged', () => {
  const { flags } = verdicts([row(1, 600, 1, 0, 0)], { 1: sums(150) })
  assert.equal(flags.get('1'), 'Burst: +600 stars on 2026-12-01 (120× its usual day) with 1 new fork and 0 issues, PRs or pushes')
})

test('a simulated 3-day gap with a catch-up day does not trip the burst check', () => {
  // Runs stop on 28 Nov; the next run is on 2 Dec. The rollover books 4 days of stars (with no forks)
  // onto 28 Nov and records 29 Nov-1 Dec as gaps.
  const state = emptyState('2026-11-28')
  state.repos['1'] = ['R_1', 10_000 + 4 * 300, 500, 10_000, 500, 20800, 0, 0]
  const { day, elapsed, rows } = prepareRollover(state, TODAY)
  assert.equal(elapsed, 4)
  const excluded = excludedDays(state.gaps)
  const t: Record<string, Spike[]> = {}
  assert.equal(recordSpikes(t, rows, { 1: sums(300) }, { day, elapsed, hoursAfterMidnight: 0.5, excluded }), 0)
  assert.equal(burstVerdicts(t, { ...covered, excluded }).flags.size, 0)
  // A spike stored on a missed day that was filled late is dropped, not judged.
  const late: Record<string, Spike[]> = { 1: [{ d: '2026-11-30', s: 900, f: 0, a: 0, b: 2 }] }
  assert.equal(burstVerdicts(late, { ...covered, excluded }).flags.size, 0)
})

test('the new-account and coordination checks no longer exist', () => {
  const t = trust as Record<string, unknown>
  for (const name of ['judge', 'coordinated', 'pickCandidates', 'busiestHour', 'youngIds', 'NEW_ACCOUNT_SHARE', 'COORDINATED_SHARE']) {
    assert.equal(t[name], undefined, name)
  }
})

test('blocklist matches whole words in names and descriptions', () => {
  const blocked = makeBlocker(loadBlocklist())
  assert.equal(blocked({ fullName: 'BreezeSolicitorMap/undress.ai', description: null }), true)
  assert.equal(blocked({ fullName: 'massgravel/Microsoft-Activation-Scripts', description: 'Open-source Windows and Office activator' }), true)
  assert.equal(blocked({ fullName: 'detailyang/awesome-cheatsheet', description: 'A cheat sheet collection' }), false)
  assert.equal(blocked({ fullName: 'notAI-tech/NudeNet', description: 'Lightweight nudity detection' }), false)
  assert.equal(blocked({ fullName: 'o/porntool', description: null }), false) // substring, not a word
})
