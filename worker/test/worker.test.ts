// Phase 1 public endpoints: /og/, /badge/, /api/click. Run: node --test "worker/test/*.test.ts"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.ts'
import { TRACKED, badgeSvg, escapeXml, themeOf } from '../src/badge.ts'
import { clearCardCache, shardOf } from '../src/cards.ts'
import { dataPoint } from '../src/events.ts'
import { cardLines, cardText, isGenericCrawler, mondayWeek, weekKey } from '../src/og.ts'
import { chartPng } from '../src/png.ts'
import { inflateSync } from 'node:zlib'
import { githubRepo, normalizePagePath, parseCardPath } from '../src/paths.ts'
import { shardOf as pipelineShardOf } from '../../pipeline/src/cards.ts'

const ORIGIN = 'https://gitofanton.com'
const PNG = new Uint8Array(200).fill(7)
const OG_PNG = new Uint8Array(150).fill(9) // stands in for /og.png

type Card = Record<string, unknown>

function setup(cards: Record<string, Card>, images: 'ok' | 'over-limit' | 'throws' = 'ok', ogPng = true) {
  clearCardCache()
  const store = new Map<string, Response>()
  ;(globalThis as unknown as { caches: unknown }).caches = {
    default: {
      match: async (k: string) => store.get(k)?.clone(),
      put: async (k: string, r: Response) => void store.set(k, r),
    },
  }
  const shards = new Map<number, Record<string, Card>>()
  for (const [p, c] of Object.entries(cards)) {
    const n = shardOf(p)
    shards.set(n, { ...(shards.get(n) ?? {}), [p]: c })
  }
  const assetCalls: string[] = []
  const ASSETS = {
    fetch: async (req: Request) => {
      const u = new URL(req.url)
      assetCalls.push(u.pathname)
      const m = u.pathname.match(/^\/data\/cards\/(\d\d)\.json$/)
      if (m) return Response.json(shards.get(Number(m[1])) ?? {})
      if (u.pathname === '/og.png') return ogPng ? new Response(OG_PNG, { headers: { 'content-type': 'image/png' } }) : new Response('gone', { status: 500 })
      if (u.pathname === '/og-base.png') return new Response(PNG)
      return new Response('not found', { status: 404 })
    },
  }
  const renders: string[][] = []
  const transformer = (texts: string[]) => ({
    draw(child: { texts?: string[] } | ReadableStream) {
      return transformer([...texts, ...((child as { texts?: string[] }).texts ?? [])])
    },
    async output() {
      if (images === 'over-limit') throw Object.assign(new Error('IMAGES_TRANSFORM_ERROR 9422: limit exceeded'), { code: 9422 })
      if (images === 'throws') throw new Error('boom')
      renders.push(texts)
      return { response: () => new Response(PNG, { headers: { 'content-type': 'image/png' } }) }
    },
    texts,
  })
  const IMAGES = { input: () => transformer([]), text: (s: string) => transformer([s]) }
  const points: unknown[] = []
  const EVENTS = { writeDataPoint: (p: unknown) => void points.push(p) }
  const waits: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} }
  const env = { ASSETS, IMAGES, EVENTS } as never
  const call = async (path: string, init?: RequestInit) => {
    const res = await worker.fetch(new Request(`${ORIGIN}${path}`, init) as never, env, ctx as never)
    await Promise.all(waits)
    return res as unknown as Response
  }
  return { call, renders, points, assetCalls, store }
}

const bytes = async (r: Response) => new Uint8Array(await r.arrayBuffer())

// ---------- paths ----------

test('parseCardPath accepts the page paths the pipeline writes', () => {
  assert.equal(parseCardPath('/og/repo/vercel/next.js.png', '/og/', '.png', ['repo']), 'repo/vercel/next.js')
  assert.equal(parseCardPath('/badge/skill/anthropics/skills/pdf-2.svg', '/badge/', '.svg', ['skill']), 'skill/anthropics/skills/pdf-2')
  assert.equal(parseCardPath('/badge/agent/aider.svg', '/badge/', '.svg', ['agent']), 'agent/aider')
  assert.equal(parseCardPath('/og/mcp/io.github.user/server.png', '/og/', '.png', ['mcp']), 'mcp/io.github.user/server')
})

