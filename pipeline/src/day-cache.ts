// D1 results that change at most once a day, kept in the pipeline cache (restored by data.yml) for the
// rest of the UTC day, so the number of data runs a day barely matters for D1 reads.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipJson, gzipJson } from './util.ts'

export const CACHE_DIR = process.env.PIPELINE_CACHE_DIR ?? '.cache/pipeline'

const path = (dir: string, name: string) => join(dir, `${name}.json.gz`)

/** The value saved under `name` on the same UTC `day`, else null (also for a corrupt file). */
export function readDayCache<T>(dir: string, name: string, day: string): T | null {
  if (!existsSync(path(dir, name))) return null
  try {
    const c = gunzipJson<{ day: string; value: T }>(readFileSync(path(dir, name)))
    return c.day === day ? c.value : null
  } catch {
    return null
  }
}

export function writeDayCache(dir: string, name: string, day: string, value: unknown) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path(dir, name), gzipJson({ day, value }))
}
