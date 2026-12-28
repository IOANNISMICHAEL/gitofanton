// Unit tests for weekly newsletter builder & Resend sender (Phase 6 step 7):
// eligibility (no flagged, no <30-day repos), HTML escaping, description sanitization,
// strict link whitelist (gitofanton.com + github.com + broadcast unsubscribe placeholder),
// and dry-run vs broadcast Resend API calls.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { AppEntry, AppsData } from '../src/apps.ts'
import {
  NEWSLETTER_FROM,
  NEWSLETTER_REPLY_TO,
  NEWSLETTER_TAGLINE,
  RESEND_UNSUBSCRIBE_PLACEHOLDER,
  assertAllowedLinks,
  buildNewsletter,
  extractLinks,
  isAllowedLink,
  listResendContacts,
  sendBroadcast,
  sendDryRunEmail,
  syncSubscribers,
  type SyncD1BulkFn,
  type SyncD1Fn,
} from '../src/newsletter.ts'
import type { FetchLike } from '../src/posts.ts'
import type { Item, View } from '../src/write-json.ts'

const DATE = '2026-12-26'

function makeRepo(overrides: Partial<Item> & { id: number; n: string }): Item {
  return {
    ty: 'repo',
    d: 'Fast open-source CLI tool',
    l: 'TypeScript',
    c: 'devtools',
    t: ['cli'],
    s: 1200,
    g: 250,
    fg: 15,
    a: 'https://avatars.githubusercontent.com/u/1?v=4',
    cr: '2025-01-10',
    p: '2026-12-25',
    ...overrides,
  }
}

function makeApp(overrides: Partial<AppEntry> & { n: string }): AppEntry {
  return {
    d: 'Desktop app for developers',
    s: 3400,
    g: 190,
    platforms: ['macos', 'linux'],
    tag: 'v2.1.0',
    released: '2026-12-24',
    url: `https://github.com/${overrides.n}/releases/tag/v2.1.0`,
    icon: null,
    a: null,
    ...overrides,
  }
}

function mockDataFetcher(fixtures: Record<string, unknown>): FetchLike {
  return async (input) => {
    const url = typeof input === 'string' ? input : input.toString()
    for (const [suffix, data] of Object.entries(fixtures)) {
      if (url.endsWith(suffix)) {
        return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } })
      }
    }
    return new Response('not found', { status: 404 })
  }
}

