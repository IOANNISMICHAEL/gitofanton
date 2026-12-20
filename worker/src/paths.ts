// Path validation for the public /og/ and /badge/ routes (phase 1). Only the shapes the pipeline
// writes pass: lower-case segments of [a-z0-9._-] not starting with a dot or dash (pipeline/src/items.ts seg()).

export const ITEM_KINDS = ['repo', 'mcp', 'skill', 'agent', 'plugin'] as const
export const LIST_KINDS = ['category', 'trending'] as const
export type CardKind = (typeof ITEM_KINDS)[number] | (typeof LIST_KINDS)[number]

const SEG = /^[a-z0-9_][a-z0-9._-]{0,99}$/
const OWNER_SEG = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/
const MAX_SEGS = 4
const MAX_LEN = 200

/**
 * "/icon/owner/repo.png" -> { owner: "owner", repo: "repo", key: "owner/repo" }.
 * Null for bad shapes, traversal, uppercase, encoded characters, or wrong extension.
 */
export function parseIconPath(pathname: string): { owner: string; repo: string; key: string } | null {
  if (!pathname.startsWith('/icon/') || !pathname.endsWith('.png')) return null
  const inner = pathname.slice('/icon/'.length, -'.png'.length)
  if (!inner || inner.length > MAX_LEN) return null
  const parts = inner.split('/')
  if (parts.length !== 2) return null
  const [owner, repo] = parts
  if (!OWNER_SEG.test(owner) || !SEG.test(repo)) return null
  return { owner, repo, key: `${owner}/${repo}` }
}

/**
 * "/og/repo/owner/name.png" with prefix "/og/" and ext ".png" -> "repo/owner/name" (the item's page path).
 * Null for anything else: unknown type, bad segment, too long, wrong extension, encoded characters.
 */
export function parseCardPath(pathname: string, prefix: string, ext: string, kinds: readonly string[]): string | null {
  if (!pathname.startsWith(prefix) || !pathname.endsWith(ext)) return null
  const key = pathname.slice(prefix.length, pathname.length - ext.length)
  if (!key || key.length > MAX_LEN) return null
  const [kind, ...rest] = key.split('/')
  if (!kinds.includes(kind) || rest.length < 1 || rest.length > MAX_SEGS) return null
  if (!rest.every((s) => SEG.test(s))) return null
  return key
}

/**
 * "/repo/owner/name/" or "/repo/owner/name" -> { path: "repo/owner/name", hasTrailingSlash: boolean }.
 * Null for anything outside ITEM_KINDS or with invalid/traversal segments.
 */
export function parseItemPath(pathname: string): { path: string; hasTrailingSlash: boolean } | null {
  if (!pathname.startsWith('/') || pathname.length > MAX_LEN + 2) return null
  const hasTrailingSlash = pathname.endsWith('/')
  const key = hasTrailingSlash ? pathname.slice(1, -1) : pathname.slice(1)
  if (!key || key.length > MAX_LEN) return null
  const [kind, ...rest] = key.split('/')
  if (!(ITEM_KINDS as readonly string[]).includes(kind) || rest.length < 1 || rest.length > MAX_SEGS) return null
  if (!rest.every((s) => SEG.test(s))) return null
  return { path: key, hasTrailingSlash }
}

/** Page path ("/repo/a/b/") -> "repo/a/b", or null when it isn't a plausible site path. */
export function normalizePagePath(p: unknown): string | null {
  if (typeof p !== 'string' || p.length > MAX_LEN + 2) return null
  const t = p.replace(/^\/+|\/+$/g, '')
  if (t === '') return ''
  const segs = t.split('/')
  if (segs.length > MAX_SEGS + 2 || !segs.every((s) => SEG.test(s))) return null
  return t
}

/** Site routes a click may come from: the stored page is one of these names, never the raw path. */
export const CLICK_ROUTES = ['trending', 'rising', 'gems', 'apps', 'radar', 'toolbox', 'kits', 'kit', 'search', 'category', 'categories', 'news', 'about'] as const

/**
 * Page path ("repo/a/b", "rising/ai", "") -> the route name stored for a click: "home", "item" for item
 * pages, else the first segment when it is in CLICK_ROUTES. Null for anything else.
 */
export function clickRoute(page: string): string | null {
  if (page === '') return 'home'
  const first = page.split('/')[0]
  if ((ITEM_KINDS as readonly string[]).includes(first)) return 'item'
  return (CLICK_ROUTES as readonly string[]).includes(first) ? first : null
}

/** "https://github.com/Owner/Name/..." -> "owner/name"; null for any other target. */
export function githubRepo(u: unknown): string | null {
  if (typeof u !== 'string' || u.length > 500) return null
  let url: URL
  try {
    url = new URL(u)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com') return null
  const [owner, name] = url.pathname.split('/').filter(Boolean)
  if (!owner || !/^[A-Za-z0-9-]{1,39}$/.test(owner)) return null
  if (!name) return owner.toLowerCase()
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(name)) return null
  return `${owner}/${name}`.toLowerCase()
}
