// Item pages (PLAN v2 §5, M8): one pre-rendered page for each of the top ITEM_PAGES items across types.
// The pipeline picks them, gives each a stable URL and writes their data to web/.item-data/pages.json
// (outside public/: only the site build reads it). Lists, radars and search link to these URLs.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { d1, D1LimitError, readBudgetLeft, ReadCapError, startStepReads } from './cf.ts'
import { HISTORY_STEP_READ_CAP } from './config.ts'
import { CACHE_DIR, readDayCache, writeDayCache } from './day-cache.ts'
import type { RepoRow } from './repos.ts'
import { isEligible, score, type Scored } from './score.ts'
import { isSitemapEligible } from './sitemaps.ts'
import { isListed, link, publisherCounts } from './toolbox.ts'
import type { ToolRead } from './tools.ts'
import { addDays, chunk, log, utcDay, warnStep } from './util.ts'
import { pageLastmods, readLists, type ItemFields } from './lastmod.ts'
import { assignUrls, emptyUrlRegistry, seedRegistryFromPages, type LivePageSeed, type UrlRegistry } from './urls.ts'

export const ITEM_PAGES = 10_000
/** Minimum share of the pages per type; unused shares fall to the best of the rest. */
export const PAGE_SHARES: [PageKind[], number][] = [
  [['mcp'], 0.2],
  [['skill'], 0.15],
  [['agent', 'plugin'], 0.1],
  [['repo'], 0.45],
]
export const HISTORY_DAYS = 90
const SIMILAR = 10

/** Item page URL ("/repo/owner/name/") by repo id or tool id; undefined when the item has no page. */
export type ItemPaths = { repo: (id: number) => string | undefined; tool: (id: number) => string | undefined }
export const href = (p: string | undefined) => (p ? `/${p}/` : undefined)

export type PageKind = 'repo' | 'skill' | 'mcp' | 'agent' | 'plugin'
/** A short reference to another item page. */
export type Ref = { p: string; n: string; k: PageKind; s: number; g: number }

export type PageData = {
  p: string // URL path without slashes at the ends, e.g. "repo/owner/name"
  k: PageKind
  n: string
  d: string | null
  c: string
  repo: string | null // owner/name behind it
  u: string // source link
  s: number // repo stars
  g: { today: number; week: number; month: number; all: number }
  f: number // total forks
  l: string | null
  lic: string | null
  home: string | null
  t: string[]
  a: string | null
  cr: string | null // repo created
  pu: string | null // last push
  seen: string | null // tools: first seen in its registry or index
  arch: 0 | 1
  flag: string | null
  dl: number | null
  pk: string | null
  reg: string | null
  rm: 0 | 1
  path: string | null // file inside the repo (skills, plugins)
  ch?: string // last real change (lastmod.ts), the sitemap's lastmod; absent until recorded
  hist: [string, number][] // [day, stars gained] from daily_stats, oldest first
  gaps: string[] // days inside `hist`'s range with no data (missed runs not yet repaired); other days absent from hist gained 1-2 stars
  same: Ref[] // other pages backed by the same repo
  similar: Ref[] // same category and kind, closest in momentum
}

/** One URL segment: lower-case, safe characters only, no leading dots. */
export const seg = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[.-]+|-+$/g, '') || 'x'

const repoSegs = (fullName: string) => fullName.split('/').map(seg).join('/')

/** The page URL for a repo or tool, before de-duplication. */
export function basePath(kind: PageKind, name: string, repo: string | null): string {
  switch (kind) {
    case 'repo':
      return `repo/${repoSegs(name)}`
    case 'mcp':
      return `mcp/${name.split('/').map(seg).join('/')}`
    case 'agent':
      return repo ? `agent/${repoSegs(repo)}` : `agent/${seg(name)}`
    case 'skill':
    case 'plugin':
      return repo ? `${kind}/${repoSegs(repo)}/${seg(name)}` : `${kind}/${seg(name)}`
  }
}

