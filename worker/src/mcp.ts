// Remote MCP server over Streamable HTTP (phase 3, 3.3): stateless JSON-RPC 2.0 at /mcp.
// Reads ONLY static JSON assets (list files, card shards, packed long-tail page shards, search shards)
// with 0 D1 reads and bounded search work (<= 4,000 rows scanned, substring pre-filter, zero-alloc word-prefix
// check; ~2.1 ms cold / ~0.17 ms warm CPU measured in Node — confirm on Workers at deploy). Every returned item
// includes its gitofanton.com URL.
import { record } from './events.ts'
import { loadCard } from './cards.ts'
import { isRedirect, loadPageEntry, type PageData } from './pages.ts'
import { ITEM_KINDS, parseItemPath } from './paths.ts'

export const SITE_URL = 'https://gitofanton.com'
export const MCP_SERVER_NAME = 'git-of-anton'
export const MCP_SERVER_VERSION = '1.0.0'
export const MAX_MCP_BODY_BYTES = 16_384
export const MAX_LIMIT = 50
export const DEFAULT_LIMIT = 10
export const MAX_QUERY_LEN = 100
export const MAX_SEARCH_SCAN = 4_000
export const MAX_DESC_CHARS = 240
export const RATE_LIMIT_WINDOW_MS = 60_000
export const RATE_LIMIT_MAX_REQUESTS = 60
const MAX_FALLBACK_CLIENTS = 1_000
const MAX_CACHED_LISTS = 16
const MAX_CACHED_SEARCH_SHARDS = 16

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const
const DEFAULT_PROTOCOL_VERSION = '2025-06-18'

const WINDOWS = ['today', 'week', 'month', 'all'] as const
const CATEGORIES = [
  'all',
  'ai',
  'devtools',
  'frontend',
  'backend',
  'data',
  'devops',
  'security',
  'gamedev',
  'product',
  'marketing',
  'productivity',
  'research',
  'business',
  'other',
] as const

type ListItem = {
  id: number
  ty: 'repo'
  n: string
  d: string | null
  l: string | null
  c: string
  t: string[]
  s: number
  g: number
  fg: number
  cr: string
  p: string | null
  f?: string
  ip?: string
}

type ListView = {
  list: string
  window: string | null
  category: string
  lang: string | null
  total: number
  items: ListItem[]
}

type SearchIndex = { names: number; split: string[] }
type SearchRow = [name: string, type: string, stars: number, category: string, url: string, repo: string | null]

export type McpEnv = {
  ASSETS: Fetcher
  MCP_RATE_LIMITER?: RateLimit
  EVENTS?: AnalyticsEngineDataset
}

// ---------- Isolate caches (static assets only change on deploy) ----------

const listCache = new Map<string, Promise<ListView | null>>()
const searchShardCache = new Map<string, Promise<SearchRow[]>>()
let searchIndexCache: Promise<SearchIndex> | null = null

// Fallback fixed-window rate limiter when the Workers Rate Limiting binding is absent (e.g. local dev/tests).
const fallbackRates = new Map<string, { windowStart: number; count: number }>()

/** Tests only: reset isolate caches and fallback rate-limiter buckets. */
export function clearMcpCaches() {
  listCache.clear()
  searchShardCache.clear()
  searchIndexCache = null
  fallbackRates.clear()
}

function lruSet<K, V>(map: Map<K, V>, key: K, val: V, max: number) {
  if (map.has(key)) map.delete(key)
  else if (map.size >= max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, val)
}

function fetchList(assets: Fetcher, origin: string, assetPath: string): Promise<ListView | null> {
  const existing = listCache.get(assetPath)
  if (existing) {
    lruSet(listCache, assetPath, existing, MAX_CACHED_LISTS)
    return existing
  }
  const p = assets.fetch(new Request(`${origin}${assetPath}`)).then(async (r) => {
    if (r.status === 404) return null
    if (!r.ok) throw new Error(`list asset ${assetPath}: ${r.status}`)
    return (await r.json()) as ListView
  })
  p.catch(() => listCache.delete(assetPath))
  lruSet(listCache, assetPath, p, MAX_CACHED_LISTS)
  return p
}

