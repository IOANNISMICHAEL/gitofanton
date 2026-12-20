// Sitemap index + per-type sitemaps (phase 2 step 6 & step 7 stage 1):
//   <outDir>/sitemap.xml          (<sitemapindex> referencing all child sitemaps)
//   <outDir>/sitemaps/lists.xml   (static pages, kits, categories, list views, radars)
//   <outDir>/sitemaps/repos[-N].xml
//   <outDir>/sitemaps/mcp[-N].xml
//   <outDir>/sitemaps/skills[-N].xml
//   <outDir>/sitemaps/agents[-N].xml  (agents + plugins)
// Each child sitemap holds at most SITEMAP_MAX_URLS (50,000) URLs with real lastmod.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CATEGORIES } from './config.ts'
import { PLATFORMS } from './apps.ts'
import type { PageData } from './items.ts'
import { LISTS, LIST_WINDOWS } from './score.ts'
import { TOOLBOX_LISTS, sortsFor } from './toolbox.ts'
import { slug } from './write-json.ts'
import { chunk, log } from './util.ts'

export const SITE_URL = 'https://gitofanton.com'
export const SITEMAP_MAX_URLS = 50_000

export type SitemapIncludeRule = 'repo_and_description' | 'has_repo' | 'has_description' | 'all'

/**
 * Staged indexing rule (phase2_plan.md step 7), shared with worker/src/pages.ts and
 * web/components/item/item-page.tsx via config/indexing.json so sitemap inclusion and
 * noindex meta tags cannot drift.
 */
export const SITEMAP_INCLUDE_RULE: SitemapIncludeRule = (
  JSON.parse(readFileSync(new URL('../../config/indexing.json', import.meta.url), 'utf8')) as { sitemapRule: SitemapIncludeRule }
).sitemapRule
const MIN_REPO_AGE_DAYS: number = (
  JSON.parse(readFileSync(new URL('../../config/indexing.json', import.meta.url), 'utf8')) as { minRepoAgeDays?: number }
).minRepoAgeDays ?? 0
const APPS_ENABLED: boolean = !!(
  JSON.parse(readFileSync(new URL('../../config/apps.json', import.meta.url), 'utf8')) as { enabled?: boolean }
).enabled

/** Young repos (fake-star lures are days old) and repos our checks flagged stay out of the sitemap and get noindex. */
function tooNewOrFlagged(p: { cr?: string | null; flag?: string | null }, nowMs: number): boolean {
  if (p.flag) return true
  const created = p.cr ? Date.parse(p.cr) : NaN
  return Number.isFinite(created) && nowMs - created < MIN_REPO_AGE_DAYS * 86_400_000
}

export function isSitemapEligible(
  p: Pick<PageData, 'repo' | 'd'> & { cr?: string | null; flag?: string | null },
  rule: SitemapIncludeRule = SITEMAP_INCLUDE_RULE,
  nowMs: number = Date.now(),
): boolean {
  if (rule !== 'all' && tooNewOrFlagged(p, nowMs)) return false
  const hasRepo = !!p.repo
  const hasDesc = !!(p.d && p.d.trim().length > 0)
  switch (rule) {
    case 'repo_and_description':
      return hasRepo && hasDesc
    case 'has_repo':
      return hasRepo
    case 'has_description':
      return hasDesc
    case 'all':
      return true
  }
}

export type SitemapUrl = { loc: string; lastmod?: string }

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** Real per-item lastmod: recorded page_changes time, else repo last push, else tool first seen, else fallback. */
export function itemLastmod(p: Pick<PageData, 'ch' | 'pu' | 'seen'>, fallback: string): string {
  if (p.ch) return p.ch
  if (p.pu) return p.pu.includes('T') ? p.pu : `${p.pu.slice(0, 10)}T00:00:00.000Z`
  if (p.seen) return p.seen.includes('T') ? p.seen : `${p.seen.slice(0, 10)}T00:00:00.000Z`
  return fallback
}

function readKitSlugs(): string[] {
  const dir = new URL('../../config/kits/', import.meta.url)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => (JSON.parse(readFileSync(new URL(f, dir), 'utf8')) as { slug: string }).slug)
    .sort()
}

function readLanguages(): string[] {
  const j = JSON.parse(readFileSync(new URL('../../config/languages.json', import.meta.url), 'utf8')) as { languages: string[] }
  return j.languages
}

