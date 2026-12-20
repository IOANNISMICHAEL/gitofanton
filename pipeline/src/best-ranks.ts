// Best rank ever per (item, list, category) (phase 0 step 0.8, migrations/0007): Phase 1 badges read it.
// Each data run ranks the lists exactly as the JSON writers do, reads the stored best ranks of the items
// in this run's top ranks (one indexed query per 1,000 items), and writes only new or better ranks.
import { BEST_RANK_DAILY_WRITES, BEST_RANK_RESERVE_WRITES, BEST_RANK_TOP_N, BEST_RANK_WRITE_FACTOR, BEST_RANK_WRITES_PER_RUN, CATEGORIES } from './config.ts'
import { d1, d1BulkWrite, writeBudgetLeft } from './cf.ts'
import { LISTS, LIST_WINDOWS, rank, type Scored } from './score.ts'
import { CATEGORY_FILE_SIZE, TOOLBOX_LISTS, listEntries, publisherCounts, rankTools } from './toolbox.ts'
import type { ToolRead } from './tools.ts'
import { chunk, log } from './util.ts'

export type RankRow = { item: string; list: string; category: string; rank: number }
export type BestRankRow = RankRow & { reached: string }

const key = (r: { item: string; list: string; category: string }) => `${r.item}\u0000${r.list}\u0000${r.category}`

/** Push 1-based ranks of the first `n` of `ranked`. */
function top<T>(out: RankRow[], ranked: T[], n: number, item: (x: T) => string, list: string, category: string) {
  for (let i = 0; i < Math.min(n, ranked.length); i++) out.push({ item: item(ranked[i]), list, category, rank: i + 1 })
}

/**
 * Ranks as the site shows them: the same ranking functions and filters as write-json.ts (repo lists,
 * every category; not the per-language views) and toolbox.ts (the trending sort only: the other sorts
 * are orderings, not achievements). Each view records at most as many ranks as its page shows.
 */
export function collectRanks(repos: Scored[], tools: ToolRead[], downloads: Map<number, number>, now: Date, topN = BEST_RANK_TOP_N): RankRow[] {
  const out: RankRow[] = []
  const repoItem = (r: Scored) => `repo:${r.id}`
  for (const list of LISTS) {
    for (const w of LIST_WINDOWS[list]) {
      const name = w ? `${list}.${w}` : list
      const ranked = rank(list, repos, w, now)
      top(out, ranked, topN, repoItem, name, 'all')
      for (const c of CATEGORIES) top(out, ranked.filter((r) => r.category === c), topN, repoItem, name, c)
    }
  }
  const byId = new Map(repos.map((s) => [s.id, s]))
  const publishers = publisherCounts(tools)
  for (const list of TOOLBOX_LISTS) {
    // Items with no growth this week follow the trending ones by stars: that position is not a trending rank.
    const ranked = rankTools(listEntries(list, tools, downloads, byId, publishers), 'trending')
    const firstFlat = ranked.findIndex((x) => !(x.repo && x.repo.gain.week > 0))
    const trendingOnly = firstFlat === -1 ? ranked : ranked.slice(0, firstFlat)
    const toolItem = (x: (typeof ranked)[number]) => `tool:${x.t.id}`
    top(out, trendingOnly, topN, toolItem, `${list}.trending`, 'all')
    for (const c of CATEGORIES) top(out, trendingOnly.filter((x) => x.t.category === c), Math.min(topN, CATEGORY_FILE_SIZE), toolItem, `${list}.trending`, c)
  }
  return out
}

const LOAD_CHUNK = 1000

/** Stored best ranks of these items: reads only their rows, by the primary key's first column. */
export async function loadBestRanks(items: string[]): Promise<Map<string, number>> {
  const stored = new Map<string, number>()
  for (const part of chunk([...new Set(items)], LOAD_CHUNK)) {
    const { results } = await d1<{ item: string; list: string; category: string; best_rank: number }>(
      'SELECT item, list, category, best_rank FROM best_ranks WHERE item IN (SELECT value FROM json_each(?1))',
      [JSON.stringify(part)],
    )
    for (const r of results) stored.set(key(r), r.best_rank)
  }
  return stored
}

/** New keys and strictly better (lower) ranks, best first. Equal or worse ranks write nothing. */
export function diffBestRanks(current: RankRow[], stored: Map<string, number>, today: string): BestRankRow[] {
  const out: BestRankRow[] = []
  for (const r of current) {
    const best = stored.get(key(r))
    if (best === undefined || r.rank < best) out.push({ ...r, reached: today })
  }
  return out.sort((a, b) => a.rank - b.rank)
}

// The WHERE on the update keeps a stored better rank even if this run's read was stale.
const UPSERT_BEST_RANKS = `INSERT INTO best_ranks (item, list, category, best_rank, reached)
SELECT json_extract(value, '$.item'), json_extract(value, '$.list'), json_extract(value, '$.category'),
       json_extract(value, '$.rank'), json_extract(value, '$.reached')
FROM json_each(?1) WHERE 1
ON CONFLICT (item, list, category) DO UPDATE SET best_rank = excluded.best_rank, reached = excluded.reached
WHERE excluded.best_rank < best_ranks.best_rank`

/**
 * Write what the write guard and today's best-rank share allow, best ranks first; the rest is found
 * again by the next run's diff. A full guard or share skips the writes instead of failing the run.
 */
export async function writeBestRanks(rows: BestRankRow[], writtenToday = 0) {
  const affordable = Math.floor(Math.min(writeBudgetLeft() - BEST_RANK_RESERVE_WRITES, BEST_RANK_DAILY_WRITES - writtenToday) / BEST_RANK_WRITE_FACTOR)
  const take = rows.slice(0, Math.max(0, Math.min(rows.length, BEST_RANK_WRITES_PER_RUN, affordable)))
  if (take.length) await d1BulkWrite(UPSERT_BEST_RANKS, take.map(({ item, list, category, rank, reached }) => ({ item, list, category, rank, reached })), 500, BEST_RANK_WRITE_FACTOR)
  return { written: take.length, deferred: rows.length - take.length }
}

/** `writtenToday`: rows best ranks already wrote this UTC day (KV state); the return value's `written` adds to it. */
export async function recordBestRanks(repos: Scored[], tools: ToolRead[], downloads: Map<number, number>, now: Date, today: string, writtenToday = 0) {
  const current = collectRanks(repos, tools, downloads, now)
  const items = [...new Set(current.map((r) => r.item))]
  const stored = await loadBestRanks(items)
  const improved = diffBestRanks(current, stored, today)
  const { written, deferred } = await writeBestRanks(improved, writtenToday)
  const result = { ranks: current.length, items: items.length, stored: stored.size, improved: improved.length, written, deferred, writtenToday: writtenToday + written }
  log('best ranks', result)
  return { ...result, current }
}
