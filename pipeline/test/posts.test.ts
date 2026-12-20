import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shardOf } from '../src/cards.ts'
import {
  FEATURED_KV_KEY,
  INSTAGRAM_MAX_CHARS,
  KV_MAX_VALUE_BYTES,
  LATEST_POST_KV_KEY,
  LINKEDIN_MAX_CHARS,
  MILESTONES_KV_KEY,
  NO1_STREAK_KV_KEY,
  ROTATION_CATEGORIES,
  UNTRUSTED_DATA_NOTE,
  buildDraft,
  categoryForDate,
  cleanDescription,
  evaluateEligibility,
  formatForDate,
  isInCooldown,
  loadExistingPost,
  loadFeatured,
  loadMilestones,
  passesHardRules,
  postKvKey,
  postVideoKvKey,
  pruneFeatured,
  publishPost,
  reachedMilestones,
  recordFeatured,
  recordMilestones,
  saveFeatured,
  saveMilestones,
  streakLength,
  updateNo1Streak,
  type FeaturedRecord,
  type FetchLike,
  type MilestonesLog,
  type PostDraft,
} from '../src/posts.ts'
import type { AppsData } from '../src/apps.ts'
import type { Item, View } from '../src/write-json.ts'

function makeItem(overrides: Partial<Item> & { id: number; n: string }): Item {
  return {
    ty: 'repo',
    d: 'Fast open-source tool for developers',
    l: 'TypeScript',
    c: 'devtools',
    t: ['cli', 'dev'],
    s: 4200,
    g: 310,
    fg: 18,
    a: 'https://avatars.githubusercontent.com/u/1?v=4',
    cr: '2025-06-01',
    p: '2026-12-19',
    ip: `/repo/${overrides.n.toLowerCase()}/`,
    ...overrides,
  }
}

function makeView(items: Item[], list: View['list'] = 'trending', window: View['window'] = 'week', category = 'all'): View {
  return { list, window, category, lang: null, total: items.length, items }
}