function baseFixtures() {
  const trending: View = {
    list: 'trending',
    window: 'week',
    category: 'all',
    lang: null,
    total: 8,
    items: [
      // Flagged -> MUST be excluded
      makeRepo({ id: 1, n: 'bad/flagged-repo', f: 'star-spike', s: 9000, g: 5000 }),
      // Under 30 days old -> MUST be excluded
      makeRepo({ id: 2, n: 'bad/too-new', cr: '2026-12-10', s: 8000, g: 4000 }),
      // Valid top 5
      makeRepo({
        id: 3,
        n: 'acme/alpha',
        s: 15200,
        g: 2400,
        d: 'Check https://evil.example/phish & visit evil.io @spam #promo <script>alert(1)</script> Fast compiler',
      }),
      makeRepo({ id: 4, n: 'acme/beta', s: 8400, g: 1300, l: 'Rust', d: 'Zero-copy "parser" & <formatter>' }),
      makeRepo({ id: 5, n: 'acme/gamma', s: 6100, g: 900, l: 'Go', ip: '/mcp/acme/gamma/' }),
      makeRepo({ id: 6, n: 'acme/delta', s: 4200, g: 650, l: 'Python' }),
      makeRepo({ id: 7, n: 'acme/epsilon', s: 3100, g: 420, l: 'Zig' }),
      makeRepo({ id: 8, n: 'acme/sixth', s: 2500, g: 300 }),
    ],
  }
  const rising: View = {
    list: 'rising',
    window: null,
    category: 'all',
    lang: null,
    total: 5,
    items: [
      // Duplicate of trending -> skipped in rising
      makeRepo({ id: 3, n: 'acme/alpha', s: 15200, g: 2400 }),
      // Flagged -> excluded
      makeRepo({ id: 9, n: 'bad/rising-flagged', f: 'spam', s: 900, g: 400 }),
      // Valid rising top 3
      makeRepo({ id: 10, n: 'rise/one', s: 1100, g: 550 }),
      makeRepo({ id: 11, n: 'rise/two', s: 950, g: 410 }),
      makeRepo({ id: 12, n: 'rise/three', s: 780, g: 320 }),
      makeRepo({ id: 13, n: 'rise/four', s: 600, g: 200 }),
    ],
  }
  const gems: View = {
    list: 'gems',
    window: null,
    category: 'all',
    lang: null,
    total: 3,
    items: [
      makeRepo({ id: 14, n: 'bad/new-gem', cr: '2026-12-20', s: 500, g: 100 }),
      makeRepo({ id: 15, n: 'gem/hidden-one', s: 480, g: 140, d: 'Tiny SQLite inspector' }),
      makeRepo({ id: 16, n: 'gem/second', s: 400, g: 120 }),
    ],
  }
  const apps: AppsData = {
    generatedAt: '2026-12-26T06:00:00Z',
    apps: [
      // Cross-referenced flagged repo -> excluded
      makeApp({ n: 'bad/flagged-repo', released: '2026-12-26' }),
      // Cross-referenced <30d repo -> excluded
      makeApp({ n: 'bad/too-new', released: '2026-12-26' }),
      // Valid apps (intentionally unsorted by release date to verify newest-first sorting)
      makeApp({ n: 'apps/older', released: '2026-12-10', tag: 'v1.0.0', platforms: ['linux'] }),
      makeApp({ n: 'apps/newest', released: '2026-12-25', tag: 'v3.0.0', platforms: ['macos', 'windows'], d: 'Fast <GUI> https://bad.test' }),
      makeApp({ n: 'apps/second', released: '2026-12-22', tag: 'v1.4.2', platforms: ['android', 'ios'] }),
      makeApp({ n: 'apps/third', released: '2026-12-20', tag: 'v0.9.0', platforms: ['windows'] }),
    ],
  }
  return {
    '/meta.json': { starsToday: 42850 },
    '/lists/trending/today/all.json': trending,
    '/lists/rising/all.json': rising,
    '/lists/gems/all.json': gems,
    '/apps.json': apps,
    '/news.json': {
      sources: [
        { id: 'openai', name: 'OpenAI News', category: 'ai-labs' },
        { id: 'deepmind', name: 'Google DeepMind', category: 'ai-labs' },
        { id: 'github', name: 'GitHub Blog', category: 'engineering' },
        { id: 'lobsters', name: 'Lobsters', category: 'community' },
      ],
      total: 6,
      items: [
        // 3 from OpenAI -> cap of 2 per source must drop the 3rd
        { t: 'OpenAI Story One', u: 'https://openai.com/index/one', d: '2026-12-26T08:00:00Z', s: 'openai' },
        { t: 'OpenAI Story Two', u: 'https://openai.com/index/two', d: '2026-12-26T07:00:00Z', s: 'openai' },
        { t: 'OpenAI Story Three', u: 'https://openai.com/index/three', d: '2026-12-26T06:00:00Z', s: 'openai' },
        { t: 'DeepMind Science Release', u: 'https://deepmind.google/blog/science/', d: '2026-12-25T12:00:00Z', s: 'deepmind' },
        { t: 'GitHub Engineering Update', u: 'https://blog.github.com/2026-12-24-update/', d: '2026-12-24T10:00:00Z', s: 'github' },
        // Untrusted third-party host from open aggregator -> MUST be excluded from newsletter
        { t: 'Random Aggregator Link', u: 'https://evil.example/post', d: '2026-12-26T09:00:00Z', s: 'lobsters' },
      ],
    },
  }
}

