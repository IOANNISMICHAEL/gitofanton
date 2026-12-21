// Card data for the Worker's preview images and badges (phase 1, 1.1-1.2): web/public/data/cards/NN.json,
// one small JSON per shard of page paths (worker/src/cards.ts reads one shard per request, never D1).
// 64 files, not one per page: static assets are capped at 20,000 files per version.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CATEGORIES } from './config.ts'
import type { RankRow } from './best-ranks.ts'
import { d1 } from './cf.ts'
import { weekStart } from './counts-dump.ts'
import { readDayCache, writeDayCache } from './day-cache.ts'
import type { PageData, PageKind } from './items.ts'
import { rank, type Scored, type Window } from './score.ts'
import { addDays, log, utcDay } from './util.ts'

/** Must match worker/src/cards.ts. */
export const CARD_SHARDS = 64
export const CARD_HISTORY_DAYS = 30

/** FNV-1a over UTF-16 code units, mod CARD_SHARDS. Must match worker/src/cards.ts. */
export function shardOf(path: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < path.length; i++) {
    h ^= path.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h % CARD_SHARDS
}

/** Same shape as worker/src/cards.ts Card. */
export type Card = { k: string; n: string; c?: string; s?: number; g?: number; dl?: number; h?: number[]; r?: string; w?: string; b?: string; top?: [string, number][] }

const KIND_LABEL: Record<PageKind, string> = { repo: 'Repository', skill: 'Agent skill', mcp: 'MCP server', agent: 'Agent', plugin: 'Claude Code plugin' }

/** best_ranks list ids (migrations/0007) in the words a badge uses; the order breaks rank ties. */
export const LIST_TEXT: Record<string, string> = {
  'trending.today': 'trending today',
  'trending.week': 'trending this week',
  'trending.month': 'trending this month',
  'trending.all': 'trending all time',
  rising: 'rising',
  gems: 'hidden gems',
  'skills.trending': 'trending skills',
  'mcp.trending': 'trending MCP servers',
  'agents.trending': 'trending agents',
}
const LIST_ORDER = Object.keys(LIST_TEXT)

export function categoryLabels(): Record<string, string> {
  const j = JSON.parse(readFileSync(new URL('../../config/categories.json', import.meta.url), 'utf8')) as { categories: { id: string; label: string }[] }
  return Object.fromEntries(j.categories.map((c) => [c.id, c.label]))
}

type Best = { rank: number; list: string; category: string }

/** Best rank per item: lowest rank, then the whole list over a category, then LIST_TEXT order. */
export function bestPerItem(rows: Iterable<RankRow>): Map<string, Best> {
  const better = (a: Best, b: Best) =>
    a.rank !== b.rank ? a.rank < b.rank : (a.category === 'all') !== (b.category === 'all') ? a.category === 'all' : LIST_ORDER.indexOf(a.list) < LIST_ORDER.indexOf(b.list)
  const out = new Map<string, Best>()
  for (const r of rows) {
    if (!LIST_TEXT[r.list] || !(r.rank >= 1)) continue
    const cur = out.get(r.item)
    const b = { rank: r.rank, list: r.list, category: r.category }
    if (!cur || better(b, cur)) out.set(r.item, b)
  }
  return out
}

export const bestText = (b: Best, labels: Record<string, string>) =>
  `#${b.rank} ${LIST_TEXT[b.list]}${b.category !== 'all' ? ` in ${labels[b.category] ?? b.category}` : ''}`

const ALL_BEST_RANKS_PAGE = 20_000

type BestRankDbRow = { item: string; list: string; category: string; best_rank: number }

/** Every stored best rank in D1, read via keyset pagination on the primary key. */
export async function loadAllBestRanks(): Promise<RankRow[]> {
  const out: RankRow[] = []
  let after: [string, string, string] | null = null
  for (;;) {
    const res = after
      ? await d1<BestRankDbRow>(
          'SELECT item, list, category, best_rank FROM best_ranks WHERE (item, list, category) > (?1, ?2, ?3) ORDER BY item, list, category LIMIT ?4',
          [after[0], after[1], after[2], ALL_BEST_RANKS_PAGE],
        )
      : await d1<BestRankDbRow>(
          'SELECT item, list, category, best_rank FROM best_ranks ORDER BY item, list, category LIMIT ?1',
          [ALL_BEST_RANKS_PAGE],
        )
    const results: BestRankDbRow[] = res.results
    for (const r of results) out.push({ item: r.item, list: r.list, category: r.category, rank: r.best_rank })
    if (results.length < ALL_BEST_RANKS_PAGE) break
    const last = results[results.length - 1]
    after = [last.item, last.list, last.category]
  }
  return out
}