/** Static, category, kit, radar, and list view URLs with their real list lastmod times (omitted when untracked). */
export function buildListSitemapUrls(
  listTimes: Record<string, string>,
  siteUrl = SITE_URL,
  opts: { appsEnabled?: boolean } = {},
): SitemapUrl[] {
  const urls = new Map<string, string | undefined>()
  const add = (path: string, lastmod?: string) => {
    if (!urls.has(path)) {
      urls.set(path, lastmod)
      return
    }
    const had = urls.get(path)
    if (lastmod && (!had || lastmod > had)) urls.set(path, lastmod)
  }

  const newestPrefix = (prefix: string): string | undefined => {
    let max: string | undefined
    for (const [k, v] of Object.entries(listTimes)) {
      if (k.startsWith(prefix) && (!max || v > max)) max = v
    }
    return max
  }

  add('/', listTimes['lists/trending/today/all.json'])
  add('/toolbox/', newestPrefix('toolbox/'))
  add('/radar/', newestPrefix('radar/'))
  for (const p of ['/categories/', '/about/', '/kits/', '/news/']) add(p)
  for (const c of CATEGORIES) add(`/category/${c}/`, listTimes[`lists/trending/today/${c}.json`])
  for (const k of readKitSlugs()) add(`/kit/${k}/`)
  for (const c of CATEGORIES) {
    if (c !== 'other' && c !== 'ai') add(`/radar/${c}/`, listTimes[`radar/${c}.json`])
  }

  const langs = readLanguages()
  for (const list of LISTS) {
    for (const w of LIST_WINDOWS[list]) {
      const base = `/${list}`
      const defaultW = list === 'trending' ? 'today' : null
      const href = !w ? `${base}/` : w === defaultW ? `${base}/` : `${base}/${w}/`
      const dataKey = !w ? `lists/${list}/all.json` : `lists/${list}/${w}/all.json`
      add(href, listTimes[dataKey])
      for (const c of CATEGORIES) {
        const cHref = !w ? `${base}/${c}/` : `${base}/${w}/${c}/`
        const cKey = !w ? `lists/${list}/${c}.json` : `lists/${list}/${w}/${c}.json`
        add(cHref, listTimes[cKey])
      }
      if (list === 'trending' && w) {
        for (const l of langs) {
          const ls = slug(l)
          add(`${base}/${w}/lang/${ls}/`, listTimes[`lists/${list}/${w}/lang/${ls}.json`])
        }
      }
    }
  }

  for (const list of TOOLBOX_LISTS) {
    for (const s of sortsFor(list)) {
      const href = s === 'trending' ? `/toolbox/${list}/` : `/toolbox/${list}/${s}/`
      add(href, listTimes[`toolbox/${list}/${s}.json`])
    }
  }

  if (opts.appsEnabled ?? APPS_ENABLED) {
    add('/apps/', listTimes['apps.json'])
    for (const p of PLATFORMS) add(`/apps/${p}/`, listTimes['apps.json'])
  }

  return [...urls.entries()].map(([path, lastmod]) => (lastmod ? { loc: `${siteUrl}${path}`, lastmod } : { loc: `${siteUrl}${path}` }))
}

export function renderUrlSet(entries: SitemapUrl[]): string {
  const body = entries
    .map((e) =>
      e.lastmod
        ? `  <url><loc>${escapeXml(e.loc)}</loc><lastmod>${escapeXml(e.lastmod)}</lastmod></url>`
        : `  <url><loc>${escapeXml(e.loc)}</loc></url>`,
    )
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`
}

export function renderSitemapIndex(children: { loc: string; lastmod: string }[]): string {
  const body = children
    .map((c) => `  <sitemap><loc>${escapeXml(c.loc)}</loc><lastmod>${escapeXml(c.lastmod)}</lastmod></sitemap>`)
    .join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</sitemapindex>\n`
}

/**
 * Writes `<outDir>/sitemap.xml` (sitemap index) and `<outDir>/sitemaps/*.xml` (per-type sitemaps,
 * split at `maxUrls` <= 50,000 each).
 */
export function writeSitemaps(
  outDir: string,
  allPages: PageData[],
  listTimes: Record<string, string>,
  generatedAt: string,
  opts: { siteUrl?: string; maxUrls?: number; rule?: SitemapIncludeRule } = {},
) {
  const siteUrl = opts.siteUrl ?? SITE_URL
  const maxUrls = Math.min(SITEMAP_MAX_URLS, Math.max(1, opts.maxUrls ?? SITEMAP_MAX_URLS))
  const rule = opts.rule ?? SITEMAP_INCLUDE_RULE

  const sitemapsDir = join(outDir, 'sitemaps')
  rmSync(sitemapsDir, { recursive: true, force: true })
  mkdirSync(sitemapsDir, { recursive: true })

  const eligible = allPages.filter((p) => isSitemapEligible(p, rule))
  const toUrl = (p: PageData): SitemapUrl => ({ loc: `${siteUrl}/${p.p}/`, lastmod: itemLastmod(p, generatedAt) })

  const groups: [name: string, urls: SitemapUrl[]][] = [
    ['lists', buildListSitemapUrls(listTimes, siteUrl)],
    ['repos', eligible.filter((p) => p.k === 'repo').map(toUrl)],
    ['mcp', eligible.filter((p) => p.k === 'mcp').map(toUrl)],
    ['skills', eligible.filter((p) => p.k === 'skill').map(toUrl)],
    ['agents', eligible.filter((p) => p.k === 'agent' || p.k === 'plugin').map(toUrl)],
  ]

  const indexEntries: { loc: string; lastmod: string }[] = []
  let totalUrls = 0
  let files = 1 // sitemap.xml

  for (const [name, urls] of groups) {
    if (!urls.length) continue
    const parts = chunk(urls, maxUrls)
    parts.forEach((part, idx) => {
      // Always numbered so crossing 50,000 URLs never renames an existing Search Console sitemap.
      const filename = `${name}-${idx + 1}.xml`
      writeFileSync(join(sitemapsDir, filename), renderUrlSet(part))
      let newest: string | undefined
      for (const u of part) {
        if (u.lastmod && (!newest || u.lastmod > newest)) newest = u.lastmod
      }
      indexEntries.push({ loc: `${siteUrl}/sitemaps/${filename}`, lastmod: newest ?? generatedAt })
      totalUrls += part.length
      files++
    })
  }

  writeFileSync(join(outDir, 'sitemap.xml'), renderSitemapIndex(indexEntries))
  log('sitemaps', { rule, files, totalUrls, sitemaps: indexEntries.length })
  return { files, totalUrls, indexEntries }
}