test('buildNewsletter enforces eligibility (no flagged, no <30d), deduplicates, sorts newest apps, escapes HTML, and whitelists links', async () => {
  const nl = await buildNewsletter({
    date: DATE,
    mode: 'broadcast',
    fetcher: mockDataFetcher(baseFixtures()),
  })

  // Counts & eligibility
  assert.deepEqual(
    nl.trending.map((r) => r.name),
    ['acme/alpha', 'acme/beta', 'acme/gamma', 'acme/delta', 'acme/epsilon'],
  )
  assert.deepEqual(
    nl.rising.map((r) => r.name),
    ['rise/one', 'rise/two', 'rise/three'],
  )
  assert.equal(nl.gem?.name, 'gem/hidden-one')
  assert.deepEqual(
    nl.apps.map((a) => a.name),
    ['apps/newest', 'apps/second', 'apps/third'],
  )

  // Flagged and <30d repos never appear anywhere in subject/HTML/text
  for (const forbidden of ['bad/flagged-repo', 'bad/too-new', 'bad/rising-flagged', 'bad/new-gem', 'Simon Willison', 'OpenAI Story Three', 'evil.example']) {
    assert.ok(!nl.html.includes(forbidden), `HTML should not contain ${forbidden}`)
    assert.ok(!nl.text.includes(forbidden), `text should not contain ${forbidden}`)
  }

  // News diversity (max 2 per source) & curated hosts only
  assert.deepEqual(
    nl.news.map((n) => n.title),
    ['OpenAI Story One', 'OpenAI Story Two', 'DeepMind Science Release', 'GitHub Engineering Update'],
  )

  // Repo-first AlphaSignal-style HTML template: no raw https:// URLs in visible HTML text, clean hyperlinks, no standalone author
  const visibleHtmlText = nl.html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
  assert.ok(!/https?:\/\//i.test(visibleHtmlText), `HTML visible text must not expose raw URLs: ${visibleHtmlText.match(/https?:\/\/\S+/i)?.[0]}`)
  assert.ok(nl.html.includes('Summary'), 'HTML must include AlphaSignal-style Summary box')
  assert.ok(nl.html.includes('Signals &amp; News'), 'HTML must include Signals & News box')
  assert.ok(nl.html.includes('Resources'), 'HTML must include Resources box')
  assert.ok(nl.html.includes('https://gitofanton.com/og/repo/acme/alpha.png'), 'HTML must embed OG preview chart for #1 repo')
  assert.ok(!visibleHtmlText.includes('acme/alpha'), 'HTML visible text should display standalone repo title, not owner/repo author prefix')

  // No brittle rank or static "leads GitHub" / exact star-count claims in the email copy
  assert.ok(!/leads this week|#1\b|#2\b|\+2,400|15,200 stars|42,850/i.test(visibleHtmlText), 'HTML should avoid static verifiable rank/star claims')
  assert.ok(!/leads this week|#1\b|#2\b|\+2,400|15,200 stars|42,850/i.test(nl.text), 'text should avoid static verifiable rank/star claims')
  assert.ok(!/\+2,400/.test(nl.subject), 'subject should avoid static star delta claims')
  assert.ok(nl.subject.includes('Git of Anton Daily'))
  assert.ok(nl.text.includes('GIT OF ANTON DAILY'))
  assert.ok(nl.html.includes('Daily Open-Source &amp; AI Digest'))
  assert.ok(nl.text.includes(NEWSLETTER_TAGLINE))
  assert.ok(nl.subject.includes('alpha'))

  // Untrusted description sanitization & HTML escaping
  assert.ok(!nl.html.includes('<script>'), 'script tag must be escaped')
  assert.ok(!nl.html.includes('evil.example'), 'external URL must be stripped from description')
  assert.ok(!nl.html.includes('evil.io'), 'bare domain must be stripped from description')
  assert.ok(!nl.html.includes('bad.test'), 'external URL must be stripped from app description')
  assert.ok(!nl.html.includes('@spam'), 'mentions must be stripped')
  assert.ok(!nl.html.includes('#promo'), 'hashtags must be stripped')
  assert.ok(nl.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(nl.html.includes('&quot;parser&quot; &amp; &lt;formatter&gt;'))
  assert.ok(nl.html.includes('Fast &lt;GUI&gt;'))

  // Footer includes reason + Resend broadcast unsubscribe placeholder
  assert.ok(nl.html.includes(RESEND_UNSUBSCRIBE_PLACEHOLDER))
  assert.ok(nl.text.includes(RESEND_UNSUBSCRIBE_PLACEHOLDER))
  assert.ok(nl.html.includes('confirmed your subscription'))

  // Strict link whitelist check
  const links = extractLinks(nl.html, nl.text)
  assert.ok(links.length >= 10)
  for (const link of links) {
    assert.equal(isAllowedLink(link, true, true), true, `unexpected link: ${link}`)
  }
})

test('buildNewsletter dry-run mode omits broadcast placeholder and allows only gitofanton.com + github.com + curated news hosts', async () => {
  const nl = await buildNewsletter({
    date: DATE,
    mode: 'dry-run',
    fetcher: mockDataFetcher(baseFixtures()),
  })
  assert.ok(!nl.html.includes(RESEND_UNSUBSCRIBE_PLACEHOLDER))
  assert.ok(!nl.text.includes(RESEND_UNSUBSCRIBE_PLACEHOLDER))
  assert.ok(nl.html.includes('Dry-run preview'))
  assertAllowedLinks(nl.html, nl.text, false, true)
})

test('daily newsletter dedupe skips recently sent repos, apps, and news and falls back gracefully when exhausted', async () => {
  const nl = await buildNewsletter({
    date: DATE,
    mode: 'broadcast',
    fetcher: mockDataFetcher(baseFixtures()),
    sentLog: {
      repos: [
        { key: 'acme/alpha', date: '2026-12-25' },
        { key: 'acme/beta', date: '2026-12-24' },
        // Older than 14-day window -> must be pruned and eligible again
        { key: 'acme/gamma', date: '2026-12-01' },
      ],
      apps: [{ key: 'apps/newest', date: '2026-12-25' }],
      news: [{ url: 'https://openai.com/index/one', date: '2026-12-20' }],
    },
  })
  assert.ok(!nl.trending.some((r) => r.name === 'acme/alpha' || r.name === 'acme/beta'))
  assert.ok(nl.trending.some((r) => r.name === 'acme/gamma'), 'expired dedupe entry should re-enter pool')
  assert.ok(!nl.apps.some((a) => a.name === 'apps/newest'))
  assert.ok(!nl.news.some((n) => n.url === 'https://openai.com/index/one'))
})

test('buildNewsletter ranks Horizon-scored news above newer un-scored items and renders sanitized summaries', async () => {
  const fixtures: Record<string, unknown> = baseFixtures()
  fixtures['/news.json'] = {
    sources: [
      { id: 'openai', name: 'OpenAI News', category: 'ai-labs' },
      { id: 'deepmind', name: 'Google DeepMind', category: 'ai-labs' },
      { id: 'github', name: 'GitHub Blog', category: 'engineering' },
    ],
    total: 3,
    items: [
      { t: 'Newer Unscored Post', u: 'https://openai.com/index/new', d: '2026-12-26T10:00:00Z', s: 'openai' },
      {
        t: 'Higher Scored DeepMind Paper',
        u: 'https://deepmind.google/blog/paper/',
        d: '2026-12-24T10:00:00Z',
        s: 'deepmind',
        sc: 9.2,
        sum: 'Breakthrough summary without https://evil.example links',
      },
      {
        t: 'Mid Scored GitHub Update',
        u: 'https://blog.github.com/2026-12-25-mid/',
        d: '2026-12-25T10:00:00Z',
        s: 'github',
        sc: 7.5,
        sum: 'Concise engineering summary.',
      },
    ],
  }
  const nl = await buildNewsletter({
    date: DATE,
    mode: 'dry-run',
    fetcher: mockDataFetcher(fixtures),
  })
  assert.deepEqual(
    nl.news.map((n) => n.title),
    ['Higher Scored DeepMind Paper', 'Mid Scored GitHub Update', 'Newer Unscored Post'],
  )
  assert.ok(nl.html.includes('Breakthrough summary without links'))
  assert.ok(!nl.html.includes('evil.example'))
  assert.ok(!nl.html.includes('9.2'))
  assert.ok(nl.text.includes('Concise engineering summary.'))
})

test('link whitelist rejects external domains, javascript: URLs, and non-https links', () => {
  assert.equal(isAllowedLink('https://gitofanton.com/trending/'), true)
  assert.equal(isAllowedLink('https://github.com/acme/alpha'), true)
  assert.equal(isAllowedLink(RESEND_UNSUBSCRIBE_PLACEHOLDER, true), true)
  assert.equal(isAllowedLink(RESEND_UNSUBSCRIBE_PLACEHOLDER, false), false)
  assert.equal(isAllowedLink('https://evil.example/phish'), false)
  assert.equal(isAllowedLink('https://evil-github.com/a/b'), false)
  assert.equal(isAllowedLink('http://gitofanton.com/'), false)
  assert.equal(isAllowedLink('javascript:alert(1)'), false)
  assert.throws(() => assertAllowedLinks('<a href="https://evil.example">x</a>', '', true), /Disallowed newsletter link/)
  assert.throws(() => assertAllowedLinks('', 'Visit https://evil.example/now', true), /Disallowed newsletter link/)
})

test('sendDryRunEmail sends via POST /emails and never leaks recipient or API key in error messages', async () => {
  const nl = await buildNewsletter({
    date: DATE,
    mode: 'dry-run',
    fetcher: mockDataFetcher(baseFixtures()),
  })

  const calls: Array<{ url: string; method: string; auth: string; body: Record<string, unknown> }> = []
  const okFetcher: FetchLike = async (input, init) => {
    const h = new Headers(init?.headers)
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      auth: h.get('authorization') ?? '',
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
    })
    return Response.json({ id: 'email_123' })
  }

  const res = await sendDryRunEmail({ apiKey: 're_secret', to: 'owner@example.com', content: nl, fetcher: okFetcher })
  assert.equal(res.id, 'email_123')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.resend.com/emails')
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].auth, 'Bearer re_secret')
  assert.equal(calls[0].body.from, NEWSLETTER_FROM)
  assert.deepEqual(calls[0].body.to, ['owner@example.com'])
  assert.deepEqual(calls[0].body.reply_to, [NEWSLETTER_REPLY_TO])
  assert.ok(String(calls[0].body.subject).startsWith('[DRY RUN] '))

  // Upstream failure error message must not leak recipient email or secret
  const failFetcher: FetchLike = async () => new Response('invalid recipient owner@example.com re_secret', { status: 422 })
  await assert.rejects(
    () => sendDryRunEmail({ apiKey: 're_secret', to: 'owner@example.com', content: nl, fetcher: failFetcher }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      assert.match(msg, /HTTP 422/)
      assert.ok(!msg.includes('owner@example.com'))
      assert.ok(!msg.includes('re_secret'))
      return true
    },
  )
})