function fetchSearchIndex(assets: Fetcher, origin: string): Promise<SearchIndex> {
  if (!searchIndexCache) {
    searchIndexCache = assets.fetch(new Request(`${origin}/data/search/index.json`)).then(async (r) => {
      if (r.status === 404) return { names: 0, split: [] }
      if (!r.ok) throw new Error(`search index: ${r.status}`)
      return (await r.json()) as SearchIndex
    })
    searchIndexCache.catch(() => {
      searchIndexCache = null
    })
  }
  return searchIndexCache
}

function fetchSearchShard(assets: Fetcher, origin: string, key: string): Promise<SearchRow[]> {
  const existing = searchShardCache.get(key)
  if (existing) {
    lruSet(searchShardCache, key, existing, MAX_CACHED_SEARCH_SHARDS)
    return existing
  }
  const p = assets.fetch(new Request(`${origin}/data/search/${key}.json`)).then(async (r) => {
    if (r.status === 404) return []
    if (!r.ok) throw new Error(`search shard ${key}: ${r.status}`)
    return (await r.json()) as SearchRow[]
  })
  p.catch(() => searchShardCache.delete(key))
  lruSet(searchShardCache, key, p, MAX_CACHED_SEARCH_SHARDS)
  return p
}

// ---------- Helpers ----------

const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, GET, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, accept, mcp-session-id, mcp-protocol-version',
  'access-control-expose-headers': 'mcp-session-id, mcp-protocol-version',
}

function mcpJson(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  })
}

function rpcError(id: string | number | null, code: number, message: string, status = 200, extraHeaders?: Record<string, string>) {
  return mcpJson({ jsonrpc: '2.0', id, error: { code, message } }, status, extraHeaders)
}

function truncate(s: string | null | undefined, max = MAX_DESC_CHARS): string | null {
  if (!s) return null
  const clean = s.replace(/\s+/g, ' ').trim()
  if (!clean) return null
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`
}

function langSlug(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/\+/g, 'p')
    .replace(/#/g, 'sharp')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}

function words(name: string): string[] {
  const out = new Set<string>()
  for (const p of name.split(/[^A-Za-z0-9]+/).filter(Boolean)) {
    out.add(p.toLowerCase())
    for (const w of p.split(/(?<=[a-z0-9])(?=[A-Z])/)) out.add(w.toLowerCase())
  }
  return [...out]
}

/** Match a lower-case word prefix without regex splits or Set allocations on the hot search path. */
function hasWordPrefix(text: string, prefix: string): boolean {
  const lower = text.toLowerCase()
  if (lower.length !== text.length) return words(text).some((w) => w.startsWith(prefix))
  let idx = lower.indexOf(prefix)
  while (idx !== -1) {
    if (idx === 0) return true
    const prev = text.charCodeAt(idx - 1)
    const curr = text.charCodeAt(idx)
    const prevIsAlnum = (prev >= 48 && prev <= 57) || (prev >= 65 && prev <= 90) || (prev >= 97 && prev <= 122)
    if (!prevIsAlnum) return true
    // camelCase boundary: [a-z0-9][A-Z]
    const prevIsLowerOrDigit = (prev >= 48 && prev <= 57) || (prev >= 97 && prev <= 122)
    const currIsUpper = curr >= 65 && curr <= 90
    if (prevIsLowerOrDigit && currIsUpper) return true
    idx = lower.indexOf(prefix, idx + 1)
  }
  return false
}

function itemSiteUrl(item: ListItem): string {
  if (item.ip && item.ip.startsWith('/')) return `${SITE_URL}${item.ip}`
  return `${SITE_URL}/repo/${item.n.toLowerCase()}/`
}

function formatListItem(item: ListItem, rank: number) {
  return {
    rank,
    name: item.n,
    url: itemSiteUrl(item),
    github_url: `https://github.com/${item.n}`,
    stars: item.s,
    stars_gained: item.g,
    forks_gained: item.fg,
    language: item.l,
    category: item.c,
    description: truncate(item.d),
    topics: item.t.slice(0, 4),
    created_at: item.cr,
  }
}