test('parseCardPath rejects traversal, encoding, unknown kinds and bad shapes', () => {
  const bad = [
    '/og/repo/../secret.png',
    '/og/repo/..%2fx.png',
    '/og/repo/a/.hidden.png',
    '/og/repo/A/B.png',
    '/og/repo/a//b.png',
    '/og/repo.png',
    '/og/unknown/a/b.png',
    '/og/repo/a/b.svg',
    '/og/repo/a/b/c/d/e.png',
    '/og/repo/a%20b.png',
    `/og/repo/${'a'.repeat(250)}.png`,
    '/og/repo/a<script>.png',
  ]
  for (const p of bad) assert.equal(parseCardPath(p, '/og/', '.png', ['repo']), null, p)
})

test('normalizePagePath and githubRepo keep only safe, public values', () => {
  assert.equal(normalizePagePath('/repo/a/b/'), 'repo/a/b')
  assert.equal(normalizePagePath('/'), '')
  assert.equal(normalizePagePath('/repo/../etc/'), null)
  assert.equal(normalizePagePath({}), null)
  assert.equal(githubRepo('https://github.com/Vercel/Next.js/issues?q=1'), 'vercel/next.js')
  assert.equal(githubRepo('https://github.com/vercel'), 'vercel')
  assert.equal(githubRepo('http://github.com/a/b'), null)
  assert.equal(githubRepo('https://evil.com/a/b'), null)
  assert.equal(githubRepo('https://github.com.evil.com/a/b'), null)
  assert.equal(githubRepo('javascript:alert(1)'), null)
})

test('worker and pipeline agree on the card shard of a path', () => {
  for (const p of ['repo/a/b', 'mcp/io.github.x/y', 'category/ai', 'trending/week', 'skill/o/r/n-2']) assert.equal(shardOf(p), pipelineShardOf(p))
})

// ---------- badge ----------

