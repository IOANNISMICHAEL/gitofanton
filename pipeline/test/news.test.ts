import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FEEDS, dedupeNews, parseFeed, writeNews } from '../src/news.ts'

test('parseFeed: RSS and Atom, title + link + date only', () => {
  const rss = `<rss><channel><item><title><![CDATA[Hello &amp; welcome]]></title><link>https://a.example/1</link>
    <pubDate>Mon, 19 Oct 2026 08:00:00 GMT</pubDate><description>body never kept</description></item>
    <item><title>No link</title><pubDate>Mon, 19 Oct 2026 09:00:00 GMT</pubDate></item></channel></rss>`
  assert.deepEqual(parseFeed(rss, 'x'), [{ t: 'Hello & welcome', u: 'https://a.example/1', d: '2026-10-19T08:00:00.000Z', s: 'x' }])
  const atom = `<feed><entry><title type="html">Atom post</title><link href="https://b.example/2" rel="alternate"/>
    <published>2026-10-18T10:00:00Z</published></entry></feed>`
  assert.deepEqual(parseFeed(atom, 'y').map((i) => i.u), ['https://b.example/2'])
})

test('dedupeNews removes duplicate URLs (ignoring query/trailing slash) and duplicate long titles', () => {
  const out = dedupeNews([
    { t: 'How Y Combinator Reinvented Itself for AI', u: 'https://latent.space/p/yc-1/', d: '2026-12-21T16:00:00.000Z', s: 'latentspace' },
    { t: 'How Y Combinator Reinvented Itself for AI!', u: 'https://latent.space/p/yc-2', d: '2026-12-21T19:00:00.000Z', s: 'latentspace' },
    { t: 'Different Title', u: 'https://openai.com/index/post?utm=1', d: '2026-12-22T00:00:00.000Z', s: 'openai' },
    { t: 'Another Title', u: 'https://openai.com/index/post/', d: '2026-12-22T01:00:00.000Z', s: 'openai' },
  ])
  assert.deepEqual(out.map((x) => x.u), [
    'https://openai.com/index/post/',
    'https://latent.space/p/yc-2',
  ])
})

test('feeds config has broad org/publication coverage and excludes standalone personal author blogs and lobsters', () => {
  assert.ok(FEEDS.length >= 15, `expected >=15 feeds, got ${FEEDS.length}`)
  assert.ok(!FEEDS.some((f) => f.id === 'simonwillison' || /simon willison/i.test(f.name)))
  assert.ok(!FEEDS.some((f) => f.id === 'lobsters'))
  const categories = new Set(FEEDS.map((f) => f.category))
  assert.ok(categories.has('ai-labs'))
  assert.ok(categories.has('engineering'))
  assert.ok(categories.has('media'))
})

test('dedupeNews suppresses near-duplicate cross-source headlines and prefers higher score', () => {
  const out = dedupeNews([
    {
      t: 'Google DeepMind releases Gemini cryptography benchmark for developers',
      u: 'https://techcrunch.com/2026/12/28/gemini-crypto/',
      d: '2026-12-28T06:00:00.000Z',
      s: 'techcrunch-ai',
      sc: 7.2,
    },
    {
      t: 'Google DeepMind releases Gemini cryptography benchmark for AI developers',
      u: 'https://deepmind.google/blog/gemini-crypto/',
      d: '2026-12-27T18:00:00.000Z',
      s: 'deepmind',
      sc: 8.9,
    },
    {
      t: 'Cloudflare launches faster Workers KV edge replication worldwide',
      u: 'https://blog.cloudflare.com/kv-edge/',
      d: '2026-12-28T01:00:00.000Z',
      s: 'cloudflare',
      sc: 8.1,
    },
  ])
  assert.deepEqual(
    out.map((i) => i.s),
    ['deepmind', 'cloudflare'],
  )
})

test('writeNews prefers fresh Horizon payload when available', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'goa-news-'))
  try {
    const count = await writeNews(dir, join(dir, 'missing-last-good.json'), {
      loadHorizon: async () => ({
        engine: 'horizon',
        generatedAt: '2026-12-28T06:30:00.000Z',
        sources: [{ id: 'openai', name: 'OpenAI News', category: 'ai-labs' }],
        total: 3,
        items: [
          { t: 'First Horizon Story on Reasoning', u: 'https://openai.com/1', d: '2026-12-28T05:00:00Z', s: 'openai', sc: 9.1, sum: 'Summary one.' },
          { t: 'Second Horizon Story on Agents', u: 'https://openai.com/2', d: '2026-12-28T04:00:00Z', s: 'openai', sc: 8.4, sum: 'Summary two.' },
          { t: 'Third Horizon Story on Evals', u: 'https://openai.com/3', d: '2026-12-28T03:00:00Z', s: 'openai', sc: 7.7 },
        ],
      }),
    })
    assert.equal(count, 3)
    const written = JSON.parse(readFileSync(join(dir, 'data', 'news.json'), 'utf8'))
    assert.equal(written.engine, 'horizon')
    assert.equal(written.total, 3)
    assert.equal(written.items[0].sc, 9.1)
    assert.equal(written.items[0].sum, 'Summary one.')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