type Cand = { kind: PageKind; id: number; repo?: Scored; row?: RepoRow; tool?: ToolRead; dl?: number; stars: number; mom: number; cat: string }

/** Top ITEM_PAGES for static export, plus all remaining tracked items for Worker-rendered long-tail pages. */
export function selectPages(
  repos: Scored[],
  rows: Map<number, RepoRow>,
  tools: ToolRead[],
  downloads: Map<number, number>,
  size = ITEM_PAGES,
  registry: UrlRegistry | null = emptyUrlRegistry(),
  seedPages: LivePageSeed[] = [],
) {
  const byId = new Map(repos.map((r) => [r.id, r]))
  const publishers = publisherCounts(tools)
  const cands: Cand[] = []
  for (const r of repos) {
    if (!isEligible(r)) continue
    cands.push({ kind: 'repo', id: r.id, repo: r, row: rows.get(r.id), stars: r.stars, mom: score(r.gain.week, r.stars), cat: r.category })
  }
  for (const t of tools) {
    const repo = t.repo_id ? byId.get(t.repo_id) : undefined
    const dl = downloads.get(t.id)
    if (!isListed(t, repo, dl, publishers) || repo?.flag) continue
    const stars = Math.max(repo?.stars ?? 0, dl ?? 0)
    cands.push({ kind: t.type, id: t.id, repo, row: repo ? rows.get(repo.id) : undefined, tool: t, dl, stars, mom: repo ? score(repo.gain.week, repo.stars) : 0, cat: t.category })
  }
  const byStars = [...cands].sort((a, b) => b.stars - a.stars)
  const byMom = [...cands].sort((a, b) => b.mom - a.mom)
  const best = new Map<Cand, number>()
  byStars.forEach((c, i) => best.set(c, i))
  byMom.forEach((c, i) => best.set(c, Math.min(best.get(c)!, c.mom > 0 ? i : Infinity)))
  const order = (a: Cand, b: Cand) => best.get(a)! - best.get(b)! || b.stars - a.stars
  // Each type first gets its share (most MCP servers have no stars and would never rank against
  // repos), then any free slots go to the best of the rest.
  const chosen = new Set<Cand>()
  for (const [kinds, share] of PAGE_SHARES) {
    const quota = Math.round(size * share)
    for (const c of cands.filter((x) => kinds.includes(x.kind)).sort(order).slice(0, quota)) chosen.add(c)
  }
  for (const c of [...cands].sort(order)) {
    if (chosen.size >= size) break
    chosen.add(c)
  }
  const pickedCands = [...chosen].sort(order).slice(0, size)
  const pickedSet = new Set(pickedCands)
  const longTailCands = cands.filter((c) => !pickedSet.has(c)).sort(order)

  // Permanent, rank-independent URLs across ALL tracked items (top static + long-tail).
  // Order urlInputs with pickedCands first (in live rank order) so first-run seeding from
  // pages.json matches live items unambiguously even when two tools share identical metadata.
  const orderedCands = [...pickedCands, ...longTailCands]
  const urlInputs = orderedCands.map((c) => {
    const name = c.tool ? c.tool.title || c.tool.name.split('/').pop() || c.tool.name : c.repo!.fullName
    const base = c.kind === 'mcp' ? basePath('mcp', c.tool!.name, null) : basePath(c.kind, c.kind === 'repo' ? c.repo!.fullName : name, c.repo?.fullName ?? null)
    const u = (c.tool ? link(c.tool, c.repo?.fullName ?? null) : null) ?? (c.repo ? `https://github.com/${c.repo.fullName}` : '')
    return {
      key: changeKey(c),
      kind: c.kind,
      id: c.id,
      base,
      n: name,
      repo: c.repo?.fullName ?? null,
      path: c.tool?.path ?? null,
      pk: c.tool?.package ?? null,
      u,
    }
  })
  const baseRegistry = registry ?? seedRegistryFromPages(seedPages, urlInputs)
  const assigned = assignUrls(urlInputs, baseRegistry)

  const repoPath = new Map<number, string>()
  const toolPath = new Map<number, string>()
  const decorate = (c: Cand) => {
    const name = c.tool ? c.tool.title || c.tool.name.split('/').pop() || c.tool.name : c.repo!.fullName
    const p = assigned.paths.get(changeKey(c))!
    if (c.kind === 'repo') repoPath.set(c.id, p)
    else toolPath.set(c.id, p)
    return { c, p, name }
  }
  const picked = pickedCands.map(decorate)
  const longTail = longTailCands.map(decorate)
  return { picked, longTail, all: [...picked, ...longTail], repoPath, toolPath, registry: assigned.registry, urlsChanged: assigned.changed }
}