test('badge SVG escapes every piece of text', () => {
  const svg = badgeSvg('#1 trending in <script>alert("x")</script> & \'co\'', 'light')
  assert.ok(!svg.includes('<script>'))
  assert.ok(!svg.includes('"x"'))
  assert.ok(svg.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;co&#39;'))
  assert.equal(escapeXml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;')
  assert.ok(!/[\u0000-\u0008]/.test(badgeSvg('a\u0000b\u0007c', 'dark')))
})

test('badge themes: dark only on ?theme=dark', () => {
  assert.equal(themeOf('dark'), 'dark')
  assert.equal(themeOf('DARK'), 'light')
  assert.equal(themeOf(null), 'light')
  assert.notEqual(badgeSvg('#1 x', 'light'), badgeSvg('#1 x', 'dark'))
})

test('badge route: known item shows its best rank; unknown and invalid items say tracked', async () => {
  const w = setup({ 'repo/a/b': { k: 'Repository', n: 'a/b', b: '#3 trending this week' }, 'repo/c/d': { k: 'Repository', n: 'c/d' } })
  const ok = await w.call('/badge/repo/a/b.svg')
  assert.equal(ok.status, 200)
  assert.match(ok.headers.get('content-type')!, /^image\/svg\+xml/)
  assert.ok((await ok.text()).includes('#3 trending this week'))
  for (const p of ['/badge/repo/x/y.svg', '/badge/repo/c/d.svg', '/badge/repo/../x.svg', '/badge/nope.svg']) {
    const r = await w.call(p)
    assert.equal(r.status, 200, p)
    assert.ok((await r.text()).includes(TRACKED), p)
  }
})

test('badge route: query strings beyond theme do not create cache entries; preview loads are not counted', async () => {
  const w = setup({ 'repo/a/b': { k: 'Repository', n: 'a/b', b: '#1 rising' } })
  await w.call('/badge/repo/a/b.svg?x=1')
  await w.call('/badge/repo/a/b.svg?x=2')
  await w.call('/badge/repo/a/b.svg?theme=dark&preview=1')
  assert.equal(w.store.size, 2) // light + dark
  assert.equal(w.points.length, 2)
})

// ---------- preview images ----------

test('og route renders a known item through Images and caches it for the week', async () => {
  const w = setup({ 'repo/a/b': { k: 'Repository', n: 'a/b', c: 'AI & agents', s: 1234, g: 56, h: [1, 2, 3], r: '#2 rising', b: '#1 rising', w: '2026-12-14' } })
  const r = await w.call('/og/repo/a/b.png?cachebust=1')
  assert.equal(r.status, 200)
  assert.equal(r.headers.get('content-type'), 'image/png')
  assert.deepEqual(await bytes(r), PNG)
  const texts = w.renders[0].join('|')
  for (const t of ['a/b', '1,234 stars', '+56 stars this week', 'Best: #2 rising', 'gitofanton.com']) assert.ok(texts.includes(t), t)
  assert.ok(!texts.includes('★'))
  await w.call('/og/repo/a/b.png?cachebust=2')
  assert.equal(w.renders.length, 1) // second request: edge cache, same key despite the query string
})

test('og route serves /og.png for unknown items, invalid paths, over-limit and render errors', async () => {
  for (const mode of ['over-limit', 'throws'] as const) {
    const w = setup({ 'repo/a/b': { k: 'Repository', n: 'a/b', s: 1 } }, mode)
    const r = await w.call('/og/repo/a/b.png')
    assert.equal(r.status, 200, mode)
    assert.deepEqual(await bytes(r), OG_PNG, mode)
    assert.match(r.headers.get('cache-control')!, /max-age=3600/)
  }
  const w = setup({})
  for (const p of ['/og/repo/x/y.png', '/og/repo/../x.png', '/og/whatever.png', '/og/category/nope.png']) {
    const r = await w.call(p)
    assert.equal(r.status, 200, p)
    assert.deepEqual(await bytes(r), OG_PNG, p)
  }
  assert.equal(w.renders.length, 0)
})

test('og route falls back when the card data cannot be read', async () => {
  const w = setup({ 'repo/a/b': { k: 'Repository', n: 'a/b' } })
  const r = await w.call('/og/repo/zz/never.png')
  assert.deepEqual(await bytes(r), OG_PNG)
})

test('card text drops glyphs the font lacks and cuts long names', () => {
  assert.equal(cardText('★ stars 漢字 ok', 40), 'stars ok')
  assert.equal(cardText('x'.repeat(50), 10).length, 10)
  assert.ok(weekKey(ORIGIN, 'repo/a/b', '2026-12-14') !== weekKey(ORIGIN, 'repo/a/b', '2026-12-21'))
})

test('preview weeks start on Monday 00:00 UTC, like the pipeline snapshot', () => {
  const t = (s: string) => Date.parse(s)
  assert.equal(mondayWeek(t('2026-12-14T00:00:00Z')), mondayWeek(t('2026-12-20T23:59:59Z')))
  assert.notEqual(mondayWeek(t('2026-12-13T23:59:59Z')), mondayWeek(t('2026-12-14T00:00:00Z')))
})

test('the image draws the frozen rank (r), never the fresh badge text (b)', () => {
  const card = { k: 'Repository', n: 'a/b', s: 5, r: '#4 rising' }
  assert.deepEqual(cardLines({ ...card, b: '#1 rising' }), cardLines({ ...card, b: '#9 gems' }))
  assert.ok(cardLines(card).some((l) => l.text === 'Best: #4 rising'))
})

test('chart PNG: valid stored-deflate stream, 480x200, from 0-100 points', () => {
  const png = chartPng(480, 200, [0, 50, 100, 20], [1, 2, 3])!
  const buf = Buffer.from(png)
  assert.equal(buf.readUInt32BE(16), 480)
  assert.equal(buf.readUInt32BE(20), 200)
  let o = 8
  let idat: Buffer | null = null
  while (o < buf.length) {
    const len = buf.readUInt32BE(o)
    if (buf.toString('latin1', o + 4, o + 8) === 'IDAT') idat = buf.subarray(o + 8, o + 8 + len)
    o += 12 + len
  }
  const raw = inflateSync(idat!) // throws on a bad stream or adler32
  assert.equal(raw.length, 200 * 481)
  assert.ok(raw.some((b) => b === 1))
  assert.equal(chartPng(480, 200, [5], [1, 2, 3]), null)
})

test('og route: /og.png unreadable -> redirect to it, never a 5xx', async () => {
  const w = setup({}, 'ok', false)
  const r = await w.call('/og/repo/x/y.png')
  assert.equal(r.status, 302)
  assert.equal(r.headers.get('location'), `${ORIGIN}/og.png`)
})

test('isGenericCrawler matches generic search/SEO/AI crawlers and never blocks social previews or Applebot', () => {
  const blocked = [
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Googlebot-Image/1.0',
    'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
    'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider)',
    'Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)',
    'Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)',
    'Mozilla/5.0 (compatible; MJ12bot/v1.4.8; http://mj12bot.com/)',
    'Mozilla/5.0 (compatible; DotBot/1.2; +https://opensiteexplorer.org/dotbot)',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot',
    'OAI-SearchBot/1.0; +https://openai.com/searchbot',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_10_1) AppleWebKit/600.2.5 (KHTML, like Gecko) Version/8.0.2 Safari/600.2.5 (Amazonbot/0.1)',
    'Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)',
    'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)',
    'Sogou web spider/4.0(+http://www.sogou.com/docs/help/webmasters.htm#07)',
    'Mozilla/5.0 (Linux; Android 7.0;) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; PetalBot)',
    'Mozilla/5.0 (compatible; DataForSeoBot/1.0; +https://dataforseo.com/dataforseo-bot)',
    'Mozilla/5.0 (compatible; Barkrowler/0.9; +https://babbar.tech/crawler)',
    'Mozilla/5.0 (compatible; BLEXBot/1.0; +http://webmeup-crawler.com/)',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) (Applebot-Extended/0.1)',
    'CCBot/2.0 (https://commoncrawl.org/faq/)',
  ]
  for (const ua of blocked) assert.equal(isGenericCrawler(ua), true, ua)

  const allowed = [
    null,
    undefined,
    '',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Twitterbot/1.0',
    'LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)',
    'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
    'Slack-ImgProxy (+https://api.slack.com/robots)',
    'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
    'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
    'Facebot',
    'WhatsApp/2.23.20.0',
    'TelegramBot (like TwitterBot)',
    'Mozilla/5.0 (compatible; Bluesky Cardyb/1.1; +mailto:support@bsky.app)',
    'http.rb/5.1.1 (Mastodon/4.2.0; +https://mastodon.social/)',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)',
    'Pinterest/0.2 (+https://www.pinterest.com/bot.html)',
    'Mozilla/5.0 (compatible; Embedly/0.2; +http://support.embed.ly/)',
    'Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5',
  ]
  for (const ua of allowed) assert.equal(isGenericCrawler(ua), false, String(ua))
})

