// Sitemap lastmod (phase 0 step 12): when each item page and list last really changed, kept in D1
// (page_changes, migrations/0006). The site's sitemap uses it instead of one time for every URL.
// Owner rule (2026-12-18): an item changed when its description, category, last commit day, or star
// count moved by 1% or more from the stars at its last recorded change. A list changed when its members
// or their order changed; its lastmod is also never older than its newest member's.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { d1, d1BulkWrite, writeBudgetLeft } from './cf.ts'
import { PAGE_CHANGE_RESERVE_WRITES, PAGE_CHANGE_WRITE_FACTOR, PAGE_CHANGE_WRITES_PER_RUN } from './config.ts'
import { contentHash } from './tools.ts'
import { chunk, log } from './util.ts'

/** Star moves smaller than this share of the stars at the last change are not a change. */
export const STAR_CHANGE_SHARE = 0.01

export type ItemFields = { d: string | null; c: string; pu: string | null; s: number }
export type Stored = { hash: string; stars: number | null; changed_at: string }
export type Entry = { key: string; fields: ItemFields } | { key: string; members: string[] }
export type ChangeRow = [key: string, hash: string, stars: number | null, changedAt: string]

/** `stars`, or `base` while the move from it is under 1% (at least 1 star): a small move hashes the same. */
export function normStars(stars: number, base: number | null | undefined) {
  if (base == null) return stars
  return Math.abs(stars - base) < Math.max(1, Math.ceil(base * STAR_CHANGE_SHARE)) ? base : stars
}

const normText = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim()

/** Hash of the fields that count as a change; `baseStars` = stars at the item's last recorded change. */
export const itemHash = (f: ItemFields, baseStars: number | null) =>
  contentHash([normText(f.d), f.c, f.pu?.slice(0, 10) ?? null, normStars(f.s, baseStars)])

/** Hash of a list's members in order. */
export const listHash = (members: string[]) => contentHash(members)

/**
 * Compare this run's pages and lists with the stored rows. Unchanged keys keep their stored time; changed
 * and new ones get `nowIso`. At most `maxWrites` rows are written, in this order: changes to stored rows,
 * new lists, new items (the first fill). A changed stored row that isn't written still gets `nowIso` (it
 * really changed; the next run writes it); a new one that isn't written gets no time, so the sitemap
 * falls back to the data time, as before.
 */
export function detectChanges(entries: Entry[], stored: Map<string, Stored>, nowIso: string, maxWrites = Infinity) {
  const changedAt = new Map<string, string>()
  const tiers: ChangeRow[][] = [[], [], []]
  for (const e of entries) {
    const old = stored.get(e.key)
    const isList = 'members' in e
    const now = isList ? listHash(e.members) : itemHash(e.fields, old?.stars ?? null)
    if (old && old.hash === now) {
      changedAt.set(e.key, old.changed_at)
      continue
    }
    // Re-based on the current stars, so the next 1% is measured from here.
    const row: ChangeRow = isList ? [e.key, now, null, nowIso] : [e.key, itemHash(e.fields, e.fields.s), e.fields.s, nowIso]
    tiers[old ? 0 : isList ? 1 : 2].push(row)
  }
  const writes = tiers.flat().slice(0, Math.max(0, maxWrites))
  for (const [key] of writes) changedAt.set(key, nowIso)
  for (const [key] of tiers[0]) changedAt.set(key, nowIso)
  const pending = tiers.flat().length - writes.length
  return { changedAt, writes, pending }
}

/** Stored rows for these keys: primary key lookups only, so rows read ~= keys found. */
export async function readPageChanges(keys: string[]) {
  const out = new Map<string, Stored>()
  for (const part of chunk(keys, 2000)) {
    const r = await d1<Stored & { key: string }>(
      'SELECT key, hash, stars, changed_at FROM page_changes WHERE key IN (SELECT value FROM json_each(?1))',
      [JSON.stringify(part)],
    )
    for (const row of r.results) out.set(row.key, { hash: row.hash, stars: row.stars, changed_at: row.changed_at })
  }
  return out
}

const UPSERT_CHANGES = `
INSERT INTO page_changes (key, hash, stars, changed_at)
SELECT value->>0, value->>1, value->>2, value->>3 FROM json_each(?1) WHERE true
ON CONFLICT(key) DO UPDATE SET hash = excluded.hash, stars = excluded.stars, changed_at = excluded.changed_at`

/** Through the write guard (cf.ts). */
export const writePageChanges = (rows: ChangeRow[]) => d1BulkWrite(UPSERT_CHANGES, rows, 1000, PAGE_CHANGE_WRITE_FACTOR)

/** Rows this run may write: the per-run cap, keeping PAGE_CHANGE_RESERVE_WRITES of the day's guard. */
export const affordableWrites = () => Math.max(0, Math.min(PAGE_CHANGE_WRITES_PER_RUN, Math.floor((writeBudgetLeft() - PAGE_CHANGE_RESERVE_WRITES) / PAGE_CHANGE_WRITE_FACTOR)))

type ListItem = { id?: number; ty?: string; n?: string }

/** A list member's key: the item's page_changes key when it has an id (repo or tool). */
export const memberKey = (i: ListItem) => (i.id != null ? `${i.ty === 'repo' ? 'repo' : 'tool'}:${i.id}` : `${i.ty}:${i.n}`)

function jsonFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((e) => {
    const p = join(dir, e)
    return statSync(p).isDirectory() ? jsonFiles(p) : p.endsWith('.json') ? [p] : []
  })
}

/** Every list file the site renders as a page (views, toolbox lists, radars), keyed by path under `dataDir`. */
export function readLists(dataDir: string): { rel: string; members: string[] }[] {
  const out: { rel: string; members: string[] }[] = []
  for (const sub of ['lists', 'toolbox', 'radar']) {
    for (const p of jsonFiles(join(dataDir, sub))) {
      const j = JSON.parse(readFileSync(p, 'utf8')) as { items?: ListItem[] }
      if (!Array.isArray(j.items)) continue // toolbox/meta.json
      out.push({ rel: relative(dataDir, p).split('\\').join('/'), members: j.items.map(memberKey) })
    }
  }
  return out
}

/**
 * Item pages' and lists' last change: reads the stored rows, writes the changed ones (capped), and returns
 * the times. `items`: page_changes key -> fields. Lists without a recorded time are left out.
 */
export async function pageLastmods(items: Map<string, ItemFields>, lists: { rel: string; members: string[] }[], now: Date) {
  const entries: Entry[] = [...[...items].map(([key, fields]) => ({ key, fields })), ...lists.map((l) => ({ key: `list:${l.rel}`, members: l.members }))]
  const stored = await readPageChanges(entries.map((e) => e.key))
  const { changedAt, writes, pending } = detectChanges(entries, stored, now.toISOString(), affordableWrites())
  await writePageChanges(writes)
  const listTimes: Record<string, string> = {}
  for (const l of lists) {
    const own = changedAt.get(`list:${l.rel}`)
    if (!own) continue
    let newest = own
    for (const m of l.members) {
      const t = changedAt.get(m)
      if (t && t > newest) newest = t
    }
    listTimes[l.rel] = newest
  }
  log('lastmod', { items: items.size, lists: lists.length, stored: stored.size, written: writes.length, pending })
  return { items: changedAt, lists: listTimes }
}
