// Phase 3 (3.3): Remote MCP server at /mcp (Streamable HTTP JSON-RPC 2.0, tools, validation, rate limits).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.ts'
import { clearCardCache, shardOf } from '../src/cards.ts'
import { clearMcpCaches, MAX_MCP_BODY_BYTES, RATE_LIMIT_MAX_REQUESTS } from '../src/mcp.ts'
import { clearPageCache, pageShardOf, type PageData, type PageShardEntry } from '../src/pages.ts'

const ORIGIN = 'https://gitofanton.com'

const FLAG_REASON =
  'Burst: +400 stars on 2026-12-18 (20× its usual day) with 1 new fork and 0 issues, PRs or pushes'

function mkPage(p: string, overrides: Partial<PageData> = {}): PageData {
  return {
    p,
    k: 'repo',
    n: 'acme/long-tail',
    d: 'A long-tail tracked project.',
    c: 'devtools',
    repo: 'acme/long-tail',
    u: 'https://github.com/acme/long-tail',
    s: 320,
    g: { today: 5, week: 28, month: 90, all: 320 },
    f: 18,
    l: 'Rust',
    lic: 'MIT',
    home: null,
    t: ['cli', 'rust'],
    a: null,
    cr: '2025-05-01',
    pu: '2026-12-19',
    seen: '2026-12-20',
    arch: 0,
    flag: null,
    dl: null,
    pk: null,
    reg: null,
    rm: 0,
    path: null,
    hist: [],
    same: [],
    similar: [{ p: 'repo/acme/alt', n: 'acme/alt', k: 'repo', s: 500, g: 40 }],
    ...overrides,
  }
}

type FixtureOpts = {
  rateLimit?: { limit: (o: { key: string }) => Promise<{ success: boolean }> }
}