test('og route serves static /og.png to generic crawlers (0 Images transforms, 0 cache pollution, 0 og inflation) while rendering for social previewers', async () => {
  const w = setup({ 'repo/a/b': { k: 'Repository', n: 'a/b', s: 1234, w: '2026-12-14' } })
  // Generic crawler hits first: gets HTTP 200 static /og.png, triggers 0 renders, 0 events, and does not poison edge cache.
  const botRes = await w.call('/og/repo/a/b.png', { headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' } })
  assert.equal(botRes.status, 200)
  assert.equal(botRes.headers.get('content-type'), 'image/png')
  assert.deepEqual(await bytes(botRes), OG_PNG)
  assert.equal(w.renders.length, 0)
  assert.equal(w.points.length, 0)
  assert.equal(w.store.size, 0)

  // Social link preview fetcher hits next: gets the full rendered card through Images and records 1 og event.
  const socialRes = await w.call('/og/repo/a/b.png', { headers: { 'user-agent': 'Twitterbot/1.0' } })
  assert.equal(socialRes.status, 200)
  assert.deepEqual(await bytes(socialRes), PNG)
  assert.equal(w.renders.length, 1)
  assert.equal(w.points.length, 1)

  // iMessage / Applebot (not Applebot-Extended) is allowed through (hits edge cache from above, still gets rendered card).
  const appleRes = await w.call('/og/repo/a/b.png', { headers: { 'user-agent': 'Mozilla/5.0 (Applebot/0.1; +http://www.apple.com/go/applebot)' } })
  assert.equal(appleRes.status, 200)
  assert.deepEqual(await bytes(appleRes), PNG)
  assert.equal(w.points.length, 2)
})

// ---------- counts: no personal data ----------

test('data points hold only the event, the page path and a public detail', () => {
  const p = dataPoint('click', 'repo/a/b', 'a/b')
  assert.deepEqual(p, { indexes: ['repo/a/b'], blobs: ['click', 'repo/a/b', 'a/b'], doubles: [1] })
})

const GH = { 'gh/a/b': { k: 'GitHub', n: 'A/B' } }

test('click beacon: valid payload is counted without IP, user agent or referrer', async () => {
  const w = setup({ 'repo/a/b': { k: 'Repository', n: 'a/b' }, ...GH })
  const headers = { 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '203.0.113.9', 'user-agent': 'Secret/1.0', referer: 'https://gitofanton.com/repo/a/b/', origin: ORIGIN, 'content-type': 'text/plain' }
  const r = await w.call('/api/click', { method: 'POST', headers, body: JSON.stringify({ p: '/repo/a/b/', u: 'https://github.com/A/B' }) })
  assert.equal(r.status, 204)
  assert.equal(w.points.length, 1)
  const s = JSON.stringify(w.points)
  for (const secret of ['203.0.113.9', 'Secret', 'referer', 'https://']) assert.ok(!s.includes(secret), secret)
  assert.deepEqual(w.points[0], { indexes: ['repo/a/b'], blobs: ['click', 'repo/a/b', 'a/b'], doubles: [1] })
})

test('click beacon: list pages count under a fixed route name, only for known repos', async () => {
  const w = setup({ 'repo/a/b': { k: 'Repository', n: 'a/b' }, 'category/ai': { k: 'Category', n: 'AI' }, ...GH })
  const post = (p: string, u = 'https://github.com/a/b') => w.call('/api/click', { method: 'POST', headers: { origin: ORIGIN }, body: JSON.stringify({ p, u }) })
  for (const p of ['/', '/rising/ai/', '/gems/', '/trending/', '/toolbox/x/', '/kits/', '/search/', '/category/ai/', '/repo/made/up/']) assert.equal((await post(p)).status, 204)
  assert.deepEqual(w.points.map((x) => (x as { blobs: string[] }).blobs[1]), ['home', 'rising', 'gems', 'trending', 'toolbox', 'kits', 'search', 'category', 'item'])
  w.points.length = 0
  // Unknown repo (R2 spam path), owner-only link, or a route not in the allow-list: 204, nothing stored.
  assert.equal((await post('/repo/a/b/', 'https://github.com/x1/y1')).status, 204)
  assert.equal((await post('/', 'https://github.com/a')).status, 204)
  assert.equal((await post('/made-up/page/')).status, 204)
  assert.equal(w.points.length, 0)
})

test('click beacon rejects bad input and other origins, and counts nothing', async () => {
  const w = setup({ 'repo/a/b': { k: 'Repository', n: 'a/b' }, ...GH })
  const post = (body: string, headers: Record<string, string> = { origin: ORIGIN }) => w.call('/api/click', { method: 'POST', headers, body })
  assert.equal((await post('not json')).status, 400)
  assert.equal((await post(JSON.stringify({ p: '/repo/a/b/', u: 'https://evil.com/x' }))).status, 400)
  assert.equal((await post(JSON.stringify({ p: '/../x', u: 'https://github.com/a/b' }))).status, 400)
  assert.equal((await post('x'.repeat(2000))).status, 413)
  assert.equal((await post(JSON.stringify({ p: '/', u: 'https://github.com/a/b' }), { origin: 'https://evil.com' })).status, 403)
  const valid = JSON.stringify({ p: '/repo/a/b/', u: 'https://github.com/a/b' })
  assert.equal((await post(valid, {})).status, 403) // no Origin and no Sec-Fetch-Site: not a browser beacon
  assert.equal((await post(valid, { 'sec-fetch-site': 'cross-site', origin: ORIGIN })).status, 403)
  assert.equal((await post(valid, { 'sec-fetch-site': 'same-origin' })).status, 204) // Sec-Fetch-Site alone is enough
  w.points.length = 0
  // Unknown repo: accepted (204) but adds no row.
  assert.equal((await post(JSON.stringify({ p: '/repo/a/b/', u: 'https://github.com/made/up' }))).status, 204)
  // Chunked body with no content-length: reading stops past 1 KB.
  const big = new ReadableStream({ start(c) { for (let i = 0; i < 64; i++) c.enqueue(new TextEncoder().encode('x'.repeat(100))); c.close() } })
  assert.equal((await w.call('/api/click', { method: 'POST', headers: { origin: ORIGIN }, body: big, duplex: 'half' } as RequestInit)).status, 413)
  assert.equal((await w.call('/api/click')).status, 405)
  assert.equal((await w.call('/api/other')).status, 404)
  assert.equal(w.points.length, 0)
})

test('og and badge loads are counted with the page path only, and only for known items', async () => {
  const w = setup({ 'repo/a/b': { k: 'Repository', n: 'a/b' } })
  await w.call('/og/repo/a/b.png', { headers: { 'cf-connecting-ip': '198.51.100.1' } })
  await w.call('/badge/repo/a/b.svg?theme=dark')
  for (const p of ['/og/repo/x1/y1.png', '/badge/repo/x1/y1.svg', '/badge/repo/x1/y1.svg']) await w.call(p)
  await w.call('/badge/repo/a/b.svg?theme=dark') // edge-cache hit still counts a known item
  assert.equal(w.points.length, 3)
  w.points.length = 2
  assert.deepEqual(w.points, [
    { indexes: ['repo/a/b'], blobs: ['og', 'repo/a/b', ''], doubles: [1] },
    { indexes: ['repo/a/b'], blobs: ['badge', 'repo/a/b', 'dark'], doubles: [1] },
  ])
})
