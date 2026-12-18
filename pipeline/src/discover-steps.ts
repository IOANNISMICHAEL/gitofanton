// Runs the discovery steps in order, each inside its own D1 read allowance (config.ts).
import { d1Usage, readBudgetLeft, ReadCapError, startStepReads, WriteBudgetError } from './cf.ts'
import { DISCOVER_STEP_READ_CAPS } from './config.ts'
import { step } from './util.ts'

export type DiscoverStep = [name: keyof typeof DISCOVER_STEP_READ_CAPS, fn: () => Promise<unknown>]

/**
 * A step that uses up its read allowance stops alone; the steps after it still run. The daily write
 * guard and Cloudflare's own daily limit (D1LimitError) end the run cleanly. Anything else is a failure.
 */
export async function runSteps(steps: DiscoverStep[], afterStep: () => Promise<void> = async () => {}) {
  for (const [name, fn] of steps) {
    const before = d1Usage()
    startStepReads(DISCOVER_STEP_READ_CAPS[name])
    // Don't spend minutes on GitHub when D1 would refuse the first query.
    if (readBudgetLeft() <= 0) {
      console.log(`::notice::${name}: skipped, this run's D1 reads are used up`)
      continue
    }
    try {
      await step(name, fn)
    } catch (e) {
      if (e instanceof ReadCapError) {
        console.log(`::notice::${name}: ${e.message}; it continues on the next run, the other steps still run`)
      } else if (e instanceof WriteBudgetError) {
        console.log(`::notice::${name}: ${e.message}; the remaining steps continue on the next run`)
        break
      } else throw e
    } finally {
      startStepReads(Infinity)
      // Saved after each step, so a job killed at its time limit keeps what it did and what it read.
      await afterStep()
      // Per-step D1 use, public, so the heavy step is visible without the log.
      const after = d1Usage()
      console.log(`::notice::D1 ${name}: ${(after.readThisRun - before.readThisRun).toLocaleString('en-US')} read, ${(after.writtenThisRun - before.writtenThisRun).toLocaleString('en-US')} written`)
    }
  }
}
