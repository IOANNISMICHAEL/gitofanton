// Phase 3 (3.1): Bluesky daily bot selection, 30-day deduplication, flag filtering, dry-run default.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BSKY_DRY_RUN_KV_KEY,
  BSKY_KV_KEY,
  MAX_POST_CHARS,
  emptyBskyState,
  formatPost,
  prunePosted,
  resolveMode,
  runBlueskyBot,
  selectPosts,
  type BskyState,
} from '../src/bluesky.ts'
import type { Item } from '../src/write-json.ts'

function mkItem(id: number, n: string, overrides: Partial<Item> = {}): Item {
  return {
    id,
    ty: 'repo',
    n,
    d: 'A fast, lightweight developer tool for everyday workflows.',
    l: 'TypeScript',
    c: 'devtools',
    t: ['cli'],
    s: 420,
    g: 85,
    fg: 12,
    a: null,
    cr: '2026-01-10',
    p: '2026-12-19',
    ip: `/repo/${n.toLowerCase()}/`,
    ...overrides,
  }
}

test('resolveMode defaults to dry-run even when credentials are present', () => {
  assert.equal(resolveMode({}).live, false)
  assert.equal(resolveMode({ BSKY_HANDLE: 'bot.bsky.social', BSKY_APP_PASSWORD: 'secret' }).live, false)
  assert.equal(resolveMode({ BSKY_LIVE: 'false', BSKY_HANDLE: 'bot.bsky.social', BSKY_APP_PASSWORD: 'secret' }).live, false)
})

test('resolveMode requires both BSKY_LIVE=true and credentials for live mode', () => {
  assert.throws(() => resolveMode({ BSKY_LIVE: 'true' }), /BSKY_HANDLE/)
  assert.throws(() => resolveMode({ BSKY_LIVE: 'true', BSKY_HANDLE: 'bot.bsky.social' }), /BSKY_APP_PASSWORD/)
  const live = resolveMode({ BSKY_LIVE: 'true', BSKY_HANDLE: 'bot.bsky.social', BSKY_APP_PASSWORD: 'abcd-efgh' })
  assert.equal(live.live, true)
  if (live.live) {
    assert.equal(live.handle, 'bot.bsky.social')
    assert.equal(live.appPassword, 'abcd-efgh')
  }
})

test('selectPosts picks top 3 Hidden Gems plus #1 Trending without duplicates', () => {
  const now = new Date('2026-12-20T13:17:00Z')
  const gems = [
    mkItem(1, 'acme/gem-one'),
    mkItem(2, 'acme/gem-two'),
    mkItem(3, 'acme/gem-three'),
    mkItem(4, 'acme/gem-four'),
  ]
  const trending = [
    mkItem(1, 'acme/gem-one', { s: 420, g: 200 }), // already picked as gem
    mkItem(5, 'acme/trend-two', { s: 5400, g: 610 }),
  ]
  const posts = selectPosts(gems, trending, new Set(), emptyBskyState(), now)
  assert.equal(posts.length, 4)
  assert.deepEqual(
    posts.map((p) => [p.kind, p.key]),
    [
      ['gem', 'acme/gem-one'],
      ['gem', 'acme/gem-two'],
      ['gem', 'acme/gem-three'],
      ['trending', 'acme/trend-two'],
    ],
  )
  for (const p of posts) {
    assert.equal(p.pageUrl, `https://gitofanton.com/repo/${p.key}/`)
    assert.equal(p.ogImageUrl, `https://gitofanton.com/og/repo/${p.key}.png`)
    assert.ok([...p.text].length <= MAX_POST_CHARS)
    assert.ok(!p.text.includes('@'), 'must not @-mention maintainers')
  }
})

test('selectPosts skips items posted within 30 days and allows items at day 30+', () => {
  const now = new Date('2026-12-20T13:17:00Z')
  const gems = [
    mkItem(1, 'acme/posted-today'),
    mkItem(2, 'acme/posted-29d'),
    mkItem(3, 'acme/posted-30d'),
    mkItem(4, 'acme/never-posted'),
  ]
  const state = {
    v: 1 as const,
    posted: {
      'acme/posted-today': '2026-12-20',
      'acme/posted-29d': '2026-11-21', // 29 days ago -> still blocked
      'acme/posted-30d': '2026-11-20', // 30 days ago -> eligible again
    },
  }
  const posts = selectPosts(gems, [], new Set(), state, now, { includeTrending: false })
  assert.deepEqual(
    posts.map((p) => p.key),
    ['acme/posted-30d', 'acme/never-posted'],
  )
  const pruned = prunePosted(state.posted, '2026-12-20', 30)
  assert.deepEqual(Object.keys(pruned).sort(), ['acme/posted-29d', 'acme/posted-today'])
})

