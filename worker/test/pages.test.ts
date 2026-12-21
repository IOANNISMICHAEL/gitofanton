// Phase 2 Worker tests: long-tail item rendering, titles, alternatives heading, JSON-LD,
// HTML escaping & URL sanitization, 301 redirects, edge caching, and real 404s.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.ts'
import {
  PAGE_SHARDS,
  SITEMAP_INCLUDE_RULE,
  clearPageCache,
  escapeHtml,
  isSitemapEligible,
  itemTitle,
  pageShardOf,
  renderItemHtml,
  safeHttpUrl,
  type PageData,
  type PageShard,
  type PageShardEntry,
} from '../src/pages.ts'
import { parseItemPath } from '../src/paths.ts'
import { PAGE_SHARDS as PIPELINE_PAGE_SHARDS, pageShardOf as pipelinePageShardOf } from '../../pipeline/src/pages-pack.ts'
import { SITEMAP_INCLUDE_RULE as PIPELINE_SITEMAP_RULE } from '../../pipeline/src/sitemaps.ts'

const ORIGIN = 'https://gitofanton.com'
const GENERATED_AT = '2026-12-20T12:00:00.000Z'

const samplePage = (over: Partial<PageData> = {}): PageData => ({
  p: 'repo/acme/rocket',
  k: 'repo',
  n: 'acme/rocket',
  d: 'Fast rocket toolkit for developers',
  c: 'devtools',
  repo: 'acme/rocket',
  u: 'https://github.com/acme/rocket',
  s: 420,
  g: { today: 5, week: 25, month: 80, all: 200 },
  f: 33,
  l: 'TypeScript',
  lic: 'MIT',
  home: 'https://rocket.dev',
  t: ['cli', 'devtools'],
  a: 'https://avatars.githubusercontent.com/u/1?v=4',
  cr: '2025-05-01',
  pu: '2026-12-19',
  seen: null,
  arch: 0,
  flag: null,
  dl: null,
  pk: null,
  reg: null,
  rm: 0,
  path: null,
  hist: [['2026-12-18', 10], ['2026-12-19', 15]],
  gaps: [],
  same: [],
  similar: [{ p: 'repo/acme/jet', n: 'acme/jet', k: 'repo', s: 300, g: 12 }],
  ...over,
})

function setupPages(entries: Record<string, PageShardEntry>, has404 = true, failShards = false) {
  clearPageCache()
  const store = new Map<string, Response>()
  ;(globalThis as unknown as { caches: unknown }).caches = {
    default: {
      match: async (k: string) => store.get(k)?.clone(),
      put: async (k: string, r: Response) => void store.set(k, r),
    },
  }
  const shards = new Map<number, Record<string, PageShardEntry>>()
  for (const [p, entry] of Object.entries(entries)) {
    const n = pageShardOf(p)
    shards.set(n, { ...(shards.get(n) ?? {}), [p]: entry })
  }
  const assetCalls: string[] = []
  const events: AnalyticsEngineDataPoint[] = []
  const EVENTS = { writeDataPoint: (dp: AnalyticsEngineDataPoint) => void events.push(dp) }
  const ASSETS = {
    fetch: async (req: Request) => {
      const u = new URL(req.url)
      assetCalls.push(u.pathname)
      const m = u.pathname.match(/^\/data\/pages\/(\d{4})\.json$/)
      if (m) {
        if (failShards) return new Response('upstream error', { status: 503 })
        return Response.json({ g: GENERATED_AT, e: shards.get(Number(m[1])) ?? {} } satisfies PageShard)
      }
      if (u.pathname === '/404.html' && has404) return new Response('<html><body>Custom 404</body></html>', { status: 200 })
      return new Response('not found', { status: 404 })
    },
  }
  const waits: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} }
  const env = { ASSETS, EVENTS } as never
  const call = async (path: string, init?: RequestInit) => {
    const res = await worker.fetch(new Request(`${ORIGIN}${path}`, init), env, ctx as never)
    await Promise.all(waits.splice(0))
    return res
  }
  return { call, assetCalls, events, cacheSize: () => store.size }
}

test('worker and pipeline agree on pageShardOf and PAGE_SHARDS', () => {
  assert.equal(PAGE_SHARDS, PIPELINE_PAGE_SHARDS)
  for (const p of ['repo/a/b', 'mcp/io.foo/bar', 'skill/o/r/s', 'agent/one', 'plugin/o/r/p']) {
    assert.equal(pageShardOf(p), pipelinePageShardOf(p))
  }
})