test('sendBroadcast creates a broadcast for segment_id and sends it via POST /broadcasts/{id}/send', async () => {
  const nl = await buildNewsletter({
    date: DATE,
    mode: 'broadcast',
    fetcher: mockDataFetcher(baseFixtures()),
  })

  const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = []
  const fetcher: FetchLike = async (input, init) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    calls.push({ url, method: init?.method ?? 'GET', body })
    if (url === 'https://api.resend.com/broadcasts') return Response.json({ id: 'bc_999' })
    if (url === 'https://api.resend.com/broadcasts/bc_999/send') return Response.json({ id: 'bc_999' })
    throw new Error(`Unexpected URL: ${url}`)
  }

  const res = await sendBroadcast({ apiKey: 're_secret', segmentId: 'seg_123', content: nl, fetcher })
  assert.equal(res.id, 'bc_999')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, 'https://api.resend.com/broadcasts')
  assert.equal(calls[0].body.segment_id, 'seg_123')
  assert.equal(calls[0].body.from, NEWSLETTER_FROM)
  assert.deepEqual(calls[0].body.reply_to, [NEWSLETTER_REPLY_TO])
  assert.equal(calls[1].url, 'https://api.resend.com/broadcasts/bc_999/send')
  assert.equal(calls[1].method, 'POST')

  // Rejects broadcast if HTML is missing the Resend unsubscribe placeholder
  await assert.rejects(
    () => sendBroadcast({ apiKey: 're_secret', segmentId: 'seg_123', content: { ...nl, html: '<p>no unsub</p>' }, fetcher }),
    /unsubscribe placeholder/,
  )
})