type History = [day: string, stars: number][]

/** Remaining daily_stats row reads allowed for history on this UTC day: min(cap, left today). */
export const historyReadBudget = (alreadyReadToday: number, cap = HISTORY_STEP_READ_CAP) =>
  Math.max(0, Math.min(cap, cap - alreadyReadToday))

/** Daily stars gained (daily_stats rows) for the given repos since `since`, capped by `readCap` D1 row reads. */
async function readHistory(
  repoIds: number[],
  since: string,
  query: typeof d1 = d1,
  readCap = HISTORY_STEP_READ_CAP,
) {
  const hist = new Map<number, History>(repoIds.map((id) => [id, []]))
  const effectiveCap = Math.max(0, readCap)
  if (effectiveCap <= 0) {
    if (repoIds.length > 0) {
      log('item-pages: history daily read budget exhausted', { skippedRepos: repoIds.length, cap: effectiveCap })
    }
    return { hist, readRepos: 0, rowsRead: 0, capped: repoIds.length > 0 }
  }
  let readRepos = 0
  let rowsRead = 0
  let capped = false
  startStepReads(effectiveCap)
  try {
    // 500-repo chunks keep any single-query overshoot past HISTORY_STEP_READ_CAP small.
    for (const ids of chunk(repoIds, 500)) {
      if (rowsRead >= effectiveCap) {
        capped = true
        log('item-pages: history read cap reached', { readRepos, skippedRepos: repoIds.length - readRepos, rowsRead, cap: effectiveCap })
        break
      }
      try {
        // Primary key order: sorting by day alone would count every row as read twice.
        const r = await query<{ repo_id: number; day: string; stars: number }>(
          'SELECT repo_id, day, stars FROM daily_stats WHERE repo_id IN (SELECT value FROM json_each(?1)) AND day >= ?2 ORDER BY repo_id, day',
          [JSON.stringify(ids), since],
        )
        rowsRead += r.meta?.rows_read ?? 0
        for (const row of r.results) hist.get(row.repo_id)!.push([row.day, row.stars])
        readRepos += ids.length
      } catch (e) {
        if (e instanceof ReadCapError) {
          capped = true
          log('item-pages: history read cap reached', { readRepos, skippedRepos: repoIds.length - readRepos, rowsRead, cap: effectiveCap })
          break
        }
        throw e
      }
    }
  } finally {
    startStepReads(Infinity)
  }
  return { hist, readRepos, rowsRead, capped }
}

/**
 * Finished days change once a day (the rollover, before this step), so each repo's history is read once
 * per UTC day and kept in the pipeline cache. Days the discover job backfills show from the next day.
 * Capped repos are stored as [] for the rest of the UTC day so later runs do not re-spend the budget.
 * `alreadyReadToday` (persisted in KV state.historyReads) enforces the daily cap even on a cache miss.
 */