/**
 * Stored best ranks of every ranked item (including items that later dropped into long-tail), read from D1
 * once per UTC day (pipeline cache), merged with this run's ranks and written back, so later runs the same
 * day need no reads.
 */
export async function pageBestRanks(
  cacheDir: string,
  current: RankRow[],
  now: Date,
  loadAll: () => Promise<RankRow[]> = loadAllBestRanks,
): Promise<RankRow[]> {
  const today = utcDay(now)
  const name = 'card-best-ranks.v2'
  let stored = readDayCache<RankRow[]>(cacheDir, name, today)
  if (!stored) stored = await loadAll()
  const merged = new Map<string, RankRow>()
  for (const r of [...stored, ...current]) {
    const k = `${r.item}\u0000${r.list}\u0000${r.category}`
    const cur = merged.get(k)
    if (!cur || r.rank < cur.rank) merged.set(k, r)
  }
  const all = [...merged.values()]
  writeDayCache(cacheDir, name, today, all)
  return all
}

/** Daily stars gained for the last CARD_HISTORY_DAYS finished days, oldest first; missing days are 0. */
export function lastDays(hist: [string, number][], now: Date, days = CARD_HISTORY_DAYS) {
  const by = new Map(hist)
  const today = utcDay(now)
  return Array.from({ length: days }, (_, i) => by.get(addDays(today, i - days)) ?? 0)
}

/** Daily gains scaled to 0-100 (the Worker draws them as-is); undefined when every day is 0. */
export function chartPoints(series: number[]): number[] | undefined {
  const max = Math.max(0, ...series)
  return max > 0 ? series.map((v) => Math.round((Math.max(0, v) / max) * 100)) : undefined
}

export function itemCard(p: PageData, best: Best | undefined, labels: Record<string, string>, now: Date): Card {
  const h = p.repo ? chartPoints(lastDays(p.hist, now)) : undefined
  return {
    k: KIND_LABEL[p.k],
    n: p.n,
    c: labels[p.c] ?? p.c,
    ...(p.s ? { s: p.s } : {}),
    ...(p.g.week > 0 ? { g: p.g.week } : {}),
    ...(p.dl ? { dl: p.dl } : {}),
    ...(h ? { h } : {}),
    ...(best ? { b: bestText(best, labels) } : {}),
  }
}

const TRENDING: [Window, string][] = [['today', 'today'], ['week', 'this week'], ['month', 'this month'], ['all', 'all time']]

/** Cards for the category pages and the trending list's time tabs. */
export function listCards(repos: Scored[], now: Date, labels: Record<string, string>): Record<string, Card> {
  const out: Record<string, Card> = {}
  const top = (rs: Scored[], w: Window) => rs.slice(0, 3).map((r): [string, number] => [r.fullName, r.gain[w]])
  for (const [w, phrase] of TRENDING) out[`trending/${w}`] = { k: 'GitHub repositories', n: `Trending ${phrase}`, top: top(rank('trending', repos, w, now), w) }
  const week = rank('trending', repos, 'week', now)
  for (const c of CATEGORIES) out[`category/${c}`] = { k: 'Category', n: labels[c] ?? c, top: top(week.filter((r) => r.category === c), 'week') }
  return out
}

/** What the preview image draws: everything but the badge text, with the best rank as `r`. */
export function imageFields(c: Card): Card {
  const { b, ...rest } = c
  return { ...rest, ...(b ? { r: b } : {}) }
}

export const CARD_WEEK_CACHE = 'card-week.v1'

/**
 * Freezes the image fields per Monday-to-Monday week (worker/src/og.ts keys its cache on `w`): a path keeps
 * the fields it had on its first run of the week; only paths new this week get this run's. The badge
 * text `b` stays fresh (SVG costs nothing). One unique Images transformation per card per week.
 */
export function freezeWeek(fresh: Record<string, Card>, snapshot: Record<string, Card> | null, week: string) {
  const snap: Record<string, Card> = { ...(snapshot ?? {}) }
  const cards: Record<string, Card> = {}
  for (const [path, c] of Object.entries(fresh)) {
    const img = Object.hasOwn(snap, path) ? snap[path] : (snap[path] = { ...imageFields(c), w: week })
    cards[path] = { ...img, ...(c.b ? { b: c.b } : {}) }
  }
  return { cards, snapshot: snap }
}