test('selectPosts never posts flagged repos (item.f or flagged.json set)', () => {
  const now = new Date('2026-12-20T13:17:00Z')
  const gems = [
    mkItem(1, 'bad/inline-flag', { f: 'unusual burst' }),
    mkItem(2, 'Bad/In-Flagged-List'),
    mkItem(3, 'good/clean-gem'),
  ]
  const trending = [
    mkItem(4, 'bad/trend-flag', { f: 'burst' }),
    mkItem(5, 'good/clean-trend'),
  ]
  const flaggedNames = new Set(['bad/in-flagged-list'])
  const posts = selectPosts(gems, trending, flaggedNames, emptyBskyState(), now)
  assert.deepEqual(
    posts.map((p) => p.key),
    ['good/clean-gem', 'good/clean-trend'],
  )
})

test('formatPost computes exact UTF-8 byte offsets with multi-byte characters, strips @mentions, and caps at 300 chars', () => {
  const item = mkItem(1, 'acme/unicode-tool', {
    d: 'Fast 🚀 search by @maintainer across 日本語 and naïve strings — '.repeat(12),
  })
  const post = formatPost(item, 'gem', 1)
  assert.ok([...post.text].length <= MAX_POST_CHARS)
  assert.ok(!post.text.includes('@'), 'must strip @mentions from description')
  assert.equal(post.facets.length, 1)
  const { byteStart, byteEnd } = post.facets[0].index
  const slice = Buffer.from(post.text, 'utf8').subarray(byteStart, byteEnd).toString('utf8')
  assert.equal(slice, post.pageUrl)
  assert.equal(post.facets[0].features[0].uri, post.pageUrl)
})

