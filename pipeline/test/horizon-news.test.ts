import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  HORIZON_MAX_AGE_MS,
  convertHorizonExport,
  loadHorizonNewsFromKv,
  resolveHorizonSourceId,
  type HorizonNewsPayload,
} from '../src/horizon-news.ts'
import { gzipJson } from '../src/util.ts'

test('resolveHorizonSourceId maps hackernews, known feed names, and known hosts', () => {
  assert.equal(resolveHorizonSourceId({ source_type: 'hackernews' }, 'https://example.com/post'), 'hackernews')
  assert.equal(
    resolveHorizonSourceId({ source_type: 'rss', metadata: { source_name: 'OpenAI News' } }, 'https://other.example/x'),
    'openai',
  )
  assert.equal(
    resolveHorizonSourceId({ source_type: 'rss', metadata: { feed_name: 'GitHub Blog' } }, 'https://other.example/x'),
    'github',
  )
  assert.equal(
    resolveHorizonSourceId({ source_type: 'rss' }, 'https://deepmind.google/blog/gemini/'),
    'deepmind',
  )
  assert.equal(
    resolveHorizonSourceId({ source_type: 'rss' }, 'https://unknown.example/post'),
    'rss',
  )
})

test('convertHorizonExport sanitizes, clamps scores, sorts by score desc, and dedupes', () => {
  const now = new Date('2026-12-28T07:00:00.000Z')
  const payload = convertHorizonExport(
    {
      generatedAt: '2026-12-28T06:30:00Z',
      items: [
        {
          title: 'Low score newer item https://evil.example/spam',
          url: 'https://blog.cloudflare.com/low-score',
          published_at: '2026-12-28T06:00:00Z',
          source_type: 'rss',
          metadata: { source_name: 'Cloudflare Blog' },
          score: 6.24,
          summary: 'Clean summary @spam https://phish.test',
          tags: ['infra', 'edge', 'a', 'b', 'extra-dropped'],
        },
        {
          title: 'Top scored AI release',
          url: 'https://openai.com/index/top-release',
          published_at: '2026-12-27T12:00:00Z',
          source_type: 'rss',
          metadata: { source_name: 'OpenAI News' },
          score: 14.5, // clamped to 10
          summary: 'Major open-weight model announcement.',
          tags: ['llm', 'release'],
        },
        {
          title: 'HN community pick',
          url: 'https://news.ycombinator.com/item?id=123456',
          published_at: '2026-12-27T18:00:00Z',
          source_type: 'hackernews',
          score: 8.16,
          summary: 'Interesting systems writeup.',
        },
        // Duplicate URL -> lower score copy must be dropped
        {
          title: 'Top scored AI release duplicate',
          url: 'https://openai.com/index/top-release?utm=1',
          published_at: '2026-12-28T05:00:00Z',
          source_type: 'rss',
          score: 5.0,
        },
        // Invalid protocol -> dropped
        {
          title: 'Bad scheme',
          url: 'javascript:alert(1)',
          published_at: '2026-12-28T05:00:00Z',
          source_type: 'rss',
          score: 9.9,
        },
      ],
    },
    now,
  )

  assert.equal(payload.engine, 'horizon')
  assert.equal(payload.generatedAt, '2026-12-28T06:30:00.000Z')
  assert.equal(payload.total, 3)
  assert.deepEqual(
    payload.items.map((i) => [i.s, i.sc]),
    [
      ['openai', 10],
      ['hackernews', 8.2],
      ['cloudflare', 6.2],
    ],
  )
  assert.ok(!payload.items[2].t.includes('evil.example'))
  assert.ok(!payload.items[2].sum?.includes('phish.test'))
  assert.ok(!payload.items[2].sum?.includes('@spam'))
  assert.equal(payload.items[2].tg?.length, 4)
  assert.ok(payload.sources.some((s) => s.id === 'hackernews'))
  assert.ok(payload.sources.some((s) => s.id === 'openai'))
  assert.ok(payload.sources.some((s) => s.id === 'cloudflare'))
})

test('loadHorizonNewsFromKv accepts fresh gzipped payloads and rejects stale or tiny payloads', async () => {
  const now = new Date('2026-12-28T08:00:00.000Z')
  const makePayload = (generatedAt: string, count: number): HorizonNewsPayload => ({
    engine: 'horizon',
    generatedAt,
    sources: [{ id: 'openai', name: 'OpenAI News', category: 'ai-labs' }],
    total: count,
    items: Array.from({ length: count }, (_, idx) => ({
      t: `Story number ${idx + 1} from OpenAI`,
      u: `https://openai.com/index/story-${idx + 1}`,
      d: generatedAt,
      s: 'openai',
      sc: 8.5,
    })),
  })

  const fresh = await loadHorizonNewsFromKv(now, async () => gzipJson(makePayload('2026-12-28T06:30:00.000Z', 3)))
  assert.equal(fresh?.total, 3)

  const staleTs = new Date(now.getTime() - HORIZON_MAX_AGE_MS - 60_000).toISOString()
  const stale = await loadHorizonNewsFromKv(now, async () => gzipJson(makePayload(staleTs, 5)))
  assert.equal(stale, null)

  const tiny = await loadHorizonNewsFromKv(now, async () => gzipJson(makePayload('2026-12-28T06:30:00.000Z', 2)))
  assert.equal(tiny, null)

  const missing = await loadHorizonNewsFromKv(now, async () => null)
  assert.equal(missing, null)
})