function setup(opts: FixtureOpts = {}) {
  clearCardCache()
  clearPageCache()
  clearMcpCaches()

  const store = new Map<string, Response>()
  ;(globalThis as unknown as { caches: unknown }).caches = {
    default: {
      match: async (k: string) => store.get(k)?.clone(),
      put: async (k: string, r: Response) => void store.set(k, r),
    },
  }

  const cardMap: Record<string, Record<string, unknown>> = {
    'repo/vercel/next.js': {
      k: 'Repository',
      n: 'vercel/next.js',
      c: 'Frontend & design',
      s: 130_000,
      g: 420,
      b: '#2 trending this week',
    },
    'mcp/io.github.user/server': {
      k: 'MCP server',
      n: 'io.github.user/server',
      c: 'AI & agents',
      s: 800,
      g: 45,
      dl: 2400,
    },
  }
  const cardShards = new Map<number, Record<string, Record<string, unknown>>>()
  for (const [k, v] of Object.entries(cardMap)) {
    const n = shardOf(k)
    cardShards.set(n, { ...(cardShards.get(n) ?? {}), [k]: v })
  }

  const pageEntries: Record<string, PageShardEntry> = {
    'repo/acme/long-tail': mkPage('repo/acme/long-tail'),
    'repo/acme/old-name': { to: 'repo/acme/long-tail' },
    'repo/acme/flagged-page': mkPage('repo/acme/flagged-page', {
      n: 'acme/flagged-page',
      repo: 'acme/flagged-page',
      u: 'https://github.com/acme/flagged-page',
      flag: FLAG_REASON,
    }),
    'mcp/io.github.demo/tool': mkPage('mcp/io.github.demo/tool', {
      k: 'mcp',
      n: 'demo-tool',
      c: 'ai',
      repo: 'demo/tool',
      u: 'https://github.com/demo/tool',
      dl: 1500,
    }),
  }
  const pageShards = new Map<number, Record<string, PageShardEntry>>()
  for (const [k, v] of Object.entries(pageEntries)) {
    const n = pageShardOf(k)
    pageShards.set(n, { ...(pageShards.get(n) ?? {}), [k]: v })
  }

  const trendingWeekAll = {
    list: 'trending',
    window: 'week',
    category: 'all',
    lang: null,
    total: 2,
    items: [
      {
        id: 1,
        ty: 'repo',
        n: 'acme/rocket',
        d: 'Fast rocket engine in Rust',
        l: 'Rust',
        c: 'devtools',
        t: ['rust', 'cli'],
        s: 2400,
        g: 510,
        fg: 40,
        cr: '2026-02-01',
        p: '2026-12-19',
        ip: '/repo/acme/rocket/',
      },
      {
        id: 2,
        ty: 'repo',
        n: 'bad/flagged-repo',
        d: 'Should be excluded',
        l: 'Python',
        c: 'ai',
        t: [],
        s: 900,
        g: 400,
        fg: 1,
        cr: '2026-12-15',
        p: '2026-12-19',
        f: 'unusual burst',
        ip: '/repo/bad/flagged-repo/',
      },
    ],
  }

  const trendingWeekRust = {
    list: 'trending',
    window: 'week',
    category: 'all',
    lang: 'rust',
    total: 1,
    items: [trendingWeekAll.items[0]],
  }

  const gemsAi = {
    list: 'gems',
    window: null,
    category: 'ai',
    lang: null,
    total: 2,
    items: [
      {
        id: 3,
        ty: 'repo',
        n: 'small/ai-gem',
        d: 'Compact local inference library',
        l: 'Python',
        c: 'ai',
        t: ['llm'],
        s: 340,
        g: 95,
        fg: 14,
        cr: '2026-06-01',
        p: '2026-12-19',
        ip: '/repo/small/ai-gem/',
      },
      {
        id: 4,
        ty: 'repo',
        n: 'bad/flagged-gem',
        d: 'Should be excluded from gems',
        l: 'Python',
        c: 'ai',
        t: ['llm'],
        s: 280,
        g: 200,
        fg: 0,
        cr: '2026-12-14',
        p: '2026-12-19',
        f: FLAG_REASON,
      },
    ],
  }

  // Real pipeline/src/write-json.ts shape: flagged repos have `f` and typically omit `ip`
  // because pipeline/src/items.ts skips flagged repos from selectPages().
  const flaggedJson = {
    total: 1,
    items: [
      {
        id: 2,
        ty: 'repo',
        n: 'Bad/Flagged-Repo',
        d: 'Flagged by burst check',
        l: 'Python',
        c: 'ai',
        t: ['ai'],
        s: 900,
        g: 400,
        fg: 1,
        a: 'https://avatars.githubusercontent.com/u/1?v=4',
        cr: '2026-12-15',
        p: '2026-12-19',
        f: FLAG_REASON,
      },
    ],
  }

  const searchIndex = { names: 4, split: ['mc'] }
  const searchShards: Record<string, unknown[]> = {
    mcp: [
      ['mcp-postgres', 'mcp', 1200, 'data', '/mcp/io.github.pg/mcp-postgres/', 'pg/mcp-postgres'],
      ['mcp-external', 'mcp', 400, 'ai', 'https://github.com/ext/mcp-external', 'ext/mcp-external'],
    ],
    ro: [
      ['acme/rocket', 'repo', 2400, 'devtools', '/repo/acme/rocket/', null],
      ['acme/rocket-cli', 'repo', 800, 'devtools', '/repo/acme/rocket-cli/', null],
    ],
  }

  const ASSETS = {
    fetch: async (req: Request) => {
      const u = new URL(req.url)
      if (u.pathname === '/data/lists/trending/week/all.json') return Response.json(trendingWeekAll)
      if (u.pathname === '/data/lists/trending/week/lang/rust.json') return Response.json(trendingWeekRust)
      if (u.pathname === '/data/lists/gems/ai.json') return Response.json(gemsAi)
      if (u.pathname === '/data/flagged.json') return Response.json(flaggedJson)
      if (u.pathname === '/data/search/index.json') return Response.json(searchIndex)
      const sm = u.pathname.match(/^\/data\/search\/([a-z0-9]{2,3})\.json$/)
      if (sm && Object.hasOwn(searchShards, sm[1])) return Response.json(searchShards[sm[1]])
      const cm = u.pathname.match(/^\/data\/cards\/(\d\d)\.json$/)
      if (cm) return Response.json(cardShards.get(Number(cm[1])) ?? {})
      const pm = u.pathname.match(/^\/data\/pages\/(\d{4})\.json$/)
      if (pm) return Response.json({ g: '2026-12-20T12:00:00Z', e: pageShards.get(Number(pm[1])) ?? {} })
      return new Response('not found', { status: 404 })
    },
  }

  const waits: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} }
  const events: string[][] = []
  const env = {
    ASSETS,
    IMAGES: {},
    EVENTS: { writeDataPoint: (d: { blobs: string[] }) => void events.push(d.blobs) },
    ...(opts.rateLimit ? { MCP_RATE_LIMITER: opts.rateLimit } : {}),
  } as never

  const mcp = async (body: unknown, headers: Record<string, string> = {}) => {
    const res = await worker.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.1', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }) as never,
      env,
      ctx as never,
    )
    await Promise.all(waits)
    return res as unknown as Response
  }

  const raw = async (path: string, init?: RequestInit) => {
    const res = await worker.fetch(new Request(`${ORIGIN}${path}`, init) as never, env, ctx as never)
    await Promise.all(waits)
    return res as unknown as Response
  }

  return { mcp, raw, events }
}