test('parseItemPath accepts valid item paths and rejects invalid or traversal paths', () => {
  assert.deepEqual(parseItemPath('/repo/a/b/'), { path: 'repo/a/b', hasTrailingSlash: true })
  assert.deepEqual(parseItemPath('/mcp/io.acme/server'), { path: 'mcp/io.acme/server', hasTrailingSlash: false })
  assert.equal(parseItemPath('/unknown/a/b/'), null)
  assert.equal(parseItemPath('/repo/../secret/'), null)
  assert.equal(parseItemPath('/repo/a/%2e%2e/'), null)
  assert.equal(parseItemPath('/'), null)
})

test('long-tail page renders full HTML, metadata, JSON-LD, alternatives heading, and edge caches', async () => {
  const p = samplePage()
  const w = setupPages({ [p.p]: p })

  const r1 = await w.call('/repo/acme/rocket/')
  assert.equal(r1.status, 200)
  assert.match(r1.headers.get('content-type') ?? '', /text\/html/)
  assert.match(r1.headers.get('cache-control') ?? '', /s-maxage=14400/)
  const html = await r1.text()
  assert.match(html, /<title>acme\/rocket — star history &amp; growth · Git of Anton<\/title>/)
  assert.match(html, /<link rel="canonical" href="https:\/\/gitofanton\.com\/repo\/acme\/rocket\/">/)
  assert.match(html, /<meta property="og:image" content="https:\/\/gitofanton\.com\/og\/repo\/acme\/rocket\.png">/)
  assert.match(html, /<h2>acme\/rocket alternatives<\/h2>/)
  assert.match(html, /"@type":"SoftwareSourceCode"/)
  assert.match(html, /"@type":"BreadcrumbList"/)
  assert.equal(w.cacheSize(), 1)

  // Second request with arbitrary query string hits the same edge cache entry without re-fetching assets.
  const callsBefore = w.assetCalls.length
  const r2 = await w.call('/repo/acme/rocket/?utm_source=test')
  assert.equal(r2.status, 200)
  assert.equal(w.assetCalls.length, callsBefore)
})

test('items without a repo use a distinct title without "star history"', () => {
  const mcp = samplePage({ p: 'mcp/acme/hosted', k: 'mcp', n: 'Hosted MCP', repo: null, dl: 1200, rm: 1 })
  assert.equal(itemTitle(mcp), 'Hosted MCP — MCP server, 1.2k/wk downloads')
  assert.ok(!itemTitle(mcp).includes('star history'))
  const html = renderItemHtml(mcp, GENERATED_AT)
  assert.match(html, /<title>Hosted MCP — MCP server, 1\.2k\/wk downloads · Git of Anton<\/title>/)
  assert.match(html, /<h2>Hosted MCP alternatives<\/h2>/)
})

test('redirects: moved URLs and missing trailing slashes return 301', async () => {
  const p = samplePage()
  const w = setupPages({
    [p.p]: p,
    'repo/old/rocket': { to: 'repo/acme/rocket' },
  })

  const r1 = await w.call('/repo/old/rocket/')
  assert.equal(r1.status, 301)
  assert.equal(r1.headers.get('location'), `${ORIGIN}/repo/acme/rocket/`)

  const r2 = await w.call('/repo/acme/rocket')
  assert.equal(r2.status, 301)
  assert.equal(r2.headers.get('location'), `${ORIGIN}/repo/acme/rocket/`)
})

test('404s: unknown items, invalid paths, and missing pages return real HTTP 404', async () => {
  const w = setupPages({})
  for (const path of ['/repo/nobody/missing/', '/mcp/bad/..', '/not-a-real-route/', '/repo/a/b/c/d/e/f/']) {
    const res = await w.call(path)
    assert.equal(res.status, 404, `expected 404 for ${path}`)
    assert.match(await res.text(), /Custom 404/)
  }

  // Fallback HTML 404 when /404.html is absent.
  const wNo404 = setupPages({}, false)
  const res = await wNo404.call('/repo/nobody/missing/')
  assert.equal(res.status, 404)
  assert.match(await res.text(), /Page not found/)
})