test('runBlueskyBot dry-run writes output files, persists rotation under bluesky-dryrun, and never touches live bsky key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bsky-test-'))
  try {
    const outPath = join(dir, 'dry-run.json')
    const fetched: string[] = []
    const kv = new Map<string, BskyState>()
    const loadKeys: string[] = []
    const saveKeys: string[] = []
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input)
      fetched.push(url)
      if (url.endsWith('/data/lists/gems/all.json')) {
        return Response.json({
          items: [
            mkItem(1, 'acme/gem-a'),
            mkItem(2, 'acme/gem-b'),
            mkItem(3, 'acme/gem-c'),
            mkItem(4, 'acme/gem-d'),
            mkItem(5, 'acme/gem-e'),
          ],
        })
      }
      if (url.endsWith('/data/lists/trending/today/all.json')) {
        return Response.json({ items: [mkItem(6, 'acme/trend-a', { s: 1200, g: 310 })] })
      }
      if (url.endsWith('/data/flagged.json')) {
        return Response.json({ items: [] })
      }
      throw new Error(`unexpected fetch: ${url}`)
    }) as typeof fetch

    const day1 = await runBlueskyBot({
      now: new Date('2026-12-20T13:17:00Z'),
      envVars: { SITE_URL: 'https://gitofanton.com' },
      outPath,
      fetchImpl: mockFetch,
      loadState: async (key) => {
        loadKeys.push(key)
        return kv.get(key) ?? emptyBskyState()
      },
      saveState: async (state, key) => {
        saveKeys.push(key)
        kv.set(key, { v: 1, posted: { ...state.posted } })
      },
    })

    assert.equal(day1.mode, 'dry-run')
    assert.deepEqual(
      day1.posts.map((p) => p.key),
      ['acme/gem-a', 'acme/gem-b', 'acme/gem-c', 'acme/trend-a'],
    )
    assert.deepEqual(loadKeys, [BSKY_DRY_RUN_KV_KEY])
    assert.deepEqual(saveKeys, [BSKY_DRY_RUN_KV_KEY])
    assert.equal(kv.has(BSKY_KV_KEY), false)
    assert.ok(fetched.every((u) => u.startsWith('https://gitofanton.com/data/')))
    assert.ok(existsSync(outPath))
    assert.ok(existsSync(join(dir, 'dry-run.md')))
    const written = JSON.parse(readFileSync(outPath, 'utf8')) as { mode: string; posts: unknown[] }
    assert.equal(written.mode, 'dry-run')
    assert.equal(written.posts.length, 4)

    // Day 2 rotates to the remaining unseen gems using the persisted bluesky-dryrun history.
    const day2 = await runBlueskyBot({
      now: new Date('2026-12-21T13:17:00Z'),
      envVars: { SITE_URL: 'https://gitofanton.com' },
      outPath,
      fetchImpl: mockFetch,
      loadState: async (key) => {
        loadKeys.push(key)
        return kv.get(key) ?? emptyBskyState()
      },
      saveState: async (state, key) => {
        saveKeys.push(key)
        kv.set(key, { v: 1, posted: { ...state.posted } })
      },
    })
    assert.deepEqual(
      day2.posts.map((p) => p.key),
      ['acme/gem-d', 'acme/gem-e'],
    )
    assert.equal(kv.has(BSKY_KV_KEY), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runBlueskyBot live mode logs in, uploads og image, creates posts with no @mentions, and saves state per post', async () => {
  const calls: string[] = []
  const createdRecords: { text: string; hasThumb: boolean }[] = []
  const snapshots: { key: string; keys: string[] }[] = []
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push(url)
    if (url.endsWith('/data/lists/gems/all.json')) {
      return Response.json({
        items: [
          mkItem(1, 'acme/live-one', { d: 'Built by @alice for fast builds' }),
          mkItem(2, 'acme/live-two', { d: 'Clean CLI tool @bob' }),
        ],
      })
    }
    if (url.endsWith('/data/lists/trending/today/all.json')) {
      return Response.json({ items: [] })
    }
    if (url.endsWith('/data/flagged.json')) {
      return Response.json({ items: [] })
    }
    if (url.endsWith('/xrpc/com.atproto.server.createSession')) {
      return Response.json({ did: 'did:plc:testbot', accessJwt: 'jwt-123' })
    }
    if (url.includes('/og/repo/')) {
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })
    }
    if (url.endsWith('/xrpc/com.atproto.repo.uploadBlob')) {
      return Response.json({ blob: { $type: 'blob', ref: { $link: 'bafy123' }, mimeType: 'image/png', size: 4 } })
    }
    if (url.endsWith('/xrpc/com.atproto.repo.createRecord')) {
      const payload = JSON.parse(String(init?.body)) as {
        record: { text: string; embed?: { external?: { thumb?: unknown } } }
      }
      createdRecords.push({
        text: payload.record.text,
        hasThumb: Boolean(payload.record.embed?.external?.thumb),
      })
      return Response.json({ uri: `at://did:plc:testbot/app.bsky.feed.post/${createdRecords.length}`, cid: `cid-${createdRecords.length}` })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }) as typeof fetch

  const res = await runBlueskyBot({
    now: new Date('2026-12-20T13:17:00Z'),
    envVars: {
      SITE_URL: 'https://gitofanton.com',
      BSKY_LIVE: 'true',
      BSKY_HANDLE: 'bot.bsky.social',
      BSKY_APP_PASSWORD: 'app-password',
      BSKY_PDS_URL: 'https://pds.example.test',
    },
    fetchImpl: mockFetch,
    loadState: async (key) => {
      assert.equal(key, BSKY_KV_KEY)
      return emptyBskyState()
    },
    saveState: async (state, key) => {
      snapshots.push({ key, keys: Object.keys(state.posted).sort() })
    },
  })

  assert.equal(res.mode, 'live')
  assert.equal(res.published.length, 2)
  assert.ok(calls.some((u) => u.endsWith('/xrpc/com.atproto.server.createSession')))
  assert.equal(calls.filter((u) => u.endsWith('/xrpc/com.atproto.repo.uploadBlob')).length, 2)
  assert.equal(calls.filter((u) => u.endsWith('/xrpc/com.atproto.repo.createRecord')).length, 2)
  for (const rec of createdRecords) {
    assert.ok(!rec.text.includes('@'), `unexpected @ in live record text: ${rec.text}`)
    assert.equal(rec.hasThumb, true)
  }
  assert.deepEqual(snapshots, [
    { key: BSKY_KV_KEY, keys: ['acme/live-one'] },
    { key: BSKY_KV_KEY, keys: ['acme/live-one', 'acme/live-two'] },
  ])
})

