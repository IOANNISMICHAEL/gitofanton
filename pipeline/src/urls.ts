// Permanent URL registry and redirects (phase 2 step 3): each repo or tool keeps its assigned URL
// across rank changes; if its base path changes (e.g. a GitHub repo rename), it gets a new URL and
// the old path redirects (301) to the new one. Stored in KV as gzipped JSON ("urls"): 0 D1 reads/writes.
import { existsSync, readFileSync } from 'node:fs'
import { kvGet, kvPut } from './cf.ts'
import type { PageKind } from './items.ts'
import { gunzipJson, gzipJson } from './util.ts'

export const URLS_KV_KEY = 'urls'

export type UrlRegistry = {
  v: 1
  /** changeKey ("repo:<id>" | "tool:<id>") -> permanent URL path without leading/trailing slashes. */
  items: Record<string, string>
  /** Old URL path -> current permanent URL path (flattened: no chains, no self-loops). */
  redirects: Record<string, string>
}

export type UrlCandidate = {
  key: string
  kind: PageKind
  id: number
  base: string
  n?: string
  repo?: string | null
  path?: string | null
  pk?: string | null
  u?: string
}

/** Minimal fields from a previously deployed pages.json entry used to seed an empty KV registry. */
export type LivePageSeed = {
  p: string
  k: PageKind
  n: string
  repo?: string | null
  path?: string | null
  pk?: string | null
  u?: string
}

export const emptyUrlRegistry = (): UrlRegistry => ({ v: 1, items: {}, redirects: {} })

/**
 * Loads the permanent URL registry from KV.
 * Returns `null` ONLY when the key does not exist yet (HTTP 404 on first run).
 * Any KV read failure (5xx, 429, network, corrupt JSON) throws so the caller aborts
 * instead of overwriting the live registry with an empty one.
 */
export async function loadUrlRegistry(
  getter: (key: string) => Promise<Buffer | null> = kvGet,
): Promise<UrlRegistry | null> {
  const buf = await getter(URLS_KV_KEY)
  if (buf === null) return null
  const parsed = gunzipJson<Partial<UrlRegistry>>(buf)
  return { v: 1, items: parsed.items ?? {}, redirects: parsed.redirects ?? {} }
}

/**
 * Guards first-run URL registry initialization when KV has no `urls` key yet.
 * Fails if no live seed pages exist unless `allowEmpty` (`ALLOW_EMPTY_URL_SEED=1`) is set,
 * preventing an evicted cache on the first Phase 2 run from reshuffling live URLs and saving
 * an unseeded registry to KV.
 */
export function resolveUrlSeed(
  registry: UrlRegistry | null,
  seedPages: LivePageSeed[],
  allowEmpty = process.env.ALLOW_EMPTY_URL_SEED === '1',
): LivePageSeed[] {
  if (registry !== null) return []
  if (seedPages.length > 0) return seedPages
  if (allowEmpty) return []
  throw new Error(
    'URL registry is missing in KV and no live pages.json seed was found; refusing to assign or save unseeded URLs (set ALLOW_EMPTY_URL_SEED=1 for a true first deploy)',
  )
}

/** Reads the `pages` array from the first existing pages.json file, or [] if none exists. */
export function readLivePages(filePaths: string[]): LivePageSeed[] {
  for (const file of filePaths) {
    if (!existsSync(file)) continue
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { pages?: LivePageSeed[] }
    if (Array.isArray(parsed.pages) && parsed.pages.length > 0) return parsed.pages
  }
  return []
}

/**
 * Seeds a first-run UrlRegistry from the URLs live on the site today (from the previous deploy's
 * pages.json) so that switching from rank-ordered URLs to permanent (kind, id) URLs preserves
 * every live URL verbatim with zero moves and zero redirects.
 */