// ---------- Transport & protocol ----------

test('MCP transport handles OPTIONS, rejects GET/DELETE, bad content-type, and oversized bodies', async () => {
  const { mcp, raw } = setup()

  const opt = await raw('/mcp', { method: 'OPTIONS' })
  assert.equal(opt.status, 204)
  assert.equal(opt.headers.get('access-control-allow-origin'), '*')

  const get = await raw('/mcp', { method: 'GET' })
  assert.equal(get.status, 405)
  assert.match(get.headers.get('allow') ?? '', /POST/)

  const del = await raw('/mcp', { method: 'DELETE' })
  assert.equal(del.status, 405)

  const wrongCt = await raw('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: '{}',
  })
  assert.equal(wrongCt.status, 415)

  const big = 'x'.repeat(MAX_MCP_BODY_BYTES + 100)
  const tooLarge = await mcp(big)
  assert.equal(tooLarge.status, 413)
})

test('MCP JSON-RPC handles initialize, notifications, ping, parse errors, and unknown methods', async () => {
  const { mcp } = setup()

  const init = await mcp({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
  })
  assert.equal(init.status, 200)
  const initBody = (await init.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } }
  assert.equal(initBody.result.protocolVersion, '2025-06-18')
  assert.equal(initBody.result.serverInfo.name, 'git-of-anton')

  const notif = await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(notif.status, 202)

  const ping = await mcp({ jsonrpc: '2.0', id: 2, method: 'ping' })
  assert.deepEqual(await ping.json(), { jsonrpc: '2.0', id: 2, result: {} })

  const badJson = await mcp('{not-json')
  assert.equal(badJson.status, 400)
  assert.equal(((await badJson.json()) as { error: { code: number } }).error.code, -32700)

  const batch = await mcp([{ jsonrpc: '2.0', id: 1, method: 'ping' }])
  assert.equal(batch.status, 400)
  assert.equal(((await batch.json()) as { error: { code: number } }).error.code, -32600)

  const unknownMethod = await mcp({ jsonrpc: '2.0', id: 3, method: 'resources/list' })
  assert.equal(unknownMethod.status, 200)
  assert.equal(((await unknownMethod.json()) as { error: { code: number } }).error.code, -32601)
})

// ---------- Tools ----------

test('tools/list returns all four read-only tools', async () => {
  const { mcp } = setup()
  const res = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(res.status, 200)
  const body = (await res.json()) as { result: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] } }
  assert.deepEqual(
    body.result.tools.map((t) => t.name),
    ['get_trending', 'get_hidden_gems', 'get_item', 'search_items'],
  )
  for (const t of body.result.tools) assert.equal(t.annotations?.readOnlyHint, true)
})

test('get_trending returns items with gitofanton.com URLs and excludes flagged repos', async () => {
  const { mcp } = setup()
  const res = await mcp({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_trending', arguments: { window: 'week', limit: 5 } },
  })
  const body = (await res.json()) as {
    result: { structuredContent: { items: { name: string; url: string }[] } }
  }
  assert.equal(body.result.structuredContent.items.length, 1)
  assert.equal(body.result.structuredContent.items[0].name, 'acme/rocket')
  assert.equal(body.result.structuredContent.items[0].url, 'https://gitofanton.com/repo/acme/rocket/')

  // Language filter works too
  const rust = await mcp({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'get_trending', arguments: { window: 'week', language: 'Rust', category: 'devtools' } },
  })
  const rustBody = (await rust.json()) as { result: { structuredContent: { items: { name: string; url: string }[] } } }
  assert.equal(rustBody.result.structuredContent.items.length, 1)
  assert.equal(rustBody.result.structuredContent.items[0].url, 'https://gitofanton.com/repo/acme/rocket/')
})