test('HTML and JSON-LD escaping + URL sanitization block XSS payloads', () => {
  assert.equal(escapeHtml('<script>"\'&</script>'), '&lt;script&gt;&quot;&#39;&amp;&lt;/script&gt;')
  assert.equal(safeHttpUrl('javascript:alert(1)'), null)
  assert.equal(safeHttpUrl('data:text/html,<h1>x</h1>'), null)
  assert.equal(safeHttpUrl('https://example.com/a'), 'https://example.com/a')

  const xss = samplePage({
    n: '</script><script>alert(1)</script>',
    d: '"><img src=x onerror=alert(1)>',
    u: 'javascript:alert(1)',
    home: 'javascript:alert(2)',
    a: 'data:image/svg+xml,<svg onload=alert(1)>',
    t: ['bad"<tag>'],
    similar: [{ p: 'repo/x/y', n: '<b>evil</b>', k: 'repo', s: 1, g: 0 }],
  })
  const html = renderItemHtml(xss, GENERATED_AT)
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/)
  assert.doesNotMatch(html, /<img src=x onerror=alert\(1\)>/)
  assert.doesNotMatch(html, /javascript:alert/)
  assert.doesNotMatch(html, /data:image\/svg/)
  assert.doesNotMatch(html, /<b>evil<\/b>/)
  assert.match(html, /\\u003c\/script\\u003e/)
})

test('I2: shard fetch error returns 503 with no-store and is never cached as 404', async () => {
  const w = setupPages({}, true, true)
  const res = await w.call('/repo/acme/rocket/')
  assert.equal(res.status, 503)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(res.headers.get('retry-after'), '60')
  assert.equal(w.cacheSize(), 0)
})

test('I3: 301 and 404 responses are edge-cached and counted in Analytics Engine', async () => {
  const p = samplePage()
  const w = setupPages({ [p.p]: p, 'repo/old/rocket': { to: 'repo/acme/rocket' } })

  // 301 cached on second call
  const r1 = await w.call('/repo/old/rocket/')
  assert.equal(r1.status, 301)
  const callsAfterRedir = w.assetCalls.length
  const r2 = await w.call('/repo/old/rocket/?ref=1')
  assert.equal(r2.status, 301)
  assert.equal(w.assetCalls.length, callsAfterRedir)

  // 404 cached on second call with s-maxage=300 (N4), and cache hit does NOT write Analytics Engine point (N3)
  const nf1 = await w.call('/wp-login.php')
  assert.equal(nf1.status, 404)
  assert.match(nf1.headers.get('cache-control') ?? '', /s-maxage=300/)
  const callsAfter404 = w.assetCalls.length
  const nf2 = await w.call('/wp-login.php?x=1')
  assert.equal(nf2.status, 404)
  assert.equal(w.assetCalls.length, callsAfter404)

  // Page counter
  await w.call('/repo/acme/rocket/')
  const kinds = w.events.map((e) => e.blobs?.[0])
  assert.ok(kinds.includes('redirect'))
  assert.ok(kinds.includes('notfound'))
  assert.ok(kinds.includes('page'))
  // N3: only the 404 miss was recorded, not the cached 404 hit.
  const notFoundEvents = w.events.filter((e) => e.blobs?.[0] === 'notfound')
  assert.equal(notFoundEvents.length, 1)
  assert.equal(notFoundEvents[0].blobs?.[2], 'miss')
})

test('I4: non-sitemap-eligible items emit noindex,follow using the shared config/indexing.json rule', () => {
  assert.equal(SITEMAP_INCLUDE_RULE, PIPELINE_SITEMAP_RULE)
  const eligible = samplePage()
  assert.equal(isSitemapEligible(eligible), true)
  assert.doesNotMatch(renderItemHtml(eligible, GENERATED_AT), /name="robots"/)

  const noRepo = samplePage({ repo: null })
  assert.equal(isSitemapEligible(noRepo), false)
  assert.match(renderItemHtml(noRepo, GENERATED_AT), /<meta name="robots" content="noindex,follow">/)

  const noDesc = samplePage({ d: '   ' })
  assert.equal(isSitemapEligible(noDesc), false)
  assert.match(renderItemHtml(noDesc, GENERATED_AT), /<meta name="robots" content="noindex,follow">/)
})

test('missing build files are never cached, so a deploy in progress cannot leave the site unstyled', async () => {
  const w = setupPages({})
  const res = await w.call('/_next/static/css/abc123.css')
  assert.equal(res.status, 404)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(w.cacheSize(), 0)
})
