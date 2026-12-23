import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FEEDS, dedupeNews, parseFeed } from '../src/news.ts'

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

test('feeds config has broad org/publication coverage and excludes standalone personal author blogs', () => {
  assert.ok(FEEDS.length >= 15, `expected >=15 feeds, got ${FEEDS.length}`)
  assert.ok(!FEEDS.some((f) => f.id === 'simonwillison' || /simon willison/i.test(f.name)))
  const categories = new Set(FEEDS.map((f) => f.category))
  assert.ok(categories.has('ai-labs'))
  assert.ok(categories.has('engineering'))
  assert.ok(categories.has('media'))
})
