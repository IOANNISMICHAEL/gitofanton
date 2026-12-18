// The discover job's steps against the fake D1, with the other services mocked.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initWriteBudget, startStepReads, writeBudgetLeft } from '../src/cf.ts'
import { loadRules, makeCategoriser } from '../src/categorise.ts'
import { discoverSkills, importMcp, refreshDownloads, resolveRepos, runReadCap, type DiscoverState } from '../src/discover-run.ts'
import { runBackfill } from '../src/backfill.ts'
import { DISCOVER_DAILY_READ_CAP, DISCOVER_READ_CAP, LATER_STEPS_RESERVE_WRITES } from '../src/config.ts'
import { fetchWeeklyDownloads } from '../src/downloads.ts'
import { parseManifest } from '../src/skills.ts'
import { fakeD1 } from './d1-fake.ts'

const categorise = makeCategoriser(loadRules())
const now = new Date('2026-12-17T12:00:00Z')
const state = (mcp: Partial<DiscoverState['mcp']> = {}): DiscoverState => ({
  v: 1, d1: { day: '2026-12-17', written: 0 }, mcp: { cursor: null, crawlStartedAt: null, updatedSince: null, ...mcp },
})

/** A registry of `pages` pages with one server each; cursors are page numbers. */
const registry = (pages: number, asked: URLSearchParams[]) => (url: string) => {
  const q = new URL(url).searchParams
  asked.push(q)
  const n = Number(q.get('cursor') ?? 0)
  return Response.json({ servers: [{ server: { name: `io.x/s${n}` } }], metadata: { nextCursor: n + 1 < pages ? String(n + 1) : undefined } })
}

test('importMcp: an update too big for one run goes on from its cursor and then finishes', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  t.after(() => startStepReads(Infinity))
  const asked: URLSearchParams[] = []
  fake.other = registry(5, asked)
  fake.rowsRead = 2
  const s = state({ updatedSince: '2026-12-10T00:00:00.000Z' })

  startStepReads(6) // three pages
  await importMcp(s, categorise, now)
  assert.deepEqual(s.mcp, { cursor: '3', crawlStartedAt: now.toISOString(), updatedSince: '2026-12-10T00:00:00.000Z' })

  asked.length = 0
  startStepReads(6)
  await importMcp(s, categorise, new Date('2026-12-19T12:00:00Z'))
  assert.equal(asked[0].get('cursor'), '3')
  assert.equal(asked[0].get('updated_since'), '2026-12-10T00:00:00.000Z')
  // Counted from when the crawl started, not from when it finished.
  assert.deepEqual(s.mcp, { cursor: null, crawlStartedAt: null, updatedSince: '2026-12-16T12:00:00.000Z' })
  assert.equal(fake.db.prepare('SELECT COUNT(*) AS n FROM tools').get()!.n, 5)
})

test('importMcp: no budget for even the first page is not a finished import', async (t) => {
  const fake = fakeD1(t)
  t.after(() => initWriteBudget(0))
  initWriteBudget(99, 100)
  fake.other = registry(2, [])
  const s = state({ updatedSince: '2026-12-10T00:00:00.000Z' })
  await importMcp(s, categorise, now)
  assert.equal(s.mcp.updatedSince, '2026-12-10T00:00:00.000Z')
})

test('resolveRepos: a GitHub URL without a repo is stamped, so it leaves the queue', async (t) => {
  const { db } = fakeD1(t)
  initWriteBudget(0)
  db.exec(`INSERT INTO tools (id, type, slug, name, repo_url, status) VALUES (1, 'mcp', 'a', 'a', 'https://github.com/owner', 'active')`)
  await resolveRepos(categorise, now)
  assert.equal(db.prepare('SELECT repo_checked_at AS at FROM tools').get()!.at, now.toISOString())
})

test('downloads: network errors and HTML pages cost a package its number, not the run', async (t) => {
  const fake = fakeD1(t)
  const pkg = (id: number, name: string, reg: string) => ({ id, package: name, package_registry: reg })
  fake.other = (url) => {
    if (url.includes('/bad/')) throw new TypeError('fetch failed')
    if (url.includes('/html/')) return new Response('<html>502</html>')
    if (url.includes('pypistats')) return Response.json({ data: { last_week: 7 } })
    return url.includes('one') ? Response.json({ downloads: 3 }) : new Response('', { status: 503 })
  }
  const got = await fetchWeeklyDownloads([pkg(1, 'one', 'npm'), pkg(2, '@s/two', 'npm'), pkg(3, 'bad', 'pypi'), pkg(4, 'html', 'pypi'), pkg(5, 'ok', 'pypi')])
  assert.deepEqual(got, { rows: [[1, 3], [5, 7]], complete: true })
})