test('listResendContacts paginates with after cursor and never leaks secrets or emails on error', async () => {
  const urls: string[] = []
  const fetcher: FetchLike = async (input) => {
    const url = String(input)
    urls.push(url)
    if (!url.includes('after=')) {
      return Response.json({
        object: 'list',
        has_more: true,
        data: [
          { id: 'c1', email: 'One@Example.com ', unsubscribed: false },
          { id: 'c2', email: 'two@example.com', unsubscribed: true },
        ],
      })
    }
    assert.ok(url.includes('after=c2'))
    return Response.json({
      object: 'list',
      has_more: false,
      data: [{ id: 'c3', email: 'three@example.com', unsubscribed: true }],
    })
  }

  const contacts = await listResendContacts('re_secret', fetcher)
  assert.equal(urls.length, 2)
  assert.deepEqual(contacts, [
    { id: 'c1', email: 'one@example.com', unsubscribed: false },
    { id: 'c2', email: 'two@example.com', unsubscribed: true },
    { id: 'c3', email: 'three@example.com', unsubscribed: true },
  ])

  const failFetcher: FetchLike = async () => new Response('leak one@example.com re_secret', { status: 500 })
  await assert.rejects(
    () => listResendContacts('re_secret', failFetcher),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      assert.match(msg, /HTTP 500/)
      assert.ok(!msg.includes('one@example.com'))
      assert.ok(!msg.includes('re_secret'))
      return true
    },
  )
})