/**
 * "gh/<owner>/<name>" (lower-case) for every GitHub repo behind a page: /api/click counts an outbound click
 * only when the clicked repo is one of these, so made-up repos add no rows. Not an /og/ or /badge/ kind.
 */
export function repoKeys(pages: PageData[]): Record<string, Card> {
  const out: Record<string, Card> = {}
  for (const p of pages) if (p.repo) out[`gh/${p.repo.toLowerCase()}`] = { k: 'GitHub', n: p.repo }
  return out
}

/** Writes every shard (empty ones too, so the Worker never gets a 404 for a known shard). */
export function writeCards(outDir: string, cards: Record<string, Card>) {
  const dir = join(outDir, 'data', 'cards')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const shards: Record<string, Card>[] = Array.from({ length: CARD_SHARDS }, () => ({}))
  for (const [path, card] of Object.entries(cards)) shards[shardOf(path)][path] = card
  shards.forEach((s, i) => writeFileSync(join(dir, `${String(i).padStart(2, '0')}.json`), JSON.stringify(s)))
  log('cards', { cards: Object.keys(cards).length, shards: CARD_SHARDS })
}

/** After a failed `cards` step: the last good run's shards, so cards and badges don't all fall back. */
export function restoreCards(outDir: string, goodDataDir: string) {
  const from = join(goodDataDir, 'cards')
  if (!existsSync(from)) return false
  const to = join(outDir, 'data', 'cards')
  rmSync(to, { recursive: true, force: true })
  cpSync(from, to, { recursive: true })
  log('cards: kept the last good shards')
  return true
}

export type BuildCardsExtra = {
  longTailPages?: PageData[]
  longTailItems?: string[]
  loadAllBestRanks?: () => Promise<RankRow[]>
}

/**
 * pages[i] belongs to items[i] ("repo:<id>" or "tool:<id>").
 * Long-tail pages that have a stored best rank are also included so their badge rank, OG card, and
 * outbound click tracking persist after they leave the top 10,000.
 */
export async function buildCards(
  outDir: string,
  cacheDir: string,
  pages: PageData[],
  items: string[],
  repos: Scored[],
  current: RankRow[],
  now: Date,
  extra?: BuildCardsExtra,
) {
  const labels = categoryLabels()
  let best = new Map<string, Best>()
  try {
    best = bestPerItem(await pageBestRanks(cacheDir, current, now, extra?.loadAllBestRanks))
  } catch (e) {
    // D1 limit or error: cards and badges still get written, with this run's ranks only.
    log('cards: stored best ranks unavailable', { error: String(e).slice(0, 200) })
    best = bestPerItem(current)
  }
  const fresh: Record<string, Card> = listCards(repos, now, labels)
  pages.forEach((p, i) => (fresh[p.p] = itemCard(p, best.get(items[i]), labels, now)))
  const rankedLongTail: PageData[] = []
  if (extra?.longTailPages && extra?.longTailItems) {
    const count = Math.min(extra.longTailPages.length, extra.longTailItems.length)
    for (let i = 0; i < count; i++) {
      const b = best.get(extra.longTailItems[i])
      if (!b) continue
      const p = extra.longTailPages[i]
      if (!Object.hasOwn(fresh, p.p)) {
        fresh[p.p] = itemCard(p, b, labels, now)
        rankedLongTail.push(p)
      }
    }
  }
  // The week's snapshot rides in the pipeline cache (data.yml); if it is lost, cards change once mid-week.
  const week = weekStart(now)
  const frozen = freezeWeek(fresh, readDayCache<Record<string, Card>>(cacheDir, CARD_WEEK_CACHE, week), week)
  writeDayCache(cacheDir, CARD_WEEK_CACHE, week, frozen.snapshot)
  const includedPages = rankedLongTail.length ? [...pages, ...rankedLongTail] : pages
  const cards = { ...frozen.cards, ...repoKeys(includedPages) }
  writeCards(outDir, cards)
  return {
    cards: Object.keys(cards).length,
    ranked: pages.filter((_, i) => best.has(items[i])).length + rankedLongTail.length,
    longTailRanked: rankedLongTail.length,
  }
}
