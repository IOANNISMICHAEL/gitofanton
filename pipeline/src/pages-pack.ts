// Packed static JSON shards for long-tail item pages and redirects (phase 2 steps 3-4):
// web/public/data/pages/NNNN.json (PAGE_SHARDS files). The Worker loads one shard per request
// from ASSETS (0 D1 reads) and renders full HTML or a 301 redirect.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PageData } from './items.ts'
import { log } from './util.ts'

/** Must match worker/src/pages.ts. */
export const PAGE_SHARDS = 2000

/** FNV-1a over UTF-16 code units, mod PAGE_SHARDS. Must match worker/src/pages.ts. */
export function pageShardOf(path: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < path.length; i++) {
    h ^= path.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h % PAGE_SHARDS
}

export type RedirectEntry = { to: string }
export type PageShardEntry = PageData | RedirectEntry
export type PageShard = { g: string; e: Record<string, PageShardEntry> }

/**
 * Packs long-tail item pages and permanent-URL redirects into PAGE_SHARDS static JSON files
 * under `<outDir>/data/pages/NNNN.json`. Writes every shard (empty ones too) so the Worker
 * never gets a 404 for a valid shard index.
 */
export function writePageShards(
  outDir: string,
  longTail: PageData[],
  redirects: Record<string, string>,
  generatedAt: string,
) {
  const dir = join(outDir, 'data', 'pages')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })

  const buckets: Record<string, PageShardEntry>[] = Array.from({ length: PAGE_SHARDS }, () => ({}))
  for (const page of longTail) {
    buckets[pageShardOf(page.p)][page.p] = page
  }
  let redirectCount = 0
  for (const [from, to] of Object.entries(redirects)) {
    const bucket = buckets[pageShardOf(from)]
    // Live item data always wins over a stale redirect.
    if (!Object.hasOwn(bucket, from)) {
      bucket[from] = { to }
      redirectCount++
    }
  }

  let totalBytes = 0
  let maxBytes = 0
  for (let i = 0; i < PAGE_SHARDS; i++) {
    const body = JSON.stringify({ g: generatedAt, e: buckets[i] } satisfies PageShard)
    const bytes = Buffer.byteLength(body, 'utf8')
    totalBytes += bytes
    if (bytes > maxBytes) maxBytes = bytes
    writeFileSync(join(dir, `${String(i).padStart(4, '0')}.json`), body)
  }

  log('page-shards', {
    longTail: longTail.length,
    redirects: redirectCount,
    shards: PAGE_SHARDS,
    avgBytes: Math.round(totalBytes / PAGE_SHARDS),
    maxBytes,
  })
  return { longTail: longTail.length, redirects: redirectCount, shards: PAGE_SHARDS, avgBytes: Math.round(totalBytes / PAGE_SHARDS), maxBytes }
}