function formatPageItem(p: PageData, bestRank?: string) {
  return {
    path: p.p,
    kind: p.k,
    name: p.n,
    url: `${SITE_URL}/${p.p}/`,
    og_image_url: `${SITE_URL}/og/${p.p}.png`,
    external_url: p.u,
    repo: p.repo,
    description: truncate(p.d, 400),
    category: p.c,
    stars: p.s,
    stars_gained: p.g,
    forks: p.f,
    language: p.l,
    license: p.lic,
    homepage: p.home,
    topics: p.t.slice(0, 6),
    created_at: p.cr,
    pushed_at: p.pu,
    archived: p.arch === 1,
    flagged: Boolean(p.flag),
    flag_reason: p.flag ?? null,
    downloads_weekly: p.dl,
    ...(bestRank ? { best_rank: bestRank } : {}),
    similar: p.similar.slice(0, 5).map((r) => ({
      name: r.n,
      kind: r.k,
      stars: r.s,
      stars_gained_week: r.g,
      url: `${SITE_URL}/${r.p}/`,
    })),
  }
}

function formatFlaggedItem(item: ListItem, path: string) {
  return {
    path,
    kind: item.ty,
    name: item.n,
    url: itemSiteUrl(item),
    external_url: `https://github.com/${item.n}`,
    repo: item.n,
    description: truncate(item.d, 400),
    category: item.c,
    stars: item.s,
    stars_gained_week: item.g,
    forks_gained_week: item.fg,
    language: item.l,
    topics: item.t.slice(0, 4),
    created_at: item.cr,
    pushed_at: item.p,
    flagged: true,
    flag_reason: item.f ?? null,
  }
}

class InvalidParamsError extends Error {}

function parseLimit(raw: unknown, fallback = DEFAULT_LIMIT): number {
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_LIMIT) {
    throw new InvalidParamsError(`limit must be an integer between 1 and ${MAX_LIMIT}`)
  }
  return raw
}

function parseCategory(raw: unknown, allowAll = true): string {
  if (raw === undefined) return 'all'
  if (typeof raw !== 'string') throw new InvalidParamsError('category must be a string')
  const val = raw.trim().toLowerCase()
  const valid = allowAll ? (CATEGORIES as readonly string[]) : CATEGORIES.filter((c) => c !== 'all')
  if (!valid.includes(val)) {
    throw new InvalidParamsError(`invalid category "${raw}". Valid values: ${valid.join(', ')}`)
  }
  return val
}

function parseWindow(raw: unknown): (typeof WINDOWS)[number] {
  if (raw === undefined) return 'week'
  if (typeof raw !== 'string') throw new InvalidParamsError('window must be a string')
  const val = raw.trim().toLowerCase()
  if (!(WINDOWS as readonly string[]).includes(val)) {
    throw new InvalidParamsError(`invalid window "${raw}". Valid values: ${WINDOWS.join(', ')}`)
  }
  return val as (typeof WINDOWS)[number]
}

// ---------- Rate limiting ----------

function clientKey(request: Request): string {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim()
  if (cfIp) return `mcp:${cfIp}`
  const xff = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  if (xff) return `mcp:${xff}`
  return 'mcp:unknown'
}

async function checkRateLimit(request: Request, env: McpEnv, nowMs = Date.now()): Promise<boolean> {
  const key = clientKey(request)
  if (env.MCP_RATE_LIMITER) {
    try {
      const { success } = await env.MCP_RATE_LIMITER.limit({ key })
      return success
    } catch {
      // Transient limiter failure: fall through to bounded in-isolate limiter instead of returning 500.
    }
  }
  // Documented in-isolate fixed-window fallback when the Rate Limiting binding is unavailable.
  const bucket = fallbackRates.get(key)
  if (!bucket || nowMs - bucket.windowStart >= RATE_LIMIT_WINDOW_MS) {
    if (!bucket && fallbackRates.size >= MAX_FALLBACK_CLIENTS) {
      const oldest = fallbackRates.keys().next().value
      if (oldest !== undefined) fallbackRates.delete(oldest)
    }
    fallbackRates.set(key, { windowStart: nowMs, count: 1 })
    return true
  }
  if (bucket.count >= RATE_LIMIT_MAX_REQUESTS) return false
  bucket.count++
  return true
}

// ---------- Tool definitions ----------

