import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runArchiveDiscovery, runSearchSeeds } from '../src/discover.ts'
import { searchPage } from '../src/github.ts'
import { emptyState } from '../src/state.ts'
import { optionalStep, step } from '../src/util.ts'

function rawRepo(id: number, fullName: string, repositoryTopics: unknown = { nodes: [{ topic: { name: 'ai' } }] }) {
  return {
    id: `R_${id}`,
    databaseId: id,
    nameWithOwner: fullName,
    description: 'desc',
    primaryLanguage: { name: 'TypeScript' },
    repositoryTopics,
    licenseInfo: { spdxId: 'MIT' },
    homepageUrl: null,
    stargazerCount: 250,
    forkCount: 10,
    createdAt: '2026-11-01T00:00:00Z',
    pushedAt: '2026-12-16T00:00:00Z',
    isFork: false,
    isArchived: false,
    owner: { avatarUrl: 'https://example.com/a.png' },
  }
}

async function withStubbedEnv(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fn: (logs: string[]) => Promise<void>,
) {
  const origFetch = globalThis.fetch
  const origSetTimeout = globalThis.setTimeout
  const origToken = process.env.GH_TOKEN
  const origLog = console.log
  const origError = console.error
  const logs: string[] = []

  process.env.GH_TOKEN = 'test-token'
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    handler(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, init)) as typeof fetch
  // graphql() retries 5xx with exponential backoff; fire timers immediately instead of changing production settings.
  globalThis.setTimeout = ((cb: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => {
    cb(...args)
    return 0 as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '))
  }
  console.error = () => {}

  try {
    await fn(logs)
  } finally {
    globalThis.fetch = origFetch
    globalThis.setTimeout = origSetTimeout
    if (origToken === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = origToken
    console.log = origLog
    console.error = origError
  }
}

test('persistent 502 in search-seeds logs warning, leaves seed.built false, and lets later steps run', async () => {
  await withStubbedEnv(
    () => new Response('<html>\n  Bad Gateway\n</html>', { status: 502 }),
    async (logs) => {
      const state = emptyState('2026-12-17')
      const found = await optionalStep('search-seeds', () => runSearchSeeds(state, '2026-12-17'), [])
      const after = await step('after-seeds', async () => 'continued')
      assert.deepEqual(found, [])
      assert.equal(state.seed.built, false)
      assert.equal(after, 'continued')
      const warnings = logs.filter((l) => l.startsWith('::warning::'))
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /^::warning::\[search-seeds\] .*502/)
      assert.ok(!warnings[0].includes('\n'))
    },
  )
})

test('search-seeds mid-run 502 returns earlier pages and keeps the failed task cursor queued', async () => {
  let calls = 0
  await withStubbedEnv(
    () => {
      calls++
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            data: {
              rateLimit: { cost: 1, remaining: 4999 },
              search: {
                nodes: [rawRepo(101, 'org/one'), rawRepo(102, 'org/two')],
                pageInfo: { hasNextPage: true, endCursor: 'cursor-page-1' },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ message: 'Bad Gateway' }), { status: 502 })
    },
    async (logs) => {
      const state = emptyState('2026-12-17')
      state.seed = {
        built: true,
        recentDay: '2026-12-17',
        queue: [
          { q: 'stars:>=5000 fork:false archived:false', after: null },
          { q: 'created:2026-12-01..2026-12-17 stars:>=50 fork:false archived:false', after: null },
        ],
      }
      const found = await optionalStep('search-seeds', () => runSearchSeeds(state, '2026-12-17'), [])
      assert.deepEqual(found.map((r) => r.id), [101, 102])
      assert.deepEqual(state.seed.queue, [
        { q: 'stars:>=5000 fork:false archived:false', after: 'cursor-page-1' },
        { q: 'created:2026-12-01..2026-12-17 stars:>=50 fork:false archived:false', after: null },
      ])
      const warnings = logs.filter((l) => l.startsWith('::warning::'))
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /^::warning::\[search-seeds\] .*502/)
    },
  )
})

test('502 in archive-discovery is non-fatal and adds nothing to state.rejected', async () => {
  await withStubbedEnv(
    () => new Response('Bad Gateway', { status: 502 }),
    async (logs) => {
      const state = emptyState('2026-12-17')
      const activity = { '77': [4, 1, 0, 0] as [number, number, number, number] }
      const names = new Map([[77, 'org/candidate']])
      const kept = await optionalStep('archive-discovery', () => runArchiveDiscovery(state, activity, names, 20800), [])
      assert.deepEqual(kept, [])
      assert.deepEqual(state.rejected, {})
      const warnings = logs.filter((l) => l.startsWith('::warning::'))
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /^::warning::\[archive-discovery\] .*502/)
    },
  )
})

test('searchPage and toMeta tolerate null search nodes, null topic nodes, null topic, and null repositoryTopics', async () => {
  await withStubbedEnv(
    () =>
      new Response(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4999 },
            search: {
              nodes: [
                null,
                {},
                rawRepo(201, 'org/mixed-topics', {
                  nodes: [null, { topic: null }, { topic: { name: 'agents' } }, { topic: { name: 'mcp' } }],
                }),
                rawRepo(202, 'org/no-topics', null),
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    async () => {
      const { repos, next } = await searchPage('stars:>=100', null)
      assert.equal(next, null)
      assert.deepEqual(
        repos.map((r) => ({ id: r.id, topics: r.topics })),
        [
          { id: 201, topics: ['agents', 'mcp'] },
          { id: 202, topics: [] },
        ],
      )
    },
  )
})
