// Phase 2 tests: permanent URL stability across rank changes, redirects + chain flattening,
// packed long-tail shards, search/list linking to all items, sitemap index + per-type sitemaps,
// staged inclusion rule, size/validity, and IndexNow sitemapindex expansion.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { historyReadBudget, readHistoryCached, selectHistoryRepoIds, selectPages, type PageData } from '../src/items.ts'
import { assignUrls, emptyUrlRegistry, loadUrlRegistry, resolveUrlSeed, sameBase } from '../src/urls.ts'
import { ReadCapError } from '../src/cf.ts'
import { PAGE_SHARDS, pageShardOf, writePageShards, type PageShard } from '../src/pages-pack.ts'
import {
  SITEMAP_INCLUDE_RULE,
  SITEMAP_MAX_URLS,
  buildListSitemapUrls,
  isSitemapEligible,
  itemLastmod,
  writeSitemaps,
} from '../src/sitemaps.ts'
import { INDEXNOW_BATCH, INDEXNOW_DAILY_CAP, readSitemapUrls, submitBatches, toSubmit } from '../src/indexnow.ts'
import { searchRows } from '../src/search.ts'
import type { Scored } from '../src/score.ts'
import type { ToolRead } from '../src/tools.ts'

const repo = (id: number, stars: number, week: number, fullName = `org/repo-${id}`, description: string | null = `Repo ${id}`): Scored => ({
  id,
  fullName,
  description,
  language: 'TypeScript',
  topics: ['ai'],
  avatarUrl: null,
  createdAt: '2026-01-01T00:00:00Z',
  pushedAt: '2026-12-18T00:00:00Z',
  category: 'ai',
  stars,
  gain: { today: 1, week, month: week * 2, all: week * 3 },
  forks: { today: 0, week: 1, month: 2, all: 10 },
  activity7: 5,
  isFork: false,
  isArchived: false,
  hidden: false,
  flag: null,
})

const tool = (id: number, over: Partial<ToolRead>): ToolRead => ({
  id,
  type: 'skill',
  slug: `skill:t-${id}`,
  name: `tool-${id}`,
  title: `Tool ${id}`,
  description: `Desc ${id}`,
  repo_id: null,
  repo_url: null,
  website: 'https://example.com',
  package: null,
  package_registry: null,
  remote: 0,
  path: null,
  category: 'ai',
  first_seen: '2026-11-01T00:00:00Z',
  changed_at: null,
  status: 'active',
  ...over,
})

const page = (over: Partial<PageData> & Pick<PageData, 'p' | 'k' | 'n'>): PageData => ({
  d: 'A real project description',
  c: 'ai',
  repo: 'org/repo',
  u: 'https://github.com/org/repo',
  s: 100,
  g: { today: 1, week: 5, month: 10, all: 20 },
  f: 10,
  l: 'TypeScript',
  lic: 'MIT',
  home: null,
  t: [],
  a: null,
  cr: '2026-01-01',
  pu: '2026-12-15',
  seen: null,
  arch: 0,
  flag: null,
  dl: null,
  pk: null,
  reg: null,
  rm: 0,
  path: null,
  hist: [],
  gaps: [],
  same: [],
  similar: [],
  ...over,
})

test('URL stability: clashing items keep identical URLs after ranks invert', () => {
  // Two skills with the same name in the same repo; initially id 10 has fewer stars than id 20 (via different repos)
  // or two agents without repos with the same name.
  const a1 = tool(10, { type: 'agent', title: 'Helper', repo_id: 1 })
  const a2 = tool(20, { type: 'agent', title: 'Helper', repo_id: 1 })
  const r1 = repo(1, 500, 10)

  const run1 = selectPages([r1], new Map(), [a1, a2], new Map(), 10, emptyUrlRegistry())
  const url10Run1 = run1.toolPath.get(10)
  const url20Run1 = run1.toolPath.get(20)
  assert.equal(url10Run1, 'agent/org/repo-1')
  assert.equal(url20Run1, 'agent/org/repo-1-2')

  // Now invert their download counts (and input order) so id 20 outranks id 10.
  const downloads = new Map<number, number>([[20, 999_999], [10, 1]])
  const run2 = selectPages([r1], new Map(), [a2, a1], downloads, 10, run1.registry)
  assert.equal(run2.toolPath.get(10), url10Run1)
  assert.equal(run2.toolPath.get(20), url20Run1)
  assert.equal(run2.urlsChanged, false)
  assert.deepEqual(run2.registry.redirects, {})

  // Even without a persisted registry, deterministic (kind, id) ordering assigns the exact same URLs.
  const runFresh = selectPages([r1], new Map(), [a2, a1], downloads, 10, emptyUrlRegistry())
  assert.equal(runFresh.toolPath.get(10), url10Run1)
  assert.equal(runFresh.toolPath.get(20), url20Run1)
})