export const MCP_TOOLS = [
  {
    name: 'get_trending',
    description:
      'Get trending GitHub repositories tracked on Git of Anton, ranked by size-adjusted star growth. Every result includes its gitofanton.com URL.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        window: {
          type: 'string',
          enum: [...WINDOWS],
          default: 'week',
          description: 'Time window: today, week, month, or all.',
        },
        category: {
          type: 'string',
          enum: [...CATEGORIES],
          default: 'all',
          description: 'Category slug (e.g. ai, devtools, frontend, backend, security) or all.',
        },
        language: {
          type: 'string',
          maxLength: 40,
          description: 'Optional programming language filter (e.g. TypeScript, Python, Rust, Go).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LIMIT,
          default: DEFAULT_LIMIT,
          description: `Maximum items to return (1-${MAX_LIMIT}).`,
        },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_hidden_gems',
    description:
      'Get Hidden Gems from Git of Anton: smaller GitHub repositories (50-2,000 stars) growing fast relative to their size with real activity. Every result includes its gitofanton.com URL.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        category: {
          type: 'string',
          enum: [...CATEGORIES],
          default: 'all',
          description: 'Category slug or all.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LIMIT,
          default: DEFAULT_LIMIT,
          description: `Maximum items to return (1-${MAX_LIMIT}).`,
        },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_item',
    description:
      'Look up a specific tracked repository, MCP server, agent skill, coding agent, or plugin by its Git of Anton path (e.g. "repo/vercel/next.js", "mcp/io.github.user/server") or GitHub repo ("owner/name").',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: {
          type: 'string',
          maxLength: 202,
          description: 'Item page path such as "repo/owner/name", "mcp/namespace/name", "skill/owner/repo/skill", or "agent/name".',
        },
        repo: {
          type: 'string',
          maxLength: 145,
          description: 'Shorthand GitHub repo "owner/name" (equivalent to path "repo/owner/name").',
        },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'search_items',
    description:
      'Search across the top 50,000 tracked repositories, MCP servers, agent skills, coding agents, and plugins on Git of Anton. Every result includes its gitofanton.com URL.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          minLength: 2,
          maxLength: MAX_QUERY_LEN,
          description: 'Search query (at least 2 alphanumeric characters). Matches word prefixes in names and repos.',
        },
        type: {
          type: 'string',
          enum: [...ITEM_KINDS],
          description: 'Optional item type filter: repo, mcp, skill, agent, or plugin.',
        },
        category: {
          type: 'string',
          enum: CATEGORIES.filter((c) => c !== 'all'),
          description: 'Optional category slug filter.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LIMIT,
          default: 15,
          description: `Maximum results to return (1-${MAX_LIMIT}).`,
        },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
] as const

// ---------- Tool execution ----------

type ToolResult = {
  content: [{ type: 'text'; text: string }]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

function okTool(payload: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  }
}

function errTool(message: string): ToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  }
}

async function runGetTrending(args: Record<string, unknown>, env: McpEnv, origin: string): Promise<ToolResult> {
  const window = parseWindow(args.window)
  const category = parseCategory(args.category, true)
  const limit = parseLimit(args.limit, DEFAULT_LIMIT)

  let language: string | null = null
  if (args.language !== undefined) {
    if (typeof args.language !== 'string' || args.language.trim().length === 0 || args.language.length > 40) {
      throw new InvalidParamsError('language must be a non-empty string up to 40 characters')
    }
    const slug = langSlug(args.language)
    if (!slug || !/^[a-z0-9-]{1,30}$/.test(slug)) {
      throw new InvalidParamsError('invalid language')
    }
    language = slug
  }

  const assetPath = language
    ? `/data/lists/trending/${window}/lang/${language}.json`
    : `/data/lists/trending/${window}/${category}.json`
  const view = await fetchList(env.ASSETS, origin, assetPath)
  if (!view) {
    return okTool({
      list: 'trending',
      window,
      category,
      language,
      url: `${SITE_URL}/trending/${window}/`,
      total: 0,
      items: [],
    })
  }

  let items = view.items.filter((i) => !i.f)
  if (language && category !== 'all') {
    items = items.filter((i) => i.c === category)
  }
  const sliced = items.slice(0, limit).map((item, idx) => formatListItem(item, idx + 1))
  const listUrl = language
    ? `${SITE_URL}/trending/${window}/lang/${language}/`
    : category === 'all'
      ? `${SITE_URL}/trending/${window === 'today' ? '' : `${window}/`}`
      : `${SITE_URL}/trending/${window}/${category}/`

  return okTool({
    list: 'trending',
    window,
    category,
    language,
    url: listUrl,
    total: view.total,
    items: sliced,
  })
}