export async function readHistoryCached(
  dir: string,
  repoIds: number[],
  now: Date,
  refresh: ReadonlySet<number> = new Set(),
  opts: { query?: typeof d1; readCap?: number; alreadyReadToday?: number; onRowsRead?: (rows: number) => void } = {},
) {
  const today = utcDay(now)
  const hist = new Map(readDayCache<[number, History][]>(dir, 'history.v1', today) ?? [])
  // `refresh`: repos whose rows the gap fill rewrote this run (bounded by GAP_FILL_CAP).
  const missing = repoIds.filter((id) => !hist.has(id) || refresh.has(id))
  const cap = opts.readCap ?? HISTORY_STEP_READ_CAP
  const effectiveCap = Math.min(historyReadBudget(opts.alreadyReadToday ?? 0, cap), Math.max(0, readBudgetLeft()))
  const res = await readHistory(missing, addDays(today, -HISTORY_DAYS), opts.query, effectiveCap)
  opts.onRowsRead?.(res.rowsRead)
  for (const [id, days] of res.hist) hist.set(id, days)
  log('item-pages: history', {
    repos: repoIds.length,
    read: res.readRepos,
    rowsRead: res.rowsRead,
    skipped: missing.length - res.readRepos,
    capped: res.capped,
    effectiveCap,
  })
  writeDayCache(dir, 'history.v1', today, [...hist])
  return hist
}

/**
 * Selects repo IDs for daily_stats history reads: top-10k picked repos first, then only
 * sitemap-eligible long-tail repos with tracked gain > 0.
 */