export function seedRegistryFromPages(livePages: LivePageSeed[], cands: UrlCandidate[]): UrlRegistry {
  const reg = emptyUrlRegistry()
  if (!livePages.length) return reg
  const claimed = new Set<string>()
  const usedPaths = new Set<string>()

  const pick = (pred: (c: UrlCandidate) => boolean): UrlCandidate | undefined => {
    for (const c of cands) {
      if (!claimed.has(c.key) && pred(c)) return c
    }
    return undefined
  }

  for (const p of livePages) {
    if (!p.p || usedPaths.has(p.p)) continue
    const repoLower = (p.repo ?? (p.k === 'repo' ? p.n : null))?.toLowerCase() ?? null
    const match =
      p.k === 'repo'
        ? pick((c) => c.kind === 'repo' && (c.n?.toLowerCase() === p.n.toLowerCase() || (!!repoLower && c.repo?.toLowerCase() === repoLower)))
        : (pick(
            (c) =>
              c.kind === p.k &&
              c.n === p.n &&
              (c.repo ?? null) === (p.repo ?? null) &&
              (c.path ?? null) === (p.path ?? null) &&
              (c.pk ?? null) === (p.pk ?? null) &&
              (p.u === undefined || c.u === p.u),
          ) ??
          pick(
            (c) =>
              c.kind === p.k &&
              c.n === p.n &&
              (c.repo ?? null) === (p.repo ?? null) &&
              (c.path ?? null) === (p.path ?? null) &&
              sameBase(p.p, c.base),
          ) ??
          pick((c) => c.kind === p.k && sameBase(p.p, c.base)))
    if (!match) continue
    claimed.add(match.key)
    usedPaths.add(p.p)
    reg.items[match.key] = p.p
  }
  return reg
}

export const saveUrlRegistry = (reg: UrlRegistry) => kvPut(URLS_KV_KEY, gzipJson(reg))

/** True when `stored` was assigned from `base` (either exact match or `${base}-<n>` clash suffix). */
export function sameBase(stored: string, base: string): boolean {
  if (stored === base) return true
  if (!stored.startsWith(`${base}-`)) return false
  const suffix = stored.slice(base.length + 1)
  return /^[2-9]\d*$|^1\d+$/.test(suffix)
}

/**
 * Assign permanent URLs to all candidates.
 * - Existing items whose base path did not change keep their stored URL regardless of rank order.
 * - Existing items whose base path changed (rename / repo link change) receive a new unused URL and
 *   leave a flattened 301 redirect from the old URL to the new one.
 * - New items are assigned deterministically by (kind, id) ascending, never by rank, so clashes
 *   cannot swap URLs on future runs even if KV starts empty.
 * - Redirect sources are reserved against `-N` clash suffix allocations (M1); a new item whose own
 *   exact `base` matches an old redirect source may still legitimately claim that base path.
 */
export function assignUrls(cands: UrlCandidate[], current: UrlRegistry) {
  const next: UrlRegistry = {
    v: 1,
    items: { ...current.items },
    redirects: { ...current.redirects },
  }
  const used = new Set<string>(Object.values(next.items))
  const reservedRedirects = new Set<string>(Object.keys(next.redirects))
  const paths = new Map<string, string>()
  let changed = false

  const allocate = (base: string): string => {
    if (!used.has(base)) {
      used.add(base)
      return base
    }
    let p = `${base}-2`
    for (let i = 3; used.has(p) || reservedRedirects.has(p); i++) p = `${base}-${i}`
    used.add(p)
    return p
  }

  // Pass 1: existing items (stable order by kind, id).
  const existing = cands.filter((c) => Object.hasOwn(next.items, c.key)).sort((a, b) => a.kind.localeCompare(b.kind) || a.id - b.id)
  for (const c of existing) {
    const stored = next.items[c.key]
    if (sameBase(stored, c.base)) {
      paths.set(c.key, stored)
      continue
    }
    const fresh = allocate(c.base)
    next.items[c.key] = fresh
    // If `fresh` was previously a redirect source, the live item takes precedence.
    delete next.redirects[fresh]
    reservedRedirects.delete(fresh)
    next.redirects[stored] = fresh
    reservedRedirects.add(stored)
    // Flatten any redirect chains pointing to `stored` so every redirect resolves in 1 hop.
    for (const [old, target] of Object.entries(next.redirects)) {
      if (target === stored) {
        if (old === fresh) {
          delete next.redirects[old]
          reservedRedirects.delete(old)
        } else {
          next.redirects[old] = fresh
        }
      }
    }
    paths.set(c.key, fresh)
    changed = true
  }

  // Pass 2: brand-new items, strictly ordered by (kind, id) so rank order never affects URLs.
  const freshItems = cands.filter((c) => !Object.hasOwn(next.items, c.key)).sort((a, b) => a.kind.localeCompare(b.kind) || a.id - b.id)
  for (const c of freshItems) {
    const p = allocate(c.base)
    next.items[c.key] = p
    if (Object.hasOwn(next.redirects, p)) {
      delete next.redirects[p]
      reservedRedirects.delete(p)
    }
    paths.set(c.key, p)
    changed = true
  }

  return { paths, registry: next, changed }
}