async function runGetHiddenGems(args: Record<string, unknown>, env: McpEnv, origin: string): Promise<ToolResult> {
  const category = parseCategory(args.category, true)
  const limit = parseLimit(args.limit, DEFAULT_LIMIT)

  const view = await fetchList(env.ASSETS, origin, `/data/lists/gems/${category}.json`)
  if (!view) {
    return okTool({
      list: 'gems',
      category,
      url: category === 'all' ? `${SITE_URL}/gems/` : `${SITE_URL}/gems/${category}/`,
      total: 0,
      items: [],
    })
  }

  const sliced = view.items
    .filter((i) => !i.f)
    .slice(0, limit)
    .map((item, idx) => formatListItem(item, idx + 1))

  return okTool({
    list: 'gems',
    category,
    url: category === 'all' ? `${SITE_URL}/gems/` : `${SITE_URL}/gems/${category}/`,
    total: view.total,
    items: sliced,
  })
}

async function runGetItem(args: Record<string, unknown>, env: McpEnv, origin: string): Promise<ToolResult> {
  let rawPath: string | null = null
  if (args.path !== undefined) {
    if (typeof args.path !== 'string' || args.path.length > 202) {
      throw new InvalidParamsError('path must be a string up to 202 characters')
    }
    rawPath = args.path.trim().toLowerCase()
  } else if (args.repo !== undefined) {
    if (typeof args.repo !== 'string' || args.repo.length > 145) {
      throw new InvalidParamsError('repo must be a string "owner/name"')
    }
    const cleaned = args.repo.trim().replace(/^\/+|\/+$/g, '').toLowerCase()
    if (!cleaned.includes('/')) {
      throw new InvalidParamsError('repo must be in "owner/name" format')
    }
    rawPath = `repo/${cleaned}`
  } else {
    throw new InvalidParamsError('provide either "path" (e.g. "repo/owner/name") or "repo" ("owner/name")')
  }

  const normalized = parseItemPath(rawPath.startsWith('/') ? rawPath : `/${rawPath}`)
  if (!normalized) {
    throw new InvalidParamsError(`invalid item path "${rawPath}"`)
  }
  let targetPath = normalized.path

  // Check packed long-tail page shard first (also resolves permanent-URL redirects).
  let pageFound = await loadPageEntry(env.ASSETS, origin, targetPath).catch(() => null)
  if (pageFound && isRedirect(pageFound.entry)) {
    const redir = parseItemPath(`/${pageFound.entry.to}`)
    if (redir) {
      targetPath = redir.path
      pageFound = await loadPageEntry(env.ASSETS, origin, targetPath).catch(() => null)
    } else {
      pageFound = null
    }
  }

  const card = await loadCard(env.ASSETS, origin, targetPath).catch(() => null)

  if (pageFound && !isRedirect(pageFound.entry)) {
    return okTool({
      item: formatPageItem(pageFound.entry, card?.b ?? card?.r),
      generated_at: pageFound.generatedAt,
    })
  }

  if (card) {
    return okTool({
      item: {
        path: targetPath,
        kind: card.k,
        name: card.n,
        url: `${SITE_URL}/${targetPath}/`,
        og_image_url: `${SITE_URL}/og/${targetPath}.png`,
        category: card.c ?? null,
        stars: card.s ?? 0,
        stars_gained_week: card.g ?? 0,
        downloads_weekly: card.dl ?? null,
        best_rank: card.b ?? card.r ?? null,
        flagged: false,
        flag_reason: null,
      },
    })
  }

  // Flagged repos are omitted from pages.json and cards/*.json by pipeline/src/items.ts,
  // and written to /data/flagged.json with the flag reason in `f` (pipeline/src/write-json.ts).
  if (targetPath.startsWith('repo/')) {
    const repoName = targetPath.slice('repo/'.length)
    const flaggedView = await fetchList(env.ASSETS, origin, '/data/flagged.json').catch(() => null)
    const hit = flaggedView?.items.find(
      (i) => i.f && (i.n.toLowerCase() === repoName || i.ip?.replace(/^\/+|\/+$/g, '').toLowerCase() === targetPath),
    )
    if (hit) {
      return okTool({ item: formatFlaggedItem(hit, targetPath) })
    }
  }

  return errTool(`Item not found: ${targetPath}`)
}