test('downloads: a service that is down is left alone after a few failures', async (t) => {
  const fake = fakeD1(t)
  let calls = 0
  fake.other = () => {
    calls++
    throw new TypeError('fetch failed')
  }
  const pkgs = Array.from({ length: 200 }, (_, i) => ({ id: i, package: `p${i}`, package_registry: 'pypi' }))
  assert.deepEqual(await fetchWeeklyDownloads(pkgs), { rows: [], complete: false })
  assert.equal(calls, 20) // 10 packages, one retry each
})

test('refreshDownloads: one slice a day', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  fake.db.exec(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 7)
    INSERT INTO tools (id, type, slug, name, package, package_registry, status) SELECT i, 'mcp', 's' || i, 'n', 'one', 'npm', 'active' FROM c`)
  fake.other = () => Response.json({ downloads: 3 })
  const s = state()
  await refreshDownloads(s, now)
  assert.equal(fake.db.prepare('SELECT COUNT(*) AS n FROM tool_downloads').get()!.n, 1)
  const queries = fake.queries.length
  await refreshDownloads(s, new Date('2026-12-17T21:00:00Z'))
  assert.equal(fake.queries.length, queries)
  await refreshDownloads(s, new Date('2026-12-18T03:00:00Z'))
  assert.equal(fake.db.prepare('SELECT COUNT(*) AS n FROM tool_downloads').get()!.n, 2)
})

test('parseManifest ignores anything that is not text', () => {
  assert.deepEqual(parseManifest('{"name":"a","description":"b"}'), { name: 'a', description: 'b' })
  for (const bad of ['{"name":5,"description":{"a":1}}', 'null', '[]', '"x"', '', '{']) assert.deepEqual(parseManifest(bad), { name: null, description: null }, bad)
})

const repo = (id: number, name: string) => ({
  id: `n${id}`, databaseId: id, nameWithOwner: name, description: null, primaryLanguage: null, repositoryTopics: { nodes: [] }, licenseInfo: null,
  homepageUrl: null, stargazerCount: 20 + id, forkCount: 0, createdAt: '2026-01-01T00:00:00Z', pushedAt: '2026-12-01T00:00:00Z', isFork: false, isArchived: false, owner: null,
})

test('discoverSkills: a broken manifest and a failing repo do not cost the other repos their scan', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  fake.other = (url) => {
    if (url.endsWith('/graphql')) {
      return Response.json({ data: { search: { repositoryCount: 2, nodes: [repo(1, 'o/good'), repo(2, 'o/fails')], pageInfo: { hasNextPage: false, endCursor: null } } } })
    }
    if (url.includes('/repos/o/fails/')) return new Response('{}', { status: 422 })
    if (url.includes('/repos/o/good/')) return Response.json({ truncated: false, tree: [{ type: 'blob', path: '.claude-plugin/plugin.json' }, { type: 'blob', path: `${'p'.repeat(500)}/SKILL.md` }] })
    return new Response('{"name":5}')
  }
  const s = state()
  await discoverSkills(s, categorise, now)
  assert.deepEqual(fake.db.prepare('SELECT type, name, repo_id FROM tools').all().map((r) => ({ ...r })), [{ type: 'plugin', name: 'good', repo_id: 1 }])
  assert.deepEqual(s.skills, { fullSweepAt: now.toISOString(), scanned: { 1: '2026-12-01T00:00:00Z' }, failed: { 2: now.toISOString() } })
})

test('discoverSkills: stopped by a cap before storing, the repos are scanned again next run', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  t.after(() => startStepReads(Infinity))
  fake.other = (url) => {
    if (url.endsWith('/graphql')) return Response.json({ data: { search: { repositoryCount: 1, nodes: [repo(1, 'o/good')], pageInfo: { hasNextPage: false, endCursor: null } } } })
    if (url.includes('/git/trees/')) return Response.json({ truncated: false, tree: [{ type: 'blob', path: 'SKILL.md' }] })
    return new Response('---\nname: x\n---')
  }
  const s = state()
  startStepReads(0)
  await assert.rejects(discoverSkills(s, categorise, now), /read cap/)
  assert.deepEqual(s.skills, { fullSweepAt: null, scanned: {}, failed: {} })
})

test('downloads: answers of an unexpected shape are skipped, not stored or fatal', async (t) => {
  const fake = fakeD1(t)
  fake.other = () => Response.json({ message: 'x', data: null })
  const pkgs = [{ id: 1, package: 'a', package_registry: 'npm' }, { id: 2, package: '@s/b', package_registry: 'npm' }, { id: 3, package: 'c', package_registry: 'pypi' }]
  assert.deepEqual(await fetchWeeklyDownloads(pkgs), { rows: [], complete: true })
})

test('refreshDownloads: a service that was down leaves the slice for the next run', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  fake.db.exec(`INSERT INTO tools (id, type, slug, name, package, package_registry, status) VALUES (7, 'mcp', 'a', 'n', 'one', 'npm', 'active'), (14, 'mcp', 'b', 'n', 'two', 'pypi', 'active')`)
  fake.other = (url) => {
    if (url.includes('pypistats')) throw new TypeError('fetch failed')
    return Response.json({ downloads: 3 })
  }
  const s = state()
  // 2026-12-17 is epoch day 20,804: slice 0, which holds ids 7 and 14
  await refreshDownloads(s, now)
  assert.equal(fake.db.prepare('SELECT COUNT(*) AS n FROM tool_downloads').get()!.n, 1)
  assert.equal(s.downloadsDay, undefined)
})

test('daily read cap: a run gets what is left of the day', () => {
  assert.equal(runReadCap(0), DISCOVER_READ_CAP)
  assert.equal(runReadCap(DISCOVER_DAILY_READ_CAP - 1000), 1000)
  assert.ok(runReadCap(DISCOVER_DAILY_READ_CAP + 5) <= 0)
})

test('resolveRepos: leaves the later steps their writes', async (t) => {
  const fake = fakeD1(t)
  t.after(() => initWriteBudget(0))
  fake.db.exec(`INSERT INTO tools (id, type, slug, name, repo_url, status) VALUES (1, 'mcp', 'a', 'a', 'https://github.com/owner', 'active')`)
  initWriteBudget(30_000 - LATER_STEPS_RESERVE_WRITES, 30_000)
  await resolveRepos(categorise, now)
  assert.equal(fake.queries.length, 0)
  initWriteBudget(30_000 - LATER_STEPS_RESERVE_WRITES - 10, 30_000)
  await resolveRepos(categorise, now) // 10 writes: room for two tools
  assert.match(fake.queries[0].sql, /LIMIT \?1/)
  assert.equal(fake.queries[0].params[0], 2)
  assert.ok(writeBudgetLeft() >= LATER_STEPS_RESERVE_WRITES - 10)
})

/** A GitHub that lists `repos` for every search; trees from `tree(name)`. */
const github = (repos: ReturnType<typeof repo>[], tree: (name: string) => Response) => (url: string) => {
  if (url.endsWith('/graphql')) return Response.json({ data: { search: { repositoryCount: repos.length, nodes: repos, pageInfo: { hasNextPage: false, endCursor: null } } } })
  const m = /\/repos\/(o\/[^/]+)\/git\/trees\//.exec(url)
  if (m) return tree(m[1])
  return new Response('---\nname: x\n---')
}

test('discoverSkills: repos that always fail drop behind, and the sweep is not marked done', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  // Five failing repos with the most stars, so they come first.
  const bad = [11, 12, 13, 14, 15].map((i) => repo(i, `o/bad${i}`))
  fake.other = github([...bad, repo(1, 'o/good')], (name) =>
    name.startsWith('o/bad') ? new Response('{}', { status: 422 }) : Response.json({ truncated: false, tree: [{ type: 'blob', path: 'SKILL.md' }] }))
  const s = state()
  await discoverSkills(s, categorise, now)
  assert.equal(fake.db.prepare('SELECT COUNT(*) AS n FROM tools').get()!.n, 0) // five failures in a row: stopped
  assert.equal(s.skills!.fullSweepAt, null)
  assert.deepEqual(Object.keys(s.skills!.failed!), ['11', '12', '13', '14', '15'])

  await discoverSkills(s, categorise, new Date('2026-12-18T12:00:00Z'))
  assert.equal(fake.db.prepare('SELECT COUNT(*) AS n FROM tools').get()!.n, 1)
  assert.equal(s.skills!.fullSweepAt, '2026-12-18T12:00:00.000Z')

  // A week later they are tried again.
  await discoverSkills(s, categorise, new Date('2026-12-26T12:00:00Z'))
  assert.deepEqual(Object.values(s.skills!.failed!), Array(5).fill('2026-12-26T12:00:00.000Z'))
})

test('backfill: a repo whose star list GitHub withholds is not marked done', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  const kv = new Map<string, Buffer>()
  const { gzipSync } = await import('node:zlib')
  kv.set('state', gzipSync(JSON.stringify({ v: 1, day: '2026-12-17', repos: { 1: ['n1', 0, 0, 0, 0, 0, 0], 2: ['n2', 0, 0, 0, 0, 0, 0] } })))
  fake.other = (url, init) => {
    if (url.startsWith('https://gitofanton.com/')) return Response.json({ items: [{ id: 1 }, { id: 2 }] })
    if (url.endsWith('/graphql')) {
      const id = JSON.parse(String(init!.body)).variables.id
      return id === 'n1'
        ? Response.json({ data: { node: { stargazers: null } }, errors: [{ type: 'FORBIDDEN', path: ['node', 'stargazers'], message: 'no' }] })
        : Response.json({ data: { node: { stargazers: { edges: [{ starredAt: '2026-12-10T01:00:00Z' }], pageInfo: { hasPreviousPage: false, startCursor: null } } } } })
    }
    return new Response('not found', { status: 404 })
  }
  // KV lives on the same Cloudflare API: answer it before the D1 fake does.
  const d1Fetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const m = /\/storage\/kv\/namespaces\/[^/]+\/values\/(.+)$/.exec(url)
    if (!m) return d1Fetch(url, init!)
    const key = decodeURIComponent(m[1])
    if (init?.method === 'PUT') return void kv.set(key, Buffer.from(init.body as Uint8Array)), new Response('{}')
    return kv.has(key) ? new Response(new Uint8Array(kv.get(key)!)) : new Response('', { status: 404 })
  })
  await runBackfill([], now)
  const { gunzipSync } = await import('node:zlib')
  assert.deepEqual(JSON.parse(gunzipSync(kv.get('backfill')!).toString()), { done: [2] })
})

test('discoverSkills: only failures in a row stop the scan', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  // bad, good, bad x4, good: never five in a row
  const ids = [20, 19, 18, 17, 16, 15, 14]
  const good = new Set([19, 14])
  fake.other = github(ids.map((i) => repo(i, `o/r${i}`)), (name) =>
    good.has(Number(name.slice(3))) ? Response.json({ truncated: false, tree: [{ type: 'blob', path: 'SKILL.md' }] }) : new Response('{}', { status: 422 }))
  const s = state()
  await discoverSkills(s, categorise, now)
  assert.equal(fake.db.prepare('SELECT COUNT(*) AS n FROM tools').get()!.n, 2)
})

test('importMcp: a cursor saved by the old code without a crawl start is not reused', async (t) => {
  const fake = fakeD1(t)
  initWriteBudget(0)
  const asked: URLSearchParams[] = []
  fake.other = registry(2, asked)
  await importMcp(state({ cursor: '1', updatedSince: '2026-12-10T00:00:00.000Z' }), categorise, now)
  assert.equal(asked[0].get('cursor'), null)
})

test('downloads: a count that is not a number is not stored', async (t) => {
  const fake = fakeD1(t)
  fake.other = () => Response.json({ downloads: 'many', data: { last_week: '7' } })
  const pkgs = [{ id: 1, package: 'a', package_registry: 'npm' }, { id: 2, package: '@s/b', package_registry: 'npm' }, { id: 3, package: 'c', package_registry: 'pypi' }]
  assert.deepEqual(await fetchWeeklyDownloads(pkgs), { rows: [], complete: true })
})