test('URL redirects: rename records 301, flattens chains, and avoids loops', () => {
  assert.equal(sameBase('skill/a/b/x-2', 'skill/a/b/x'), true)
  assert.equal(sameBase('skill/a/b/x-foo', 'skill/a/b/x'), false)

  const r1 = assignUrls([{ key: 'repo:1', kind: 'repo', id: 1, base: 'repo/old/app' }], emptyUrlRegistry())
  assert.equal(r1.paths.get('repo:1'), 'repo/old/app')

  const r2 = assignUrls([{ key: 'repo:1', kind: 'repo', id: 1, base: 'repo/mid/app' }], r1.registry)
  assert.equal(r2.paths.get('repo:1'), 'repo/mid/app')
  assert.equal(r2.registry.redirects['repo/old/app'], 'repo/mid/app')

  const r3 = assignUrls([{ key: 'repo:1', kind: 'repo', id: 1, base: 'repo/final/app' }], r2.registry)
  assert.equal(r3.paths.get('repo:1'), 'repo/final/app')
  // Both old and mid point directly to final (no 2-hop chain).
  assert.equal(r3.registry.redirects['repo/old/app'], 'repo/final/app')
  assert.equal(r3.registry.redirects['repo/mid/app'], 'repo/final/app')

  // Renaming back to repo/old/app removes the redirect so there is no redirect loop.
  const r4 = assignUrls([{ key: 'repo:1', kind: 'repo', id: 1, base: 'repo/old/app' }], r3.registry)
  assert.equal(r4.paths.get('repo:1'), 'repo/old/app')
  assert.equal(r4.registry.redirects['repo/old/app'], undefined)
  assert.equal(r4.registry.redirects['repo/final/app'], 'repo/old/app')
})

test('search and lists receive item page URLs for both static and long-tail items', () => {
  const repos = [repo(1, 5000, 100), repo(2, 100, 1), repo(3, 80, 0)]
  const sel = selectPages(repos, new Map(), [], new Map(), 1)
  assert.equal(sel.picked.length, 1)
  assert.equal(sel.longTail.length, 2)
  const paths = { repo: (id: number) => sel.repoPath.get(id), tool: (id: number) => sel.toolPath.get(id) }
  const rows = searchRows(repos, [], new Map(), paths)
  assert.equal(rows.length, 3)
  assert.ok(rows.every((r) => r[4].startsWith('/repo/') && r[4].endsWith('/')))
})