async function runSearchItems(args: Record<string, unknown>, env: McpEnv, origin: string): Promise<ToolResult> {
  if (typeof args.query !== 'string') {
    throw new InvalidParamsError('query must be a string')
  }
  const rawQuery = args.query.trim()
  if (rawQuery.length < 2 || rawQuery.length > MAX_QUERY_LEN) {
    throw new InvalidParamsError(`query must be between 2 and ${MAX_QUERY_LEN} characters`)
  }
  const limit = parseLimit(args.limit, 15)

  let typeFilter: string | null = null
  if (args.type !== undefined) {
    if (typeof args.type !== 'string' || !(ITEM_KINDS as readonly string[]).includes(args.type)) {
      throw new InvalidParamsError(`invalid type "${String(args.type)}". Valid values: ${ITEM_KINDS.join(', ')}`)
    }
    typeFilter = args.type
  }

  const categoryFilter = args.category !== undefined ? parseCategory(args.category, false) : null

  const terms = rawQuery.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  const first = terms[0]
  if (!first || first.length < 2) {
    throw new InvalidParamsError('query must start with a word of at least 2 alphanumeric characters')
  }

  const { split } = await fetchSearchIndex(env.ASSETS, origin)
  const shardKey = first.length >= 3 && split.includes(first.slice(0, 2)) ? first.slice(0, 3) : first.slice(0, 2)
  const rows = await fetchSearchShard(env.ASSETS, origin, shardKey)
  const rest = terms.slice(1)

  const results: Record<string, unknown>[] = []
  const scanLimit = Math.min(rows.length, MAX_SEARCH_SCAN)
  for (let i = 0; i < scanLimit; i++) {
    const row = rows[i]
    if (typeFilter && row[1] !== typeFilter) continue
    if (categoryFilter && row[3] !== categoryFilter) continue
    const hay = row[5] ? `${row[0]} ${row[5]}`.toLowerCase() : row[0].toLowerCase()
    if (!hay.includes(first)) continue
    if (rest.length > 0 && rest.some((r) => !hay.includes(r))) continue
    if (!hasWordPrefix(row[0], first) && !(row[5] && hasWordPrefix(row[5], first))) continue
    if (rest.length > 0 && rest.some((t) => !hasWordPrefix(row[0], t) && !(row[5] && hasWordPrefix(row[5], t)))) continue

    const isSitePath = row[4].startsWith('/')
    results.push({
      name: row[0],
      type: row[1],
      stars: row[2],
      category: row[3],
      url: isSitePath ? `${SITE_URL}${row[4]}` : `${SITE_URL}/search/?q=${encodeURIComponent(row[0])}`,
      ...(!isSitePath ? { external_url: row[4] } : {}),
      ...(row[5] ? { repo: row[5] } : {}),
    })
    if (results.length >= limit) break
  }

  return okTool({
    query: rawQuery,
    search_url: `${SITE_URL}/search/?q=${encodeURIComponent(rawQuery)}`,
    count: results.length,
    items: results,
  })
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  env: McpEnv,
  origin: string,
): Promise<ToolResult> {
  switch (name) {
    case 'get_trending':
      return runGetTrending(args, env, origin)
    case 'get_hidden_gems':
      return runGetHiddenGems(args, env, origin)
    case 'get_item':
      return runGetItem(args, env, origin)
    case 'search_items':
      return runSearchItems(args, env, origin)
    default:
      throw new InvalidParamsError(`Unknown tool: ${name}`)
  }
}

// ---------- Request handler ----------

async function readCapped(request: Request, max: number): Promise<string | null> {
  if (Number(request.headers.get('content-length') ?? 0) > max) return null
  if (!request.body) return ''
  const reader = request.body.getReader()
  const parts: Uint8Array[] = []
  let n = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    n += value.byteLength
    if (n > max) {
      await reader.cancel().catch(() => {})
      return null
    }
    parts.push(value)
  }
  const buf = new Uint8Array(n)
  let o = 0
  for (const p of parts) {
    buf.set(p, o)
    o += p.byteLength
  }
  return new TextDecoder().decode(buf)
}

