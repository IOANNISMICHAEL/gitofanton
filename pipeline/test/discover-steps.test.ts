import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertWriteBudget, d1, D1LimitError, d1Usage, initWriteBudget, ReadCapError, setReadCap } from '../src/cf.ts'
import { DISCOVER_READ_CAP, DISCOVER_STEP_READ_CAPS } from '../src/config.ts'
import { runSteps, type DiscoverStep } from '../src/discover-steps.ts'
import { fakeD1 } from './d1-fake.ts'

const cap = DISCOVER_STEP_READ_CAPS['resolve-repos']

test('a step over its read allowance stops alone: its next query is refused, later steps run', async (t) => {
  const fake = fakeD1(t)
  let finished = false
  const ran: string[] = []
  await runSteps([
    ['resolve-repos', async () => {
      fake.rowsRead = cap
      await d1('SELECT 1') // reaches the allowance: its result is still used
      ran.push('first query')
      fake.rowsRead = 1
      await d1('SELECT 2')
      finished = true
    }],
    ['agents', async () => void ran.push(`agents ${(await d1('SELECT 3')).results.length}`)],
    ['reclassify', async () => void ran.push(`reclassify ${(await d1('SELECT 4')).results.length}`)],
  ])
  assert.equal(finished, false)
  assert.deepEqual(ran, ['first query', 'agents 1', 'reclassify 1'])
  assert.deepEqual(fake.queries.map((q) => q.sql), ['SELECT 1', 'SELECT 3', 'SELECT 4'])
})

test("the run's total read cap holds across steps", async (t) => {
  const fake = fakeD1(t)
  t.after(() => setReadCap(Infinity))
  const before = d1Usage().readThisRun
  setReadCap(before + 100)
  fake.rowsRead = 60
  const one = async () => void (await d1('SELECT 1'))
  let started = false
  await runSteps([['agents', one], ['skills', one], ['reclassify', async () => void (started = true)]])
  assert.equal(started, false) // nothing left to read: not even started
  assert.equal(fake.queries.length, 2) // 120 of 100: over by at most the last query
  await assert.rejects(one, ReadCapError)
})

test("Cloudflare's daily limit stops the remaining steps", async (t) => {
  const fake = fakeD1(t)
  const ran: string[] = []
  const steps: DiscoverStep[] = [
    ['resolve-repos', async () => {
      fake.limitReached = true
      await assert.rejects(() => d1('SELECT 1'), D1LimitError)
      await d1('SELECT 1')
    }],
    ['agents', async () => void ran.push('agents')],
  ]
  await runSteps(steps) // a clean stop, not a failure
  assert.deepEqual(ran, [])
})

test('the daily write guard stops the remaining steps', async (t) => {
  fakeD1(t)
  t.after(() => initWriteBudget(0))
  initWriteBudget(90, 100)
  const ran: string[] = []
  await runSteps([
    ['agents', async () => assertWriteBudget(11)],
    ['skills', async () => void ran.push('skills')],
  ])
  assert.deepEqual(ran, [])
})

test('any other error still fails the run', async (t) => {
  fakeD1(t)
  const ran: string[] = []
  await assert.rejects(
    runSteps([
      ['agents', async () => { throw new Error('GitHub 502') }],
      ['skills', async () => void ran.push('skills')],
    ]),
    /\[agents\] GitHub 502/,
  )
  assert.deepEqual(ran, [])
})

test('no single step may use the whole run', () => {
  for (const [name, rows] of Object.entries(DISCOVER_STEP_READ_CAPS)) assert.ok(rows <= DISCOVER_READ_CAP / 2, name)
})

test('progress is saved after every step, including one stopped by its cap', async (t) => {
  fakeD1(t)
  const saved: string[] = []
  let last = ''
  await runSteps(
    [['agents', async () => void (last = 'agents')], ['skills', async () => { last = 'skills'; throw new ReadCapError('cap') }]],
    async () => void saved.push(last),
  )
  assert.deepEqual(saved, ['agents', 'skills'])
})