test('runBlueskyBot live mode persists post 1 when post 2 fails with 500 and throws without credentials', async () => {
  let state: BskyState = emptyBskyState()
  let recordAttempts = 0
  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/data/lists/gems/all.json')) {
      return Response.json({ items: [mkItem(1, 'acme/first'), mkItem(2, 'acme/second')] })
    }
    if (url.endsWith('/data/lists/trending/today/all.json')) {
      return Response.json({ items: [] })
    }
    if (url.endsWith('/data/flagged.json')) {
      return Response.json({ items: [] })
    }
    if (url.endsWith('/xrpc/com.atproto.server.createSession')) {
      return Response.json({ did: 'did:plc:testbot', accessJwt: 'jwt-123' })
    }
    if (url.includes('/og/repo/')) {
      return new Response('missing', { status: 404 })
    }
    if (url.endsWith('/xrpc/com.atproto.repo.createRecord')) {
      recordAttempts++
      if (recordAttempts === 1) {
        return Response.json({ uri: 'at://did:plc:testbot/app.bsky.feed.post/1', cid: 'cid-1' })
      }
      return new Response('boom', { status: 500 })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }) as typeof fetch

  await assert.rejects(
    () =>
      runBlueskyBot({
        now: new Date('2026-12-20T13:17:00Z'),
        envVars: {
          SITE_URL: 'https://gitofanton.com',
          BSKY_LIVE: 'true',
          BSKY_HANDLE: 'bot.bsky.social',
          BSKY_APP_PASSWORD: 'app-password',
          BSKY_PDS_URL: 'https://pds.example.test',
        },
        fetchImpl: mockFetch,
        loadState: async () => state,
        saveState: async (next, key) => {
          assert.equal(key, BSKY_KV_KEY)
          state = { v: 1, posted: { ...next.posted } }
        },
      }),
    /createRecord failed \(500\)/,
  )
  assert.deepEqual(Object.keys(state.posted), ['acme/first'])

  // Missing Bluesky credentials with BSKY_LIVE=true must throw before any fetch.
  await assert.rejects(
    () =>
      runBlueskyBot({
        envVars: { BSKY_LIVE: 'true' },
        fetchImpl: (async () => {
          throw new Error('fetch should not be called')
        }) as typeof fetch,
      }),
    /BSKY_HANDLE/,
  )

  // Missing KV credentials in live mode must throw before any fetch.
  await assert.rejects(
    () =>
      runBlueskyBot({
        envVars: { BSKY_LIVE: 'true', BSKY_HANDLE: 'bot.bsky.social', BSKY_APP_PASSWORD: 'secret' },
        fetchImpl: (async () => {
          throw new Error('fetch should not be called')
        }) as typeof fetch,
      }),
    /Cloudflare KV credentials/,
  )
})

test('runBlueskyBot live mode persists state before parsing createRecord response body', async () => {
  let state: BskyState = emptyBskyState()
  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/data/lists/gems/all.json')) return Response.json({ items: [mkItem(1, 'acme/bad-json')] })
    if (url.endsWith('/data/lists/trending/today/all.json')) return Response.json({ items: [] })
    if (url.endsWith('/data/flagged.json')) return Response.json({ items: [] })
    if (url.endsWith('/xrpc/com.atproto.server.createSession')) {
      return Response.json({ did: 'did:plc:testbot', accessJwt: 'jwt-123' })
    }
    if (url.includes('/og/repo/')) return new Response('missing', { status: 404 })
    if (url.endsWith('/xrpc/com.atproto.repo.createRecord')) {
      return new Response('{truncated', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }) as typeof fetch

  await assert.rejects(() =>
    runBlueskyBot({
      now: new Date('2026-12-20T13:17:00Z'),
      envVars: {
        SITE_URL: 'https://gitofanton.com',
        BSKY_LIVE: 'true',
        BSKY_HANDLE: 'bot.bsky.social',
        BSKY_APP_PASSWORD: 'app-password',
        BSKY_PDS_URL: 'https://pds.example.test',
      },
      fetchImpl: mockFetch,
      loadState: async () => state,
      saveState: async (next) => {
        state = { v: 1, posted: { ...next.posted } }
      },
    }),
  )
  assert.deepEqual(Object.keys(state.posted), ['acme/bad-json'])
})