test('get_hidden_gems returns category-filtered gems with gitofanton.com URLs', async () => {
  const { mcp } = setup()
  const res = await mcp({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_hidden_gems', arguments: { category: 'ai', limit: 3 } },
  })
  const body = (await res.json()) as {
    result: { structuredContent: { url: string; items: { name: string; url: string }[] } }
  }
  assert.equal(body.result.structuredContent.url, 'https://gitofanton.com/gems/ai/')
  assert.equal(body.result.structuredContent.items.length, 1)
  assert.equal(body.result.structuredContent.items[0].name, 'small/ai-gem')
  assert.equal(body.result.structuredContent.items[0].url, 'https://gitofanton.com/repo/small/ai-gem/')
})

test('get_item resolves long-tail pages, redirects, top-10k cards, and reports missing items', async () => {
  const { mcp } = setup()

  // Long-tail via repo shorthand
  const lt = await mcp({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_item', arguments: { repo: 'acme/long-tail' } },
  })
  const ltBody = (await lt.json()) as { result: { structuredContent: { item: { url: string; stars: number } } } }
  assert.equal(ltBody.result.structuredContent.item.url, 'https://gitofanton.com/repo/acme/long-tail/')
  assert.equal(ltBody.result.structuredContent.item.stars, 320)

  // Redirect entry resolves to target
  const redir = await mcp({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'get_item', arguments: { path: 'repo/acme/old-name' } },
  })
  const redirBody = (await redir.json()) as { result: { structuredContent: { item: { path: string; url: string } } } }
  assert.equal(redirBody.result.structuredContent.item.path, 'repo/acme/long-tail')
  assert.equal(redirBody.result.structuredContent.item.url, 'https://gitofanton.com/repo/acme/long-tail/')

  // Top-10k item served from card shard
  const card = await mcp({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'get_item', arguments: { path: '/repo/vercel/next.js/' } },
  })
  const cardBody = (await card.json()) as {
    result: { structuredContent: { item: { name: string; url: string; best_rank: string } } }
  }
  assert.equal(cardBody.result.structuredContent.item.name, 'vercel/next.js')
  assert.equal(cardBody.result.structuredContent.item.url, 'https://gitofanton.com/repo/vercel/next.js/')
  assert.equal(cardBody.result.structuredContent.item.best_rank, '#2 trending this week')

  // Missing item returns isError: true
  const miss = await mcp({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'get_item', arguments: { repo: 'nobody/missing' } },
  })
  const missBody = (await miss.json()) as { result: { isError: boolean } }
  assert.equal(missBody.result.isError, true)
})

test('search_items searches split and non-split shards and always returns gitofanton.com URLs', async () => {
  const { mcp } = setup()

  const splitRes = await mcp({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'search_items', arguments: { query: 'mcp', type: 'mcp', limit: 10 } },
  })
  const splitBody = (await splitRes.json()) as {
    result: { structuredContent: { items: { name: string; url: string; external_url?: string }[] } }
  }
  assert.equal(splitBody.result.structuredContent.items.length, 2)
  assert.equal(splitBody.result.structuredContent.items[0].url, 'https://gitofanton.com/mcp/io.github.pg/mcp-postgres/')
  assert.ok(splitBody.result.structuredContent.items[1].url.startsWith('https://gitofanton.com/'))
  assert.equal(splitBody.result.structuredContent.items[1].external_url, 'https://github.com/ext/mcp-external')

  const catRes = await mcp({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'search_items', arguments: { query: 'rocket', category: 'devtools' } },
  })
  const catBody = (await catRes.json()) as { result: { structuredContent: { items: { name: string; url: string }[] } } }
  assert.equal(catBody.result.structuredContent.items.length, 2)
  assert.equal(catBody.result.structuredContent.items[0].url, 'https://gitofanton.com/repo/acme/rocket/')

  // Multi-term search requires every term to match a word prefix (not trailing substrings).
  const subMiss = await mcp({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'search_items', arguments: { query: 'rocket ket' } },
  })
  const subMissBody = (await subMiss.json()) as { result: { structuredContent: { items: { name: string }[] } } }
  assert.deepEqual(subMissBody.result.structuredContent.items, [])

  const multiHit = await mcp({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'search_items', arguments: { query: 'rocket cli' } },
  })
  const multiHitBody = (await multiHit.json()) as { result: { structuredContent: { items: { name: string }[] } } }
  assert.deepEqual(
    multiHitBody.result.structuredContent.items.map((i) => i.name),
    ['acme/rocket-cli'],
  )

  const crossFieldHit = await mcp({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'search_items', arguments: { query: 'mcp pg' } },
  })
  const crossFieldBody = (await crossFieldHit.json()) as { result: { structuredContent: { items: { name: string }[] } } }
  assert.deepEqual(
    crossFieldBody.result.structuredContent.items.map((i) => i.name),
    ['mcp-postgres'],
  )

  const trailingPrefix = await mcp({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'search_items', arguments: { query: 'mcp post' } },
  })
  const trailingPrefixBody = (await trailingPrefix.json()) as { result: { structuredContent: { items: { name: string }[] } } }
  assert.deepEqual(
    trailingPrefixBody.result.structuredContent.items.map((i) => i.name),
    ['mcp-postgres'],
  )

  const trailingSub = await mcp({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'search_items', arguments: { query: 'mcp gres' } },
  })
  const trailingSubBody = (await trailingSub.json()) as { result: { structuredContent: { items: { name: string }[] } } }
  assert.deepEqual(trailingSubBody.result.structuredContent.items, [])
})

