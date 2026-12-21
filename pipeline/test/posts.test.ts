import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  FEATURED_KV_KEY,
  SITE_URL,
  assertValidDate,
  cleanDescription,
  githubUrlFor,
  isValidDate,
  loadFeatured,
  pageUrlFor,
  passesHardRules,
  pruneFeatured,
  saveFeatured,
  type FeaturedRecord,
} from '../src/posts.ts'

test('isValidDate and assertValidDate validate real UTC calendar dates', () => {
  assert.equal(isValidDate('2026-12-21'), true)
  assert.equal(isValidDate('2024-02-29'), true)
  assert.equal(isValidDate('2026-02-29'), false)
  assert.equal(isValidDate('2026-13-01'), false)
  assert.equal(isValidDate('2026-1-1'), false)
  assert.equal(assertValidDate('2026-12-21'), '2026-12-21')
  assert.throws(() => assertValidDate('2026-02-30'), /Invalid date/)
})

test('hard rules exclude flagged items and items created < 30 days before today', () => {
  const today = '2026-12-20'
  assert.equal(passesHardRules({ name: 'a/b', stars: 5000, rank: 1, createdAt: '2026-11-20' }, today), true) // exactly 30 days
  assert.equal(passesHardRules({ name: 'a/b', stars: 5000, rank: 1, createdAt: '2026-11-21' }, today), false) // 29 days
  assert.equal(passesHardRules({ name: 'a/b', stars: 5000, rank: 1, createdAt: '2025-01-01', flag: 'burst' }, today), false)
  assert.equal(passesHardRules({ name: 'a/b', stars: 5000, rank: 1, createdAt: null }, today), false)
  assert.equal(
    passesHardRules({ name: 'a/b', stars: 5000, rank: 1, createdAt: null, allowMissingCreatedAt: true }, today),
    true,
  )
})

test('pruneFeatured removes legacy records older than 60 days and keeps repo-video records forever', () => {
  const records: FeaturedRecord[] = [
    { item: 'a/old', date: '2026-10-20', format: 'top5-trending', milestones: [] }, // 61 days
    { item: 'a/edge', date: '2026-10-21', format: 'top5-trending', milestones: [] }, // 60 days
    { item: 'a/recent', date: '2026-12-19', format: 'hidden-gem', milestones: ['first_no1'] },
    { item: 'a/video', id: 42, date: '2024-01-01', format: 'repo-video', milestones: [] }, // permanent
  ]
  const pruned = pruneFeatured(records, '2026-12-20')
  assert.deepEqual(
    pruned.map((r) => r.item),
    ['a/edge', 'a/recent', 'a/video'],
  )
})

test('saveFeatured and loadFeatured round-trip gzipped KV records', async () => {
  const store = new Map<string, Buffer>()
  const records: FeaturedRecord[] = [
    { item: 'Koimsurai/Arke', id: 7, date: '2026-12-22', format: 'repo-video', milestones: [] },
  ]
  await saveFeatured(records, async (k, v) => {
    store.set(k, v)
  })
  assert.ok(store.has(FEATURED_KV_KEY))
  const loaded = await loadFeatured(async (k) => store.get(k) ?? null)
  assert.deepEqual(loaded, records)
  assert.deepEqual(await loadFeatured(async () => null), [])
})

test('githubUrlFor and pageUrlFor build safe links', () => {
  assert.equal(githubUrlFor('owner/repo'), 'https://github.com/owner/repo')
  assert.equal(
    githubUrlFor('owner/repo', 'https://github.com/owner/repo/releases/tag/v1.0'),
    'https://github.com/owner/repo/releases/tag/v1.0',
  )
  assert.equal(githubUrlFor('owner/repo', 'https://evil.example/x'), 'https://github.com/owner/repo')
  assert.throws(() => githubUrlFor('not a repo'), /Invalid repository name/)

  assert.equal(pageUrlFor('Owner/Repo'), `${SITE_URL}/repo/owner/repo/`)
  assert.equal(pageUrlFor('Owner/Repo', '/app/owner/repo/'), `${SITE_URL}/app/owner/repo/`)
  assert.equal(pageUrlFor('bad', null, '/apps/'), `${SITE_URL}/apps/`)
})

test('cleanDescription strips URLs, bare domains, emails, @mentions, #hashtags, zero-width/bidi/control chars, collapses whitespace, and caps length', () => {
  assert.equal(cleanDescription('Check https://spam.io/x and www.foo.com now\n\tok'), 'Check and now ok')
  assert.equal(cleanDescription('Visit evil.io/x or t.me/foo or bit.ly/abc or foo.ai now'), 'Visit or or or now')
  assert.equal(cleanDescription('Contact me at bob@evil.example now'), 'Contact me at now')
  assert.equal(cleanDescription('Ping @alice and @org-bot #promo tool'), 'Ping and tool')
  assert.equal(cleanDescription('Zero\u200Bwidth \u202Ebidi\u2066mark\uFEFF \u0007bell'), 'Zerowidth bidimark bell')
  assert.equal(cleanDescription('Built for C# v2.1.0, e.g. 1.5x faster'), 'Built for C# v2.1.0, e.g. 1.5x faster')
  assert.equal(cleanDescription('   lots   of   space   '), 'lots of space')
  assert.equal(cleanDescription('a'.repeat(200), 120)?.length, 120)
  assert.ok(cleanDescription('a'.repeat(200), 120)?.endsWith('…'))
  assert.equal(cleanDescription('https://only-url.example.com'), null)
  assert.equal(cleanDescription('evil.io/only-bare-domain'), null)
  assert.equal(cleanDescription('\u200B\u202E\u0000'), null)
})