function mockFetcher(routes: Record<string, unknown>): FetchLike {
  return async (input) => {
    const url = typeof input === 'string' ? input : input.toString()
    const path = url.replace(/^https:\/\/gitofanton\.com\/data\//, '')
    if (Object.hasOwn(routes, path)) {
      return new Response(JSON.stringify(routes[path]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('not found', { status: 404 })
  }
}

// ---------- Day rotation & category rotation ----------

test('formatForDate maps all 7 UTC weekdays to the exact planned formats', () => {
  // 2026-12-21 is Monday
  assert.equal(formatForDate('2026-12-21'), 'top5-trending') // Mon
  assert.equal(formatForDate('2026-12-22'), 'hidden-gem') // Tue
  assert.equal(formatForDate('2026-12-23'), 'new-app') // Wed
  assert.equal(formatForDate('2026-12-24'), 'category-leader') // Thu
  assert.equal(formatForDate('2026-12-25'), 'biggest-climbers') // Fri
  assert.equal(formatForDate('2026-12-26'), 'weekly-recap') // Sat
  assert.equal(formatForDate('2026-12-27'), 'new-entries') // Sun
})

test('categoryForDate rotates deterministically across categories week by week', () => {
  const seen = new Set<string>()
  const base = Date.parse('2026-12-24T00:00:00Z')
  for (let w = 0; w < ROTATION_CATEGORIES.length; w++) {
    const d = new Date(base + w * 7 * 86_400_000).toISOString().slice(0, 10)
    seen.add(categoryForDate(d))
  }
  assert.equal(seen.size, ROTATION_CATEGORIES.length)
  assert.equal(seen.has('other'), false)
})

// ---------- Hard rules: flag & age ----------

test('hard rules exclude flagged items and items created < 30 days before today', () => {
  const today = '2026-12-20'
  assert.equal(passesHardRules({ name: 'a/b', stars: 5000, rank: 1, createdAt: '2026-11-20' }, today), true) // exactly 30 days
  assert.equal(passesHardRules({ name: 'a/b', stars: 5000, rank: 1, createdAt: '2026-11-21' }, today), false) // 29 days
  assert.equal(passesHardRules({ name: 'a/b', stars: 5000, rank: 1, createdAt: '2025-01-01', flag: 'burst' }, today), false)
  assert.equal(passesHardRules({ name: 'a/b', stars: 5000, rank: 1, createdAt: null }, today), false)

  // Milestones never override flag or age exclusion
  const flaggedRes = evaluateEligibility(
    { name: 'a/b', stars: 120_000, rank: 1, createdAt: '2025-01-01', flag: 'burst' },
    today,
    'top5-trending',
    [],
    { 'a/b': 10 },
  )
  assert.equal(flaggedRes.eligible, false)
  assert.equal(flaggedRes.reason, 'flagged')

  const youngRes = evaluateEligibility(
    { name: 'a/b', stars: 120_000, rank: 1, createdAt: '2026-12-01' },
    today,
    'top5-trending',
    [],
    { 'a/b': 10 },
  )
  assert.equal(youngRes.eligible, false)
  assert.equal(youngRes.reason, 'too_new')
})

// ---------- Cooldowns & milestone overrides ----------

test('cooldown blocks repeats for 14 days (30 days for hidden-gem)', () => {
  const featured: FeaturedRecord[] = [
    { item: 'acme/tool', date: '2026-12-07', format: 'top5-trending', milestones: [] },
    { item: 'acme/gem', date: '2026-11-21', format: 'hidden-gem', milestones: [] },
  ]
  // 13 days elapsed -> blocked; 14 days elapsed -> allowed
  assert.equal(isInCooldown('acme/tool', '2026-12-20', 'top5-trending', featured), true)
  assert.equal(isInCooldown('acme/tool', '2026-12-21', 'top5-trending', featured), false)

  // Gem: 29 days elapsed -> blocked; 30 days elapsed -> allowed
  assert.equal(isInCooldown('acme/gem', '2026-12-20', 'hidden-gem', featured), true)
  assert.equal(isInCooldown('acme/gem', '2026-12-21', 'hidden-gem', featured), false)

  // Even a non-gem prior record respects 30d when today's format is hidden-gem
  assert.equal(isInCooldown('acme/tool', '2026-12-25', 'hidden-gem', featured), true)
  assert.equal(isInCooldown('acme/tool', '2027-01-06', 'hidden-gem', featured), false)
})

test('milestones override cooldown once each (trending/week #1, 7d-crossed 10k/50k/100k, 7d #1 streak)', () => {
  const today = '2026-12-20'
  const baseFeatured: FeaturedRecord[] = [
    { item: 'acme/rocket', date: '2026-12-15', format: 'top5-trending', milestones: [] },
  ]

  // No milestone -> blocked
  const blocked = evaluateEligibility(
    { name: 'acme/rocket', stars: 8000, gain: 400, rank: 2, isTrendingWeek: true, createdAt: '2025-01-01' },
    today,
    'top5-trending',
    baseFeatured,
  )
  assert.equal(blocked.eligible, false)
  assert.equal(blocked.reason, 'cooldown')

  // Rank #1 in non-trending/week list (e.g. gems, apps, rising, category) MUST NOT fire first_no1
  const nonTrendingNo1 = evaluateEligibility(
    { name: 'acme/rocket', stars: 8000, gain: 400, rank: 1, isTrendingWeek: false, createdAt: '2025-01-01' },
    today,
    'hidden-gem',
    baseFeatured,
  )
  assert.equal(nonTrendingNo1.eligible, false)
  assert.deepEqual(nonTrendingNo1.milestones, [])

  // First time #1 in overall trending/week -> override allowed
  const firstNo1 = evaluateEligibility(
    { name: 'acme/rocket', stars: 8000, gain: 400, rank: 1, isTrendingWeek: true, createdAt: '2025-01-01' },
    today,
    'top5-trending',
    baseFeatured,
  )
  assert.equal(firstNo1.eligible, true)
  assert.equal(firstNo1.milestoneOverride, true)
  assert.deepEqual(firstNo1.milestones, ['first_no1'])

  // Once first_no1 is recorded permanently in milestonesLog (even with empty featured), it never fires again
  const logWithNo1: MilestonesLog = { 'acme/rocket': ['first_no1'] }
  const blockedAgain = evaluateEligibility(
    { name: 'acme/rocket', stars: 9500, gain: 400, rank: 1, isTrendingWeek: true, createdAt: '2025-01-01' },
    today,
    'top5-trending',
    baseFeatured,
    undefined,
    logWithNo1,
  )
  assert.equal(blockedAgain.eligible, false)

  // Already-large repo (200k stars, +500/wk) did NOT cross 10k/50k/100k in the last 7 days
  assert.deepEqual(
    reachedMilestones({ name: 'big/repo', stars: 200_000, gain: 500, rank: 2, isTrendingWeek: true }),
    [],
  )
  // Missing gain -> no star milestones emitted
  assert.deepEqual(
    reachedMilestones({ name: 'big/repo', stars: 10_200, rank: 2, isTrendingWeek: true }),
    [],
  )

  // Crossing 10k within last 7 days (prevStars 9,800 -> 10,200) -> override allowed
  const cross10k = evaluateEligibility(
    { name: 'acme/rocket', stars: 10_200, gain: 400, rank: 2, isTrendingWeek: true, createdAt: '2025-01-01' },
    today,
    'top5-trending',
    baseFeatured,
    undefined,
    logWithNo1,
  )
  assert.equal(cross10k.eligible, true)
  assert.deepEqual(cross10k.milestones, ['stars_10k'])

  // Permanent milestones log blocks re-awarding 10k even after featured is pruned
  const logWith10k: MilestonesLog = { 'acme/rocket': ['first_no1', 'stars_10k'] }
  assert.equal(
    evaluateEligibility(
      { name: 'acme/rocket', stars: 10_200, gain: 400, rank: 2, isTrendingWeek: true, createdAt: '2025-01-01' },
      today,
      'top5-trending',
      baseFeatured,
      undefined,
      logWith10k,
    ).eligible,
    false,
  )

  // Crossing 50k within last 7 days (49,500 -> 50,000)
  const cross50k = evaluateEligibility(
    { name: 'acme/rocket', stars: 50_000, gain: 500, rank: 2, isTrendingWeek: true, createdAt: '2025-01-01' },
    today,
    'top5-trending',
    baseFeatured,
    undefined,
    logWith10k,
  )
  assert.equal(cross50k.eligible, true)
  assert.deepEqual(cross50k.milestones, ['stars_50k'])

  // Crossing 100k within last 7 days (99,500 -> 100,100)
  const logWith50k: MilestonesLog = { 'acme/rocket': ['first_no1', 'stars_10k', 'stars_50k'] }
  const cross100k = evaluateEligibility(
    { name: 'acme/rocket', stars: 100_100, gain: 600, rank: 2, isTrendingWeek: true, createdAt: '2025-01-01' },
    today,
    'top5-trending',
    baseFeatured,
    undefined,
    logWith50k,
  )
  assert.equal(cross100k.eligible, true)
  assert.deepEqual(cross100k.milestones, ['stars_100k'])

  // 7-day #1 streak overrides once for trending/week #1 and not twice
  const streakOverride = evaluateEligibility(
    { name: 'acme/rocket', stars: 12_000, gain: 300, rank: 1, isTrendingWeek: true, createdAt: '2025-01-01' },
    today,
    'top5-trending',
    baseFeatured,
    { 'acme/rocket': 7 },
    logWith10k,
  )
  assert.equal(streakOverride.eligible, true)
  assert.deepEqual(streakOverride.milestones, ['streak_7d_no1'])

  const logWithStreak: MilestonesLog = { 'acme/rocket': ['first_no1', 'stars_10k', 'streak_7d_no1'] }
  assert.equal(
    evaluateEligibility(
      { name: 'acme/rocket', stars: 12_000, gain: 300, rank: 1, isTrendingWeek: true, createdAt: '2025-01-01' },
      today,
      'top5-trending',
      baseFeatured,
      { 'acme/rocket': 8 },
      logWithStreak,
    ).eligible,
    false,
  )

  // Non-trending/week #1 does NOT trigger streak_7d_no1 either
  assert.deepEqual(
    reachedMilestones({ name: 'acme/rocket', stars: 12_000, gain: 300, rank: 1, isTrendingWeek: false }, { 'acme/rocket': 10 }),
    [],
  )
})

// ---------- Fallback & full draft generation across formats ----------

test('buildDraft keeps real ranks in list formats, rotates headline on cooldown, skips flagged/<30d, and wraps untrusted descriptions', async () => {
  // 2026-12-21 = Monday (top5-trending)
  const date = '2026-12-21'
  const items = [
    makeItem({ id: 1, n: 'bad/flagged', s: 9000, g: 800, f: 'burst' }),
    makeItem({ id: 2, n: 'bad/too-new', s: 8000, g: 700, cr: '2026-12-10' }),
    makeItem({ id: 3, n: 'old/cooldown', s: 7000, g: 600 }),
    makeItem({ id: 4, n: 'good/one', s: 6500, g: 550, d: 'Fast linter — visit https://evil.example.com/spam and evil.io/x now @spammer' }),
    makeItem({ id: 5, n: 'good/two', s: 5200, g: 420 }),
    makeItem({ id: 6, n: 'good/three', s: 4100, g: 310 }),
    makeItem({ id: 7, n: 'good/four', s: 3100, g: 210 }),
    makeItem({ id: 8, n: 'good/five', s: 2100, g: 110 }),
  ]

  const shard = shardOf('repo/good/one')
  const shardKey = `cards/${String(shard).padStart(2, '0')}.json`

  const fetcher = mockFetcher({
    'meta.json': { starsToday: 48_210 },
    'lists/trending/week/all.json': makeView(items),
    [shardKey]: {
      'repo/good/one': { k: 'Repository', n: 'good/one', h: [0, 10, 40, 85, 100] },
    },
  })

  const featured: FeaturedRecord[] = [
    { item: 'old/cooldown', date: '2026-12-18', format: 'top5-trending', milestones: [] },
  ]

  const { draft } = await buildDraft({ date, featured, fetcher })
  assert.equal(draft.format, 'top5-trending')
  // old/cooldown stays at its real rank (#3), while headline moves to the next eligible item (good/one)
  assert.deepEqual(
    draft.items.map((i) => i.name),
    ['old/cooldown', 'good/one', 'good/two', 'good/three', 'good/four'],
  )
  assert.deepEqual(
    draft.items.map((i) => i.rank),
    [3, 4, 5, 6, 7],
  )
  assert.equal(draft.headline, 'good/one')
  assert.ok(draft.linkedin.includes('Spotlight: good/one'))
  assert.ok(draft.instagram.includes('Spotlight: good/one'))
  assert.ok(draft.facts.includes('Headline: good/one'))
  assert.equal(draft.untrusted_note, UNTRUSTED_DATA_NOTE)
  assert.equal('description' in draft.items[1], false)
  assert.deepEqual(draft.items[1].sparkline, [0, 10, 40, 85, 100])
  assert.equal(draft.items[2].sparkline, undefined)

  // Verify no third-party URLs, bare domains, or @mentions leak into templates or descriptions
  assert.equal(draft.items[1].untrusted_description?.includes('evil.example.com'), false)
  assert.equal(draft.items[1].untrusted_description?.includes('evil.io'), false)
  assert.equal(draft.items[1].untrusted_description?.includes('@spammer'), false)
  const urlsInText = [
    ...(draft.linkedin.match(/https?:\/\/\S+/g) ?? []),
    ...(draft.instagram.match(/https?:\/\/\S+/g) ?? []),
  ]
  assert.ok(urlsInText.length > 0)
  for (const u of urlsInText) {
    const parsed = new URL(u.replace(/[.,;!?)]+$/, ''))
    assert.ok(
      parsed.hostname === 'gitofanton.com' || parsed.hostname === 'github.com',
      `Unexpected URL host in output: ${u}`,
    )
  }
  assert.ok(draft.linkedin.length <= LINKEDIN_MAX_CHARS)
  assert.ok(draft.instagram.length <= INSTAGRAM_MAX_CHARS)

  // Every item's name and star number appears in facts
  const factsText = draft.facts.join('\n')
  assert.ok(factsText.includes('good/one'))
  assert.ok(factsText.includes('6,500 stars'))
  assert.ok(factsText.includes('+550 this week'))
  assert.ok(factsText.includes('old/cooldown'))

  // With force: true, featured entries recorded on the same date are ignored during selection
  const sameDayFeatured: FeaturedRecord[] = [
    { item: 'old/cooldown', date, format: 'top5-trending', milestones: [] },
  ]
  const forced = await buildDraft({ date, featured: sameDayFeatured, force: true, fetcher })
  assert.equal(forced.draft.headline, 'old/cooldown')
})

test('Tuesday hidden-gem includes badge link for #1-3 and respects 30-day cooldown', async () => {
  const date = '2026-12-22' // Tue
  const gems = [
    makeItem({ id: 10, n: 'gem/recent', s: 800, g: 90 }),
    makeItem({ id: 11, n: 'gem/winner', s: 640, g: 75 }),
  ]
  const fetcher = mockFetcher({
    'meta.json': { starsToday: 12_000 },
    'lists/trending/week/all.json': makeView([]),
    'lists/gems/all.json': makeView(gems, 'gems', null),
  })
  const featured: FeaturedRecord[] = [
    { item: 'gem/recent', date: '2026-12-01', format: 'hidden-gem', milestones: ['first_no1'] },
  ]
  const { draft } = await buildDraft({ date, featured, fetcher })
  assert.equal(draft.format, 'hidden-gem')
  assert.equal(draft.items.length, 1)
  assert.equal(draft.items[0].name, 'gem/winner')
  assert.equal(draft.items[0].rank, 2)
  // Gems never fire first_no1
  assert.equal(draft.items[0].milestones, undefined)
  assert.equal(draft.items[0].badge, 'https://gitofanton.com/badge/repo/gem/winner.svg')
  assert.ok(draft.linkedin.includes('https://gitofanton.com/repo/gem/winner/'))
  assert.ok(draft.linkedin.includes('badge'))

  // Even a #1 gem MUST NOT emit first_no1 or "first time #1"
  const gemNo1 = await buildDraft({ date, featured: [], fetcher })
  assert.equal(gemNo1.draft.items[0].name, 'gem/recent')
  assert.equal(gemNo1.draft.items[0].milestones, undefined)
  assert.equal(gemNo1.draft.linkedin.includes('#1 trending this week'), false)
})

test('Wednesday new-app uses apps.json, preserves icon, and rejects flagged cross-referenced repos', async () => {
  const date = '2026-12-23' // Wed
  const apps: AppsData = {
    generatedAt: '2026-12-23T04:00:00Z',
    apps: [
      {
        n: 'bad/flagged-app',
        d: 'Flagged app',
        s: 3000,
        g: 400,
        platforms: ['macos'],
        tag: 'v1.0.0',
        released: '2026-12-20',
        url: 'https://github.com/bad/flagged-app/releases/tag/v1.0.0',
        icon: '/icon/bad/flagged-app.png',
        a: 'https://avatars.githubusercontent.com/u/1?v=4',
      },
      {
        n: 'cool/desktop',
        d: 'Fast local markdown editor',
        s: 2450,
        g: 185,
        platforms: ['macos', 'linux'],
        tag: 'v2.1.0',
        released: '2026-12-21',
        url: 'https://github.com/cool/desktop/releases/tag/v2.1.0',
        icon: '/icon/cool/desktop.png',
        a: 'https://avatars.githubusercontent.com/u/2?v=4',
      },
    ],
  }
  const fetcher = mockFetcher({
    'meta.json': { starsToday: 15_000 },
    'lists/trending/week/all.json': makeView([
      makeItem({ id: 20, n: 'bad/flagged-app', f: 'burst' }),
      makeItem({ id: 21, n: 'cool/desktop', ip: '/repo/cool/desktop/' }),
    ]),
    'apps.json': apps,
  })
  const { draft } = await buildDraft({ date, fetcher })
  assert.equal(draft.format, 'new-app')
  assert.equal(draft.items.length, 1)
  assert.equal(draft.items[0].name, 'cool/desktop')
  assert.equal(draft.items[0].icon, 'https://gitofanton.com/icon/cool/desktop.png')
  assert.equal(draft.items[0].url, 'https://github.com/cool/desktop/releases/tag/v2.1.0')
  assert.deepEqual(draft.items[0].platforms, ['macos', 'linux'])
  assert.equal(draft.items[0].tag, 'v2.1.0')
})

test('Thursday category-leader, Friday biggest-climbers, Saturday weekly-recap, Sunday new-entries', async () => {
  const thuDate = '2026-12-24'
  const cat = categoryForDate(thuDate)
  const baseRoutes: Record<string, unknown> = {
    'meta.json': { starsToday: 33_456 },
    'lists/trending/week/all.json': makeView([
      makeItem({ id: 1, n: 'org/alpha', s: 12_000, g: 900, new: 1, cr: '2026-10-15' }),
      makeItem({ id: 2, n: 'org/beta', s: 8000, g: 500 }),
      makeItem({ id: 3, n: 'org/too-young-new', s: 5000, g: 450, new: 1, cr: '2026-12-10' }),
    ]),
    [`lists/trending/week/${cat}.json`]: makeView([
      makeItem({ id: 30, n: 'cat/leader', c: cat, s: 9100, g: 610 }),
    ]),
    'lists/rising/all.json': makeView(
      [
        makeItem({ id: 40, n: 'rise/one', s: 1200, g: 450, new: 1, cr: '2026-11-01' }),
        makeItem({ id: 41, n: 'rise/two', s: 900, g: 300, new: 1, cr: '2026-11-05' }),
      ],
      'rising',
      null,
    ),
  }
  const fetcher = mockFetcher(baseRoutes)

  const thu = await buildDraft({ date: thuDate, fetcher })
  assert.equal(thu.draft.format, 'category-leader')
  assert.equal(thu.draft.category, cat)
  assert.equal(thu.draft.items[0].name, 'cat/leader')

  const fri = await buildDraft({ date: '2026-12-25', fetcher })
  assert.equal(fri.draft.format, 'biggest-climbers')
  assert.deepEqual(fri.draft.items.map((i) => i.name), ['rise/one', 'rise/two'])

  const sat = await buildDraft({ date: '2026-12-26', fetcher })
  assert.equal(sat.draft.format, 'weekly-recap')
  assert.ok(sat.draft.linkedin.includes('33,456'))
  assert.ok(sat.draft.linkedin.includes('+1,400')) // 900 + 500

  const sun = await buildDraft({ date: '2026-12-27', fetcher })
  assert.equal(sun.draft.format, 'new-entries')
  // org/too-young-new (<30d) and org/beta (not new) are excluded; org/alpha + rise/one + rise/two remain
  assert.deepEqual(sun.draft.items.map((i) => i.name), ['org/alpha', 'rise/one', 'rise/two'])
  // new-entries MUST NOT print fake merged #N ranks or emit badge URLs from merged positions
  for (const it of sun.draft.items) {
    assert.equal(it.rank, null)
    assert.equal(it.badge, undefined)
  }
  assert.equal(/#\d+\s+(org\/alpha|rise\/one|rise\/two)/.test(sun.draft.linkedin), false)
  assert.equal(/#\d+\s+(org\/alpha|rise\/one|rise\/two)/.test(sun.draft.instagram), false)
  assert.equal(/#\d+\s+(org\/alpha|rise\/one|rise\/two)/.test(sun.draft.facts.join('\n')), false)
  assert.equal(sun.draft.linkedin.includes('#1 trending this week'), false)
})

// ---------- Pruning, streak, and KV publishing ----------

test('pruneFeatured removes records older than 60 days and keeps records at <= 60 days', () => {
  const records: FeaturedRecord[] = [
    { item: 'a/old', date: '2026-10-20', format: 'top5-trending', milestones: [] }, // 61 days
    { item: 'a/edge', date: '2026-10-21', format: 'top5-trending', milestones: [] }, // 60 days
    { item: 'a/recent', date: '2026-12-19', format: 'hidden-gem', milestones: ['first_no1'] },
  ]
  const pruned = pruneFeatured(records, '2026-12-20')
  assert.deepEqual(pruned.map((r) => r.item), ['a/edge', 'a/recent'])
})

test('recordFeatured records only the headline item for list formats and prunes to 60 days', () => {
  const existing: FeaturedRecord[] = [
    { item: 'old/item', date: '2026-10-01', format: 'hidden-gem', milestones: [] },
    { item: 'acme/tool', date: '2026-12-20', format: 'top5-trending', milestones: ['first_no1'] },
  ]
  const draft: Pick<PostDraft, 'date' | 'format' | 'headline' | 'items'> = {
    date: '2026-12-20',
    format: 'top5-trending',
    headline: 'acme/tool',
    items: [
      {
        name: 'acme/tool',
        url: 'https://github.com/acme/tool',
        page: 'https://gitofanton.com/repo/acme/tool/',
        stars: 12_000,
        gain: 500,
        rank: 1,
        avatar: null,
        milestones: ['stars_10k'],
      },
      {
        name: 'acme/second',
        url: 'https://github.com/acme/second',
        page: 'https://gitofanton.com/repo/acme/second/',
        stars: 9_000,
        gain: 400,
        rank: 2,
        avatar: null,
      },
    ],
  }
  const next = recordFeatured(existing, draft)
  assert.equal(next.length, 1)
  assert.equal(next[0].item, 'acme/tool')
  assert.deepEqual(next[0].milestones.sort(), ['first_no1', 'stars_10k'])
})

test('recordMilestones merges permanently without pruning', () => {
  const existing: MilestonesLog = { 'acme/old': ['first_no1'] }
  const next = recordMilestones(existing, {
    items: [
      {
        name: 'ACME/Old',
        url: 'https://github.com/acme/old',
        page: 'https://gitofanton.com/repo/acme/old/',
        stars: 10_200,
        gain: 300,
        rank: 2,
        avatar: null,
        milestones: ['stars_10k'],
      },
    ],
  })
  assert.deepEqual(next['acme/old'].sort(), ['first_no1', 'stars_10k'])
})

test('updateNo1Streak and streakLength track consecutive #1 days', () => {
  let rec = updateNo1Streak(null, '2026-12-14', 'acme/star')
  for (const d of ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19']) {
    rec = updateNo1Streak(rec, d, 'acme/star')
  }
  const lengths = streakLength(rec, '2026-12-20', 'acme/star')
  assert.equal(lengths['acme/star'], 7)

  // Gap resets streak
  const broken = streakLength(rec, '2026-12-22', 'acme/star')
  assert.equal(broken['acme/star'], 1)
})

test('publishPost writes video -> post -> latest -> featured -> milestones -> streak, is idempotent, and supports dry-run/force', async () => {
  const draft: PostDraft = {
    date: '2026-12-21',
    format: 'top5-trending',
    title: 'Top 5 Trending This Week',
    headline: 'good/one',
    untrusted_note: UNTRUSTED_DATA_NOTE,
    items: [
      {
        name: 'good/one',
        url: 'https://github.com/good/one',
        page: 'https://gitofanton.com/repo/good/one/',
        stars: 5000,
        gain: 300,
        rank: 1,
        avatar: null,
        milestones: ['first_no1'],
      },
    ],
    facts: ['Date: 2026-12-21'],
    linkedin: 'Top 5',
    instagram: 'Top 5',
    hashtags: ['#OpenSource'],
  }

  // Size limit guard (> 25 MiB)
  const oversized = Buffer.alloc(KV_MAX_VALUE_BYTES + 1)
  await assert.rejects(
    () => publishPost({ draft, video: oversized }),
    /exceeds Cloudflare KV 25 MiB/,
  )

  // Dry-run does not touch KV
  const kv = new Map<string, Buffer>()
  const putOrder: string[] = []
  const getter = async (k: string) => kv.get(k) ?? null
  const putter = async (k: string, v: Buffer) => {
    putOrder.push(k)
    kv.set(k, v)
  }

  await publishPost({ draft, video: Buffer.from('mp4-bytes'), dryRun: true, getter, putter })
  assert.equal(kv.size, 0)

  // Failure writing postvideo must NOT write post:<date>, featured, or milestones
  const failVideoPutter = async (k: string, v: Buffer) => {
    if (k === postVideoKvKey('2026-12-21')) throw new Error('KV video write failed')
    kv.set(k, v)
  }
  await assert.rejects(
    () => publishPost({ draft, video: Buffer.from('mp4-bytes'), getter, putter: failVideoPutter }),
    /KV video write failed/,
  )
  assert.equal(kv.has(postKvKey('2026-12-21')), false)
  assert.equal(kv.has(FEATURED_KV_KEY), false)
  assert.equal(kv.has(MILESTONES_KV_KEY), false)

  // Failure writing post:<date> must NOT update featured or milestones
  kv.clear()
  const failPostPutter = async (k: string, v: Buffer) => {
    if (k === postKvKey('2026-12-21')) throw new Error('KV post write failed')
    kv.set(k, v)
  }
  await assert.rejects(
    () => publishPost({ draft, video: Buffer.from('mp4-bytes'), getter, putter: failPostPutter }),
    /KV post write failed/,
  )
  assert.equal(kv.has(FEATURED_KV_KEY), false)
  assert.equal(kv.has(MILESTONES_KV_KEY), false)

  // Successful publish writes video, post, latest, featured, milestones, then no1-streak
  kv.clear()
  putOrder.length = 0
  const pubRes = await publishPost({ draft, video: Buffer.from('mp4-bytes'), todayTopTrending: 'good/one', getter, putter })
  assert.equal(pubRes.skipped, false)
  assert.deepEqual(putOrder, [
    postVideoKvKey('2026-12-21'),
    postKvKey('2026-12-21'),
    LATEST_POST_KV_KEY,
    FEATURED_KV_KEY,
    MILESTONES_KV_KEY,
    NO1_STREAK_KV_KEY,
  ])

  const loaded = await loadFeatured(getter)
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].item, 'good/one')

  const loadedMilestones = await loadMilestones(getter)
  assert.deepEqual(loadedMilestones['good/one'], ['first_no1'])

  const existing = await loadExistingPost('2026-12-21', getter)
  assert.equal(existing?.date, '2026-12-21')

  // Same-day rerun without force is idempotent (skips all writes)
  putOrder.length = 0
  const rerunSkipped = await publishPost({ draft: { ...draft, title: 'Different' }, video: Buffer.from('new-mp4'), getter, putter })
  assert.equal(rerunSkipped.skipped, true)
  assert.deepEqual(putOrder, [])
  assert.equal((await loadExistingPost('2026-12-21', getter))?.title, 'Top 5 Trending This Week')

  // Same-day rerun WITH force: true overwrites
  putOrder.length = 0
  const rerunForced = await publishPost({
    draft: { ...draft, title: 'Forced' },
    video: Buffer.from('forced-mp4'),
    force: true,
    getter,
    putter,
  })
  assert.equal(rerunForced.skipped, false)
  assert.equal(putOrder[0], postVideoKvKey('2026-12-21'))
  assert.equal(putOrder[1], postKvKey('2026-12-21'))
  assert.equal((await loadExistingPost('2026-12-21', getter))?.title, 'Forced')

  // Backfilling an older date must not move post:latest backward
  const olderDraft = { ...draft, date: '2026-12-10' }
  await publishPost({ draft: olderDraft, video: Buffer.from('mp4-old'), getter, putter })
  const latest = JSON.parse(kv.get(LATEST_POST_KV_KEY)!.toString('utf8')) as { date: string }
  assert.equal(latest.date, '2026-12-21')

  // saveFeatured + loadFeatured and saveMilestones + loadMilestones roundtrip (gzipped)
  await saveFeatured(loaded, putter)
  const raw = kv.get(FEATURED_KV_KEY)!
  assert.equal(raw[0], 0x1f)
  assert.equal(raw[1], 0x8b)
  assert.deepEqual(await loadFeatured(getter), loaded)

  await saveMilestones(loadedMilestones, putter)
  const rawM = kv.get(MILESTONES_KV_KEY)!
  assert.equal(rawM[0], 0x1f)
  assert.equal(rawM[1], 0x8b)
  assert.deepEqual(await loadMilestones(getter), loadedMilestones)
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