test('get_item returns flagged items with flag_reason from flagged.json and page shards', async () => {
  const { mcp } = setup()

  // Real pipeline shape: flagged repo absent from pages/cards, present in /data/flagged.json with `f`.
  const flaggedRes = await mcp({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_item', arguments: { repo: 'bad/flagged-repo' } },
  })
  const flaggedBody = (await flaggedRes.json()) as {
    result: {
      isError?: boolean
      structuredContent: { item: { name: string; url: string; stars: number; flagged: boolean; flag_reason: string | null } }
    }
  }
  assert.equal(flaggedBody.result.isError, undefined)
  assert.equal(flaggedBody.result.structuredContent.item.name, 'Bad/Flagged-Repo')
  assert.equal(flaggedBody.result.structuredContent.item.url, 'https://gitofanton.com/repo/bad/flagged-repo/')
  assert.equal(flaggedBody.result.structuredContent.item.stars, 900)
  assert.equal(flaggedBody.result.structuredContent.item.flagged, true)
  assert.equal(flaggedBody.result.structuredContent.item.flag_reason, FLAG_REASON)

  // Page shard carrying `flag` also surfaces `flagged` + `flag_reason`.
  const flaggedPageRes = await mcp({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'get_item', arguments: { repo: 'acme/flagged-page' } },
  })
  const flaggedPageBody = (await flaggedPageRes.json()) as {
    result: { structuredContent: { item: { flagged: boolean; flag_reason: string | null } } }
  }
  assert.equal(flaggedPageBody.result.structuredContent.item.flagged, true)
  assert.equal(flaggedPageBody.result.structuredContent.item.flag_reason, FLAG_REASON)

  // Unflagged card and page entries report flagged: false, flag_reason: null.
  const cardRes = await mcp({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'get_item', arguments: { repo: 'vercel/next.js' } },
  })
  const cardBody = (await cardRes.json()) as {
    result: { structuredContent: { item: { flagged: boolean; flag_reason: string | null } } }
  }
  assert.equal(cardBody.result.structuredContent.item.flagged, false)
  assert.equal(cardBody.result.structuredContent.item.flag_reason, null)
})

// ---------- Validation, unknown tools, rate limiting, routing ----------

test('tools/call rejects unknown tools and invalid/out-of-cap inputs with -32602', async () => {
  const { mcp } = setup()

  const cases = [
    { name: 'does_not_exist', arguments: {} },
    { name: 'get_trending', arguments: { window: 'decade' } },
    { name: 'get_trending', arguments: { limit: 51 } },
    { name: 'get_trending', arguments: { limit: 0 } },
    { name: 'get_hidden_gems', arguments: { category: 'bogus' } },
    { name: 'get_item', arguments: {} },
    { name: 'get_item', arguments: { path: '../etc/passwd' } },
    { name: 'search_items', arguments: { query: 'a' } },
    { name: 'search_items', arguments: { query: 'x'.repeat(101) } },
    { name: 'search_items', arguments: { query: 'mcp', type: 'invalid' } },
  ]
  for (const params of cases) {
    const res = await mcp({ jsonrpc: '2.0', id: 9, method: 'tools/call', params })
    assert.equal(res.status, 200)
    const body = (await res.json()) as { error?: { code: number } }
    assert.equal(body.error?.code, -32602, `expected -32602 for ${JSON.stringify(params)}`)
  }
})