function negotiateProtocol(requested: unknown): string {
  if (typeof requested === 'string' && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested
  }
  return DEFAULT_PROTOCOL_VERSION
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export async function handleMcp(request: Request, env: McpEnv, url: URL): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'access-control-max-age': '86400' } })
  }

  // Stateless Streamable HTTP: GET (server-initiated SSE) and DELETE (session termination) are not offered.
  if (request.method !== 'POST') {
    return new Response(null, {
      status: 405,
      headers: { allow: 'POST, OPTIONS', 'cache-control': 'no-store', ...CORS_HEADERS },
    })
  }

  const allowed = await checkRateLimit(request, env)
  if (!allowed) {
    return rpcError(null, -32029, 'Rate limit exceeded. Try again in 60 seconds.', 429, { 'retry-after': '60' })
  }

  const contentType = request.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().includes('application/json')) {
    return rpcError(null, -32600, 'Content-Type must be application/json', 415)
  }

  const text = await readCapped(request, MAX_MCP_BODY_BYTES)
  if (text === null) {
    return rpcError(null, -32600, `Request body exceeds ${MAX_MCP_BODY_BYTES} bytes`, 413)
  }

  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return rpcError(null, -32700, 'Parse error: invalid JSON', 400)
  }

  // Stateless server makes no server-to-client requests; accept JSON-RPC response objects with 202 per spec.
  if (
    isPlainObject(body) &&
    body.jsonrpc === '2.0' &&
    !Object.hasOwn(body, 'method') &&
    (Object.hasOwn(body, 'result') || Object.hasOwn(body, 'error'))
  ) {
    return new Response(null, { status: 202, headers: { 'cache-control': 'no-store', ...CORS_HEADERS } })
  }

  if (!isPlainObject(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string' || body.method.length === 0 || body.method.length > 64) {
    return rpcError(null, -32600, 'Invalid Request: expected a single JSON-RPC 2.0 object', 400)
  }

  const hasId = Object.hasOwn(body, 'id')
  const rawId = body.id
  if (hasId && rawId !== null && typeof rawId !== 'string' && typeof rawId !== 'number') {
    return rpcError(null, -32600, 'Invalid Request: id must be a string, number, or null', 400)
  }
  const id = (rawId ?? null) as string | number | null

  // JSON-RPC notifications (no id) get 202 Accepted per MCP Streamable HTTP transport spec.
  if (!hasId) {
    return new Response(null, { status: 202, headers: { 'cache-control': 'no-store', ...CORS_HEADERS } })
  }

  const headerProto = negotiateProtocol(request.headers.get('mcp-protocol-version'))

  switch (body.method) {
    case 'initialize': {
      const params = isPlainObject(body.params) ? body.params : {}
      const protocolVersion = negotiateProtocol(params.protocolVersion)
      return mcpJson(
        {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
            instructions:
              'Query trending GitHub repositories, hidden gems, MCP servers, agent skills, and coding agents tracked on gitofanton.com. All results include gitofanton.com links.',
          },
        },
        200,
        { 'mcp-protocol-version': protocolVersion },
      )
    }

    case 'ping':
      return mcpJson({ jsonrpc: '2.0', id, result: {} }, 200, { 'mcp-protocol-version': headerProto })

    case 'tools/list':
      return mcpJson({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } }, 200, { 'mcp-protocol-version': headerProto })

    case 'tools/call': {
      const params = body.params
      if (!isPlainObject(params) || typeof params.name !== 'string' || params.name.length === 0 || params.name.length > 64) {
        return rpcError(id, -32602, 'Invalid params: expected { name: string, arguments?: object }', 200, {
          'mcp-protocol-version': headerProto,
        })
      }
      if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
        return rpcError(id, -32602, 'Invalid params: arguments must be an object', 200, {
          'mcp-protocol-version': headerProto,
        })
      }
      try {
        const result = await callTool(params.name, (params.arguments ?? {}) as Record<string, unknown>, env, url.origin)
        // Phase 4 snapshot: count successful calls per tool (unknown names threw above, so are never stored).
        record(env.EVENTS, 'mcp', 'mcp', params.name)
        return mcpJson({ jsonrpc: '2.0', id, result }, 200, { 'mcp-protocol-version': headerProto })
      } catch (e) {
        if (e instanceof InvalidParamsError) {
          return rpcError(id, -32602, e.message, 200, { 'mcp-protocol-version': headerProto })
        }
        return rpcError(id, -32603, 'Internal error while reading static data', 200, {
          'mcp-protocol-version': headerProto,
        })
      }
    }

    default:
      return rpcError(id, -32601, `Method not found: ${body.method}`, 200, { 'mcp-protocol-version': headerProto })
  }
}