test('writePageShards packs long-tail pages and redirects into PAGE_SHARDS files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'goa-pack-'))
  try {
    const p1 = page({ p: 'repo/a/one', k: 'repo', n: 'a/one' })
    const p2 = page({ p: 'mcp/b/two', k: 'mcp', n: 'two', repo: null })
    const res = writePageShards(dir, [p1, p2], { 'repo/old/one': 'repo/a/one', 'repo/a/one': 'repo/wrong/target' }, '2026-12-20T00:00:00.000Z')
    assert.equal(res.shards, PAGE_SHARDS)
    assert.equal(res.longTail, 2)
    assert.equal(res.redirects, 1) // live item 'repo/a/one' wins over stale redirect

    const shard1 = JSON.parse(readFileSync(join(dir, 'data', 'pages', `${String(pageShardOf('repo/a/one')).padStart(4, '0')}.json`), 'utf8')) as PageShard
    assert.equal(shard1.g, '2026-12-20T00:00:00.000Z')
    assert.deepEqual(shard1.e['repo/a/one'], p1)

    const shardRedir = JSON.parse(readFileSync(join(dir, 'data', 'pages', `${String(pageShardOf('repo/old/one')).padStart(4, '0')}.json`), 'utf8')) as PageShard
    assert.deepEqual(shardRedir.e['repo/old/one'], { to: 'repo/a/one' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sitemaps: staged inclusion rule, per-type files, <= 50k cap, real lastmod, and IndexNow expansion', () => {
  assert.equal(SITEMAP_INCLUDE_RULE, 'repo_and_description')
  assert.equal(SITEMAP_MAX_URLS, 50_000)
  assert.equal(isSitemapEligible({ repo: 'a/b', d: 'hello' }), true)
  assert.equal(isSitemapEligible({ repo: null, d: 'hello' }), false)
  assert.equal(isSitemapEligible({ repo: 'a/b', d: null }), false)
  assert.equal(isSitemapEligible({ repo: 'a/b', d: '   ' }), false)
  assert.equal(isSitemapEligible({ repo: null, d: null }, 'all'), true)

  assert.equal(itemLastmod({ ch: '2026-12-19T12:00:00.000Z', pu: '2026-12-01', seen: '2026-11-01' }, '2026-12-20T00:00:00.000Z'), '2026-12-19T12:00:00.000Z')
  assert.equal(itemLastmod({ pu: '2026-12-14', seen: '2026-11-01' }, '2026-12-20T00:00:00.000Z'), '2026-12-14T00:00:00.000Z')
  assert.equal(itemLastmod({ pu: null, seen: '2026-11-05' }, '2026-12-20T00:00:00.000Z'), '2026-11-05T00:00:00.000Z')

  const dir = mkdtempSync(join(tmpdir(), 'goa-sitemaps-'))
  try {
    const pages: PageData[] = [
      page({ p: 'repo/a/r1', k: 'repo', n: 'a/r1', ch: '2026-12-19T01:00:00.000Z' }),
      page({ p: 'repo/a/r2', k: 'repo', n: 'a/r2', pu: '2026-12-10' }),
      page({ p: 'repo/a/r3', k: 'repo', n: 'a/r3', pu: '2026-12-11' }),
      page({ p: 'repo/a/no-desc', k: 'repo', n: 'a/no-desc', d: null }),
      page({ p: 'mcp/a/m1', k: 'mcp', n: 'm1', repo: 'a/m1', d: 'MCP server' }),
      page({ p: 'mcp/a/no-repo', k: 'mcp', n: 'm2', repo: null, d: 'Hosted only' }),
      page({ p: 'skill/a/r1/s1', k: 'skill', n: 's1', repo: 'a/r1', d: 'Skill' }),
      page({ p: 'agent/a/ag1', k: 'agent', n: 'ag1', repo: 'a/ag1', d: 'Agent' }),
      page({ p: 'plugin/a/pl1/p1', k: 'plugin', n: 'p1', repo: 'a/pl1', d: 'Plugin' }),
    ]

    // Use maxUrls=2 to verify multi-file chunking (repos has 3 eligible -> repos-1.xml + repos-2.xml).
    const out = writeSitemaps(dir, pages, { 'lists/trending/today/all.json': '2026-12-19T05:00:00.000Z' }, '2026-12-20T00:00:00.000Z', { maxUrls: 2 })
    const indexXml = readFileSync(join(dir, 'sitemap.xml'), 'utf8')
    assert.match(indexXml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<sitemapindex /)
    assert.match(indexXml, /<loc>https:\/\/gitofanton\.com\/sitemaps\/repos-1\.xml<\/loc>/)
    assert.match(indexXml, /<loc>https:\/\/gitofanton\.com\/sitemaps\/repos-2\.xml<\/loc>/)
    assert.match(indexXml, /<loc>https:\/\/gitofanton\.com\/sitemaps\/mcp-1\.xml<\/loc>/)
    assert.match(indexXml, /<loc>https:\/\/gitofanton\.com\/sitemaps\/skills-1\.xml<\/loc>/)
    assert.match(indexXml, /<loc>https:\/\/gitofanton\.com\/sitemaps\/agents-1\.xml<\/loc>/)

    const repos1 = readFileSync(join(dir, 'sitemaps', 'repos-1.xml'), 'utf8')
    const repos2 = readFileSync(join(dir, 'sitemaps', 'repos-2.xml'), 'utf8')
    assert.equal([...repos1.matchAll(/<url>/g)].length, 2)
    assert.equal([...repos2.matchAll(/<url>/g)].length, 1)
    assert.doesNotMatch(repos1 + repos2, /no-desc/)

    const mcpXml = readFileSync(join(dir, 'sitemaps', 'mcp-1.xml'), 'utf8')
    assert.match(mcpXml, /mcp\/a\/m1\//)
    assert.doesNotMatch(mcpXml, /no-repo/)

    // Static pages with no tracked change omit <lastmod> instead of stamping generatedAt (M2).
    const listsUrls = buildListSitemapUrls({ 'lists/trending/today/all.json': '2026-12-19T05:00:00.000Z' })
    const homeEntry = listsUrls.find((u) => u.loc === 'https://gitofanton.com/')
    const aboutEntry = listsUrls.find((u) => u.loc === 'https://gitofanton.com/about/')
    assert.equal(homeEntry?.lastmod, '2026-12-19T05:00:00.000Z')
    assert.equal(aboutEntry?.lastmod, undefined)

    // IndexNow expands the sitemapindex into all child page URLs.
    const expanded = readSitemapUrls(join(dir, 'sitemap.xml'))
    assert.ok(expanded.includes('https://gitofanton.com/repo/a/r1/'))
    assert.ok(expanded.includes('https://gitofanton.com/repo/a/r3/'))
    assert.ok(expanded.includes('https://gitofanton.com/mcp/a/m1/'))
    assert.ok(expanded.includes('https://gitofanton.com/plugin/a/pl1/p1/'))
    assert.ok(!expanded.includes('https://gitofanton.com/repo/a/no-desc/'))
    assert.ok(!expanded.some((u) => u.endsWith('.xml')))
    assert.ok(out.totalUrls > 0)

    // Path traversal inside a malicious sitemapindex is ignored.
    const evil = join(dir, 'evil.xml')
    writeFileSync(evil, '<sitemapindex><sitemap><loc>https://gitofanton.com/../../etc/passwd</loc></sitemap></sitemapindex>')
    assert.deepEqual(readSitemapUrls(evil), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('C1: loadUrlRegistry throws on KV read failure and returns null only when key is absent', async () => {
  const missing = await loadUrlRegistry(async () => null)
  assert.equal(missing, null)

  await assert.rejects(
    () => loadUrlRegistry(async () => { throw new Error('KV get urls failed (503)') }),
    /KV get urls failed \(503\)/,
  )
})

test('C2: first run seeded from rank-ordered live pages preserves every live URL verbatim', () => {
  // Previously deployed top-10k had id 20 ranked higher than id 10 (and long-tail id 5 was not in top-10k).
  // Under old rank-ordered rules: id 20 owned "agent/org/repo-1", id 10 owned "agent/org/repo-1-2".
  const r1 = repo(1, 500, 10)
  const a5 = tool(5, { type: 'agent', title: 'Helper 5', path: 'agents/5', repo_id: 1 })
  const a10 = tool(10, { type: 'agent', title: 'Helper 10', path: 'agents/10', repo_id: 1 })
  const a20 = tool(20, { type: 'agent', title: 'Helper 20', path: 'agents/20', repo_id: 1 })

  const livePages = [
    { p: 'repo/org/repo-1', k: 'repo' as const, n: 'org/repo-1', repo: 'org/repo-1' },
    { p: 'agent/org/repo-1', k: 'agent' as const, n: 'Helper 20', repo: 'org/repo-1', path: 'agents/20', pk: null },
    { p: 'agent/org/repo-1-2', k: 'agent' as const, n: 'Helper 10', repo: 'org/repo-1', path: 'agents/10', pk: null },
  ]

  // First run with null KV registry seeded from livePages: live URLs stay identical, no redirects,
  // and lower-id long-tail item (id 5) gets the next free suffix (-3) without stealing live URLs.
  const firstRun = selectPages([r1], new Map(), [a5, a10, a20], new Map([[20, 1000], [10, 500]]), 3, null, livePages)
  assert.equal(firstRun.repoPath.get(1), 'repo/org/repo-1')
  assert.equal(firstRun.toolPath.get(20), 'agent/org/repo-1')
  assert.equal(firstRun.toolPath.get(10), 'agent/org/repo-1-2')
  assert.equal(firstRun.toolPath.get(5), 'agent/org/repo-1-3')
  assert.deepEqual(firstRun.registry.redirects, {})
})

test('M1: redirect sources are reserved against -N suffix allocations', () => {
  const reg = {
    v: 1 as const,
    items: { 'skill:1': 'skill/org/r/foo', 'skill:2': 'skill/org/r/bar' },
    redirects: { 'skill/org/r/foo-2': 'skill/org/r/bar' },
  }
  const res = assignUrls(
    [
      { key: 'skill:1', kind: 'skill', id: 1, base: 'skill/org/r/foo' },
      { key: 'skill:2', kind: 'skill', id: 2, base: 'skill/org/r/bar' },
      { key: 'skill:3', kind: 'skill', id: 3, base: 'skill/org/r/foo' },
    ],
    reg,
  )
  // skill:3 clashes with skill/org/r/foo and must skip redirect source skill/org/r/foo-2 -> takes -3.
  assert.equal(res.paths.get('skill:3'), 'skill/org/r/foo-3')
  assert.equal(res.registry.redirects['skill/org/r/foo-2'], 'skill/org/r/bar')
})

test('I1: history selection filters long-tail by sitemap eligibility and stops cleanly on ReadCapError', async () => {
  const rTop = repo(1, 5000, 100, 'org/top', null) // picked -> always gets history
  const rEligible = repo(2, 100, 5, 'org/eligible', 'Has description') // long-tail eligible with gain > 0
  const rNoDesc = repo(3, 90, 5, 'org/nodesc', null) // long-tail ineligible -> skipped
  const rNoGain = { ...repo(4, 80, 0, 'org/nogain', 'Has description'), gain: { today: 0, week: 0, month: 0, all: 0 } }

  const sel = selectPages([rTop, rEligible, rNoDesc, rNoGain], new Map(), [], new Map(), 1)
  const ids = selectHistoryRepoIds(sel)
  assert.deepEqual(ids, [1, 2])

  // Verify ReadCapError stops fetching further chunks without failing and caches [] for remaining repos.
  const dir = mkdtempSync(join(tmpdir(), 'goa-hist-'))
  try {
    let calls = 0
    const fakeQuery = (async (_sql: string, params: unknown[]) => {
      calls++
      if (calls === 2) throw new ReadCapError('step cap hit')
      const chunkIds = JSON.parse(String(params[0])) as number[]
      return { results: chunkIds.map((id) => ({ repo_id: id, day: '2026-12-19', stars: 7 })), meta: {} }
    }) as never
    const many = Array.from({ length: 600 }, (_, i) => i + 1)
    const hist = await readHistoryCached(dir, many, new Date('2026-12-20T00:00:00Z'), new Set(), { query: fakeQuery })
    assert.equal(calls, 2)
    assert.deepEqual(hist.get(1), [['2026-12-19', 7]])
    assert.deepEqual(hist.get(550), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('I5: IndexNow caps daily fresh URLs newest-first and preserves per-batch progress on failure', async () => {
  assert.equal(INDEXNOW_BATCH, 500)
  assert.equal(INDEXNOW_DAILY_CAP, 5_000)

  const entries = [
    { loc: 'https://gitofanton.com/repo/a/old/', lastmod: '2026-12-01T00:00:00.000Z' },
    { loc: 'https://gitofanton.com/repo/a/newest/', lastmod: '2026-12-20T00:00:00.000Z' },
    { loc: 'https://gitofanton.com/repo/a/mid/', lastmod: '2026-12-10T00:00:00.000Z' },
  ]
  const batch1 = toSubmit(entries, null, '2026-12-20', 2)
  assert.deepEqual(batch1, [
    'https://gitofanton.com/repo/a/newest/',
    'https://gitofanton.com/repo/a/mid/',
  ])

  // Respects sentToday on subsequent runs of the same UTC day.
  const sameDay = toSubmit(entries, { day: '2026-12-20', sent: batch1, sentToday: 2 }, '2026-12-20', 2)
  assert.deepEqual(sameDay, [])

  // Per-batch progress: batch 1 succeeds, batch 2 fails -> batch 1 URLs stay accepted.
  let call = 0
  const res = await submitBatches(
    ['https://gitofanton.com/1', 'https://gitofanton.com/2', 'https://gitofanton.com/3', 'https://gitofanton.com/4'],
    async () => (++call === 1 ? { ok: true, status: 200 } : { ok: false, status: 429, detail: 'rate limit' }),
    2,
  )
  assert.deepEqual(res.accepted, ['https://gitofanton.com/1', 'https://gitofanton.com/2'])
  assert.equal(res.failedStatus, 429)
})

test('N1/N5: null KV registry with no seed pages fails unless ALLOW_EMPTY_URL_SEED=1; loadUrlRegistry checks buf === null', async () => {
  // N1: missing KV registry + no seed pages throws by default so save-urls is skipped and today's URLs stay intact.
  assert.throws(() => resolveUrlSeed(null, [], false), /ALLOW_EMPTY_URL_SEED=1/)
  // Explicit ALLOW_EMPTY_URL_SEED=1 allows a true first deploy.
  assert.deepEqual(resolveUrlSeed(null, [], true), [])
  // Non-empty seed pages succeed without the env flag.
  const seed = [{ p: 'repo/a/b', k: 'repo' as const, n: 'a/b' }]
  assert.deepEqual(resolveUrlSeed(null, seed, false), seed)
  // Existing KV registry never requires seed pages.
  assert.deepEqual(resolveUrlSeed(emptyUrlRegistry(), [], false), [])

  // N5: loadUrlRegistry only treats strict `null` as missing (not empty string / undefined).
  assert.equal(await loadUrlRegistry(async () => null), null)
  await assert.rejects(() => loadUrlRegistry((async () => undefined) as never))
})

test('N2: per-UTC-day history read counter bounds reads to min(cap, left today) across cache misses', async () => {
  assert.equal(historyReadBudget(0, 1000), 1000)
  assert.equal(historyReadBudget(700, 1000), 300)
  assert.equal(historyReadBudget(1200, 1000), 0)

  const dir1 = mkdtempSync(join(tmpdir(), 'goa-hist-day1-'))
  const dir2 = mkdtempSync(join(tmpdir(), 'goa-hist-day2-'))
  try {
    const many = Array.from({ length: 1200 }, (_, i) => i + 1) // 3 chunks of 500/500/200
    let queries = 0
    const fakeQuery = (async (_sql: string, params: unknown[]) => {
      queries++
      const chunkIds = JSON.parse(String(params[0])) as number[]
      return {
        results: chunkIds.map((id) => ({ repo_id: id, day: '2026-12-19', stars: 3 })),
        meta: { rows_read: chunkIds.length },
      }
    }) as never

    // Run 1: cap = 800, alreadyReadToday = 0 -> chunk 1 reads 500, chunk 2 reads 500 (total 1000 >= 800), stops before chunk 3.
    let readToday = 0
    await readHistoryCached(dir1, many, new Date('2026-12-20T00:00:00Z'), new Set(), {
      query: fakeQuery,
      readCap: 800,
      alreadyReadToday: readToday,
      onRowsRead: (n) => { readToday += n },
    })
    assert.equal(queries, 2)
    assert.equal(readToday, 1000)

    // Run 2 on a COLD/EMPTY pipeline cache directory (dir2) with alreadyReadToday=1000 >= cap 800 -> 0 D1 queries!
    let queriesRun2 = 0
    const hist2 = await readHistoryCached(dir2, many, new Date('2026-12-20T04:00:00Z'), new Set(), {
      query: (async () => { queriesRun2++; return { results: [], meta: { rows_read: 0 } } }) as never,
      readCap: 800,
      alreadyReadToday: readToday,
    })
    assert.equal(queriesRun2, 0)
    assert.deepEqual(hist2.get(1), [])

    // Run 3 on a cold cache when only 400 rows were read earlier today (cap 800 -> 400 left): reads only 1 chunk (500 >= 400) and stops.
    let queriesRun3 = 0
    await readHistoryCached(dir2, many, new Date('2026-12-21T00:00:00Z'), new Set(), {
      query: (async (_sql: string, params: unknown[]) => {
        queriesRun3++
        const chunkIds = JSON.parse(String(params[0])) as number[]
        return { results: [], meta: { rows_read: chunkIds.length } }
      }) as never,
      readCap: 800,
      alreadyReadToday: 400,
    })
    assert.equal(queriesRun3, 1)
  } finally {
    rmSync(dir1, { recursive: true, force: true })
    rmSync(dir2, { recursive: true, force: true })
  }
})

test('sitemap rule: repos under 30 days old or flagged are left out', () => {
  const now = Date.parse('2026-12-20T00:00:00Z')
  const base = { repo: 'a/b', d: 'A tool' }
  assert.equal(isSitemapEligible({ ...base, cr: '2026-10-01T00:00:00Z', flag: null }, 'repo_and_description', now), true)
  assert.equal(isSitemapEligible({ ...base, cr: '2026-12-14T00:00:00Z', flag: null }, 'repo_and_description', now), false)
  assert.equal(isSitemapEligible({ ...base, cr: '2026-10-01T00:00:00Z', flag: 'burst' }, 'repo_and_description', now), false)
  assert.equal(isSitemapEligible({ ...base, cr: null, flag: null }, 'repo_and_description', now), true)
  assert.equal(isSitemapEligible({ ...base, cr: '2026-12-14T00:00:00Z', flag: 'burst' }, 'all', now), true)
})