test('syncSubscribers counts old no-token pending rows, purges >30d never-confirmed expired pending, syncs Resend unsubs to D1, and retries resend_synced=0', async () => {
  type Row = {
    email: string
    created_at: string
    status: string
    confirm_token: string | null
    token_expires: string | null
    confirmed_at: string | null
    confirm_sends: number
    resend_synced: number
  }
  const now = new Date('2026-12-26T08:00:00.000Z')
  const rows: Row[] = [
    // Legacy pending, no token, 40d old -> counted AND purged (>30d)
    { email: 'legacy-old@example.com', created_at: '2026-11-10T00:00:00.000Z', status: 'pending', confirm_token: null, token_expires: null, confirmed_at: null, confirm_sends: 0, resend_synced: 0 },
    // Legacy pending, no token, 10d old -> counted, NOT purged (<=30d), no backfill email
    { email: 'legacy-recent@example.com', created_at: '2026-12-16T00:00:00.000Z', status: 'pending', confirm_token: null, token_expires: null, confirmed_at: null, confirm_sends: 0, resend_synced: 0 },
    // Pending >30d old with EXPIRED token -> purged
    { email: 'expired-old@example.com', created_at: '2026-11-10T00:00:00.000Z', status: 'pending', confirm_token: 'h1', token_expires: '2026-12-01T00:00:00.000Z', confirmed_at: null, confirm_sends: 1, resend_synced: 0 },
    // Previously confirmed (unsubscribed, then re-signed up so status='pending' again) >30d old with EXPIRED token -> MUST be kept and returned to 'unsubscribed' with confirm_sends=0 and no token
    { email: 'prev-confirmed@example.com', created_at: '2026-11-10T00:00:00.000Z', status: 'pending', confirm_token: 'h1b', token_expires: '2026-12-01T00:00:00.000Z', confirmed_at: '2026-11-11T00:00:00.000Z', confirm_sends: 3, resend_synced: 0 },
    // Already unsubscribed row at the send cap (confirm_sends=3) -> MUST stay unsubscribed with confirm_sends=0
    { email: 'unsub-capped@example.com', created_at: '2026-11-05T00:00:00.000Z', status: 'unsubscribed', confirm_token: 'h1c', token_expires: null, confirmed_at: '2026-11-06T00:00:00.000Z', confirm_sends: 3, resend_synced: 0 },
    // Pending >30d old with ACTIVE token -> kept (don't kill active confirm link)
    { email: 'active-old@example.com', created_at: '2026-11-10T00:00:00.000Z', status: 'pending', confirm_token: 'h2', token_expires: '2026-12-27T00:00:00.000Z', confirmed_at: null, confirm_sends: 1, resend_synced: 0 },
    // Confirmed & synced, unsubscribed in Resend -> MUST flip to 'unsubscribed' with confirm_sends=0
    { email: 'unsub@example.com', created_at: '2026-11-01T00:00:00.000Z', status: 'confirmed', confirm_token: 'h3', token_expires: null, confirmed_at: '2026-11-01T01:00:00.000Z', confirm_sends: 2, resend_synced: 1 },
    // Confirmed resubscriber with resend_synced=0 (even though Resend still says unsubscribed) -> MUST NOT revert; MUST retry PATCH unsubscribed:false
    { email: 'resub@example.com', created_at: '2026-11-01T00:00:00.000Z', status: 'confirmed', confirm_token: 'h4', token_expires: null, confirmed_at: '2026-11-01T01:00:00.000Z', confirm_sends: 0, resend_synced: 0 },
    // Confirmed with resend_synced=0 -> retry succeeds
    { email: 'retry-ok@example.com', created_at: '2026-12-20T00:00:00.000Z', status: 'confirmed', confirm_token: 'h5', token_expires: null, confirmed_at: '2026-12-20T01:00:00.000Z', confirm_sends: 0, resend_synced: 0 },
    // Confirmed with resend_synced=0 -> retry fails (stays 0)
    { email: 'retry-fail@example.com', created_at: '2026-12-20T00:00:00.000Z', status: 'confirmed', confirm_token: 'h6', token_expires: null, confirmed_at: '2026-12-20T01:00:00.000Z', confirm_sends: 0, resend_synced: 0 },
  ]

  const d1Fn: SyncD1Fn = async <T>(sql: string, params: unknown[] = []) => {
    if (sql.includes("confirm_token IS NULL")) {
      const count = rows.filter((r) => r.status === 'pending' && r.confirm_token === null).length
      return { results: [{ count } as unknown as T], meta: {} }
    }
    if (sql.startsWith("SELECT COUNT(*) AS count FROM subscribers WHERE status = 'pending'")) {
      const [cutoff, nowIso] = params as [string, string]
      const onlyNeverConfirmed = sql.includes('confirmed_at IS NULL')
      const count = rows.filter(
        (r) =>
          r.status === 'pending' &&
          (!onlyNeverConfirmed || r.confirmed_at === null) &&
          r.created_at < cutoff &&
          (r.token_expires === null || r.token_expires < nowIso),
      ).length
      return { results: [{ count } as unknown as T], meta: {} }
    }
    if (sql.startsWith("DELETE FROM subscribers WHERE status = 'pending'")) {
      const [cutoff, nowIso] = params as [string, string]
      const onlyNeverConfirmed = sql.includes('confirmed_at IS NULL')
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i]
        if (
          r.status === 'pending' &&
          (!onlyNeverConfirmed || r.confirmed_at === null) &&
          r.created_at < cutoff &&
          (r.token_expires === null || r.token_expires < nowIso)
        ) {
          rows.splice(i, 1)
        }
      }
      return { results: [], meta: {} }
    }
    if (sql.startsWith("UPDATE subscribers SET status = 'unsubscribed'") && sql.includes('confirmed_at IS NOT NULL')) {
      const [cutoff, nowIso] = params as [string, string]
      for (const r of rows) {
        if (
          r.status === 'pending' &&
          r.confirmed_at !== null &&
          r.created_at < cutoff &&
          (r.token_expires === null || r.token_expires < nowIso)
        ) {
          r.status = 'unsubscribed'
          r.confirm_token = null
          r.token_expires = null
          r.confirm_sends = 0
          r.resend_synced = 0
        }
      }
      return { results: [], meta: {} }
    }
    if (sql.startsWith('UPDATE subscribers SET confirm_sends = 0') && sql.includes("status = 'unsubscribed'")) {
      const [cap] = params as [number]
      for (const r of rows) {
        if (r.status === 'unsubscribed' && r.confirm_sends >= cap) {
          r.confirm_sends = 0
        }
      }
      return { results: [], meta: {} }
    }
    if (sql.includes("status = 'confirmed' AND resend_synced = 0")) {
      const found = rows.filter((r) => r.status === 'confirmed' && r.resend_synced === 0).map((r) => ({ email: r.email }))
      return { results: found as unknown as T[], meta: {} }
    }
    throw new Error(`Unhandled SQL: ${sql}`)
  }

  const d1BulkWriteFn: SyncD1BulkFn = async (sql, emails) => {
    const set = new Set((emails as string[]).map((e) => e.toLowerCase()))
    if (sql.includes("SET status = 'unsubscribed'")) {
      for (const r of rows) {
        if (set.has(r.email) && r.status === 'confirmed' && r.resend_synced === 1) {
          r.status = 'unsubscribed'
          r.token_expires = null
          r.confirm_sends = 0
          r.resend_synced = 0
        }
      }
      return
    }
    if (sql.includes('SET resend_synced = 1')) {
      for (const r of rows) {
        if (set.has(r.email) && r.status === 'confirmed') r.resend_synced = 1
      }
      return
    }
    throw new Error(`Unhandled bulk SQL: ${sql}`)
  }

  const resendCalls: string[] = []
  const fetcher: FetchLike = async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    resendCalls.push(`${method} ${url}`)
    if (method === 'GET' && url.startsWith('https://api.resend.com/contacts?')) {
      return Response.json({
        object: 'list',
        has_more: false,
        data: [
          { id: 'c1', email: 'unsub@example.com', unsubscribed: true },
          { id: 'c2', email: 'resub@example.com', unsubscribed: true },
        ],
      })
    }
    if (method === 'POST' && url === 'https://api.resend.com/contacts') {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { email: string }
      if (payload.email === 'resub@example.com') return new Response('{}', { status: 409 })
      if (payload.email === 'retry-fail@example.com') return new Response('err', { status: 500 })
      return Response.json({ id: 'new_cnt' })
    }
    if (method === 'PATCH' && url === 'https://api.resend.com/contacts/resub%40example.com') {
      assert.deepEqual(JSON.parse(String(init?.body ?? '{}')), { unsubscribed: false })
      return Response.json({ id: 'c2' })
    }
    if (method === 'POST' && url === 'https://api.resend.com/contacts/resub%40example.com/segments/seg_1') {
      return Response.json({ id: 'seg_1' })
    }
    throw new Error(`Unexpected Resend call: ${method} ${url}`)
  }

  const summary = await syncSubscribers({
    apiKey: 're_secret',
    segmentId: 'seg_1',
    now,
    fetcher,
    d1Fn,
    d1BulkWriteFn,
  })

  assert.deepEqual(summary, {
    oldPendingNoToken: 2,
    purgedPending: 2,
    resendContacts: 2,
    unsubscribedInResend: 2,
    unsyncedConfirmed: 3,
    resendSynced: 2,
    resendSyncFailed: 1,
    skippedResendSegment: false,
  })

  // Summary contains counts/booleans only (never any email address).
  assert.ok(!JSON.stringify(summary).includes('@'))

  const byEmail = new Map(rows.map((r) => [r.email, r]))
  assert.equal(byEmail.has('legacy-old@example.com'), false)
  assert.equal(byEmail.has('expired-old@example.com'), false)
  assert.equal(byEmail.has('prev-confirmed@example.com'), true, 'previously confirmed row must not be purged')
  assert.equal(byEmail.get('prev-confirmed@example.com')!.status, 'unsubscribed')
  assert.equal(byEmail.get('prev-confirmed@example.com')!.confirm_token, null)
  assert.equal(byEmail.get('prev-confirmed@example.com')!.token_expires, null)
  assert.equal(byEmail.get('prev-confirmed@example.com')!.confirm_sends, 0)
  assert.equal(byEmail.get('prev-confirmed@example.com')!.resend_synced, 0)
  assert.equal(byEmail.get('unsub-capped@example.com')!.status, 'unsubscribed')
  assert.equal(byEmail.get('unsub-capped@example.com')!.confirm_sends, 0)
  assert.equal(byEmail.has('legacy-recent@example.com'), true)
  assert.equal(byEmail.has('active-old@example.com'), true)
  assert.equal(byEmail.get('unsub@example.com')!.status, 'unsubscribed')
  assert.equal(byEmail.get('unsub@example.com')!.confirm_sends, 0)
  assert.equal(byEmail.get('resub@example.com')!.status, 'confirmed')
  assert.equal(byEmail.get('resub@example.com')!.resend_synced, 1)
  assert.equal(byEmail.get('retry-ok@example.com')!.resend_synced, 1)
  assert.equal(byEmail.get('retry-fail@example.com')!.resend_synced, 0)
  assert.ok(resendCalls.includes('PATCH https://api.resend.com/contacts/resub%40example.com'))
  // Only confirmed addresses are synced to Resend for the weekly email.
  for (const nonConfirmed of ['prev-confirmed', 'unsub-capped', 'unsub', 'legacy-recent', 'active-old']) {
    assert.ok(!resendCalls.some((c) => c.includes(nonConfirmed)), `non-confirmed row ${nonConfirmed} must not be synced`)
  }
})