test('MCP enforces per-client rate limiting via binding and via in-isolate fallback', async () => {
  // 1. Workers Rate Limiting binding
  const keys: string[] = []
  const withBinding = setup({
    rateLimit: {
      limit: async ({ key }) => {
        keys.push(key)
        return { success: false }
      },
    },
  })
  const blocked = await withBinding.mcp({ jsonrpc: '2.0', id: 1, method: 'ping' })
  assert.equal(blocked.status, 429)
  assert.equal(blocked.headers.get('retry-after'), '60')
  assert.equal(keys[0], 'mcp:198.51.100.1')

  // 2. Fallback when binding is absent
  const fallback = setup()
  for (let i = 0; i < RATE_LIMIT_MAX_REQUESTS; i++) {
    const ok = await fallback.mcp({ jsonrpc: '2.0', id: i, method: 'ping' })
    assert.equal(ok.status, 200)
  }
  const over = await fallback.mcp({ jsonrpc: '2.0', id: 999, method: 'ping' })
  assert.equal(over.status, 429)
})

test('/mcp/<namespace>/<name>/ item pages still route to HTML page renderer, not MCP API', async () => {
  const { raw } = setup()
  const res = await raw('/mcp/io.github.demo/tool/', { method: 'GET' })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /text\/html/)
})

test('JSON-RPC response objects (no method) get 202 and /mcp/ returns 404', async () => {
  const { raw } = setup()
  const clientResp = await raw('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.2' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 8, result: {} }),
  })
  assert.equal(clientResp.status, 202)

  const trailing = await raw('/mcp/', { method: 'GET' })
  assert.equal(trailing.status, 404)
})

test('MCP falls back cleanly when rate limiter binding throws', async () => {
  const { mcp } = setup({
    rateLimit: {
      limit: async () => {
        throw new Error('rate limiter unavailable')
      },
    },
  })
  const res = await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { jsonrpc: '2.0', id: 1, result: {} })
})

test('search_items does not cache transient non-404 shard errors and matches word prefixes accurately', async () => {
  clearCardCache()
  clearPageCache()
  clearMcpCaches()

  let shardAttempts = 0
  const ASSETS = {
    fetch: async (req: Request) => {
      const u = new URL(req.url)
      if (u.pathname === '/data/search/index.json') return Response.json({ names: 3, split: [] })
      if (u.pathname === '/data/search/fo.json') {
        shardAttempts++
        if (shardAttempts === 1) return new Response('upstream error', { status: 500 })
        return Response.json([
          ['acme/unfoo', 'repo', 100, 'devtools', '/repo/acme/unfoo/', null],
          ['acme/barFooTool', 'repo', 200, 'devtools', '/repo/acme/barfootool/', null],
          ['acme/foo-cli', 'repo', 300, 'devtools', '/repo/acme/foo-cli/', null],
        ])
      }
      return new Response('not found', { status: 404 })
    },
  }
  const env = { ASSETS, IMAGES: {} } as never
  const ctx = { waitUntil() {}, passThroughOnException() {} } as never
  const call = () =>
    worker.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.9' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_items', arguments: { query: 'foo' } } }),
      }) as never,
      env,
      ctx,
    ) as unknown as Promise<Response>

  const first = await call()
  const firstBody = (await first.json()) as { error?: { code: number } }
  assert.equal(firstBody.error?.code, -32603)

  const second = await call()
  const secondBody = (await second.json()) as { result: { structuredContent: { items: { name: string }[] } } }
  assert.equal(shardAttempts, 2)
  assert.deepEqual(
    secondBody.result.structuredContent.items.map((i) => i.name),
    ['acme/barFooTool', 'acme/foo-cli'],
  )
})

test('successful tool calls are counted per tool; unknown tools are not', async () => {
  const { mcp, events } = setup()
  await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_trending', arguments: {} } })
  await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nope', arguments: {} } })
  assert.deepEqual(events.filter((b) => b[0] === 'mcp'), [['mcp', 'mcp', 'get_trending']])
})