export function selectHistoryRepoIds(sel: Pick<ReturnType<typeof selectPages>, 'picked' | 'longTail'>): number[] {
  const seen = new Set<number>()
  const out: number[] = []
  const push = (id: number) => {
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  for (const x of sel.picked) {
    if (x.c.repo) push(x.c.repo.id)
  }
  for (const x of sel.longTail) {
    if (!x.c.repo || x.c.repo.gain.all <= 0) continue
    const desc = x.c.tool?.description ?? x.c.repo.description
    if (!isSitemapEligible({ repo: x.c.repo.fullName, d: desc })) continue
    push(x.c.repo.id)
  }
  return out
}

export type GapInfo = { refresh?: ReadonlySet<number>; gaps?: (repoId: number, since: string) => string[]; historyReadToday?: number }

/** page_changes key of a picked page: one per repo or tool. */
export const changeKey = (c: { kind: PageKind; id: number }) => `${c.kind === 'repo' ? 'repo' : 'tool'}:${c.id}`

/**
 * `dataDir`: the list files already written this run (lists' lastmod). Without it only items get one.
 * Lastmod never fails the run: without D1 the sitemap falls back to the data time, as before.
 */
export async function writePages(siteDir: string, sel: ReturnType<typeof selectPages>, now: Date, gapInfo: GapInfo = {}, dataDir?: string) {
  // Read daily_stats history (cached once per UTC day, capped by HISTORY_STEP_READ_CAP per UTC day) for
  // picked repos first and sitemap-eligible long-tail repos with tracked gain > 0.
  const repoIds = selectHistoryRepoIds(sel)
  let historyRowsRead = 0
  const hist = await readHistoryCached(CACHE_DIR, repoIds, now, gapInfo.refresh, {
    alreadyReadToday: gapInfo.historyReadToday ?? 0,
    onRowsRead: (rows) => { historyRowsRead = rows },
  })
  const since = addDays(utcDay(now), -HISTORY_DAYS)

  const ref = (x: (typeof sel.all)[number]): Ref => ({ p: x.p, n: x.name, k: x.c.kind, s: x.c.repo?.stars ?? 0, g: x.c.repo?.gain.week ?? 0 })
  const byRepo = new Map<number, (typeof sel.all)[number][]>()
  for (const x of sel.all) if (x.c.repo) byRepo.set(x.c.repo.id, [...(byRepo.get(x.c.repo.id) ?? []), x])
  const byGroup = new Map<string, (typeof sel.all)[number][]>()
  for (const x of sel.all) {
    const key = `${x.c.kind === 'plugin' ? 'agent' : x.c.kind}:${x.c.cat}`
    byGroup.set(key, [...(byGroup.get(key) ?? []), x])
  }
  const pos = new Map<(typeof sel.all)[number], number>()
  for (const g of byGroup.values()) {
    g.sort((a, b) => b.c.mom - a.c.mom || b.c.stars - a.c.stars)
    g.forEach((y, i) => pos.set(y, i))
  }

  const buildPage = (x: (typeof sel.all)[number]): PageData => {
    const { c } = x
    const r = c.repo
    const row = c.row
    const group = byGroup.get(`${c.kind === 'plugin' ? 'agent' : c.kind}:${c.cat}`)!
    const at = pos.get(x)!
    // Neighbours in momentum order: the closest items above and below this one (not from its own repo).
    const similar: Ref[] = []
    for (let d = 1; similar.length < SIMILAR && (at - d >= 0 || at + d < group.length); d++) {
      for (const y of [group[at - d], group[at + d]]) {
        if (y && similar.length < SIMILAR && (!r || y.c.repo?.id !== r.id)) similar.push(ref(y))
      }
    }
    const same = r ? (byRepo.get(r.id) ?? []).filter((y) => y !== x).slice(0, 12).map(ref) : []
    return {
      p: x.p,
      k: c.kind,
      n: x.name,
      d: c.tool?.description ?? r?.description ?? null,
      c: c.cat,
      repo: r?.fullName ?? null,
      u: (c.tool ? link(c.tool, r?.fullName ?? null) : null) ?? (r ? `https://github.com/${r.fullName}` : ''),
      s: r?.stars ?? 0,
      g: r ? { ...r.gain } : { today: 0, week: 0, month: 0, all: 0 },
      f: r?.forks.all ?? 0,
      l: r?.language ?? null,
      lic: row?.license ?? null,
      home: c.tool?.website ?? row?.homepage ?? null,
      t: r?.topics.slice(0, 12) ?? [],
      a: r?.avatarUrl ?? null,
      cr: r?.createdAt?.slice(0, 10) ?? null,
      pu: r?.pushedAt?.slice(0, 10) ?? null,
      seen: c.tool?.first_seen.slice(0, 10) ?? null,
      arch: r?.isArchived ? 1 : 0,
      flag: r?.flag ?? null,
      dl: c.dl ?? null,
      pk: c.tool?.package ?? null,
      reg: c.tool?.package_registry ?? null,
      rm: c.tool?.remote ? 1 : 0,
      path: c.tool?.path ?? null,
      hist: r ? (hist.get(r.id) ?? []) : [],
      gaps: r && gapInfo.gaps ? gapInfo.gaps(r.id, since) : [],
      same,
      similar,
    }
  }

  const pages: PageData[] = sel.picked.map(buildPage)
  const longTailPages: PageData[] = sel.longTail.map(buildPage)

  // D1 page_changes tracks the top static pages + lists (stays inside the existing ~10.2k D1 read budget).
  // Long-tail items derive their real lastmod from pushedAt / first_seen in sitemaps.ts with 0 D1 reads.
  let lists: Record<string, string> = {}
  try {
    const fields = new Map<string, ItemFields>(sel.picked.map((x, i) => [changeKey(x.c), { d: pages[i].d, c: pages[i].c, pu: pages[i].pu, s: pages[i].s }]))
    const times = await pageLastmods(fields, dataDir ? readLists(dataDir) : [], now)
    sel.picked.forEach((x, i) => {
      const ch = times.items.get(changeKey(x.c))
      if (ch) pages[i].ch = ch
    })
    lists = times.lists
  } catch (e) {
    if (e instanceof D1LimitError) throw e // run.ts redeploys the last good data
    warnStep('lastmod', e)
  }
  const dir = join(siteDir, '.item-data')
  mkdirSync(dir, { recursive: true })
  // lists: list file under data/ -> last change. In pages.json because a code deploy reuses only this file.
  writeFileSync(join(dir, 'pages.json'), JSON.stringify({ generatedAt: now.toISOString(), pages, lists }))
  log('item pages', {
    static: pages.length,
    longTail: longTailPages.length,
    byKind: Object.fromEntries(['repo', 'skill', 'mcp', 'agent', 'plugin'].map((k) => [k, pages.filter((p) => p.k === k).length + longTailPages.filter((p) => p.k === k).length])),
  })
  return { pages, longTailPages, lists, historyRowsRead }
}
