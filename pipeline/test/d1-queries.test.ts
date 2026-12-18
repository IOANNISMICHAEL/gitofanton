// The queries rewritten for phase 0 step 10, compared with the ones they replace on the same data.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { initWriteBudget } from '../src/cf.ts'
import { DOWNLOADS_INDEX_FLOOR } from '../src/config.ts'
import { readHistoryCached } from '../src/items.ts'
import { setRepoCategories, windowSums } from '../src/repos.ts'
import { latestDownloads, markRemoved, setToolCategories, setToolRepos, upsertTools, writeDownloads } from '../src/tools.ts'
import { addDays } from '../src/util.ts'
import { fakeD1, plan } from './d1-fake.ts'

const tempDir = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'goa-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const N = 2500 // more than two batches of 1,000

function seedTools(db: DatabaseSync) {
  db.exec(`WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${N + 50})
    INSERT INTO tools (id, type, slug, name, repo_id, status, category, changed_at)
    SELECT i, 'mcp', 's' || i, 'n' || i, CASE WHEN i % 3 THEN i END, 'active', CASE WHEN i % 2 THEN 'ai' ELSE 'data' END, 'old' FROM c;
    INSERT INTO repos (id, node_id, full_name, category) SELECT id, 'n', 'o/' || id, category FROM tools`)
}

/** What the old SQL leaves in the table, then rolled back so the new SQL starts from the same rows. */
function oldResult(db: DatabaseSync, sql: string, params: SQLInputValue[], select: string) {
  db.exec('BEGIN')
  db.prepare(sql).run(...params)
  const rows = db.prepare(select).all()
  db.exec('ROLLBACK')
  return rows
}

const assertNoCorrelatedScan = (db: DatabaseSync, q: { sql: string; params: SQLInputValue[] }) => {
  const p = plan(db, q)
  assert.ok(!p.some((l) => l.includes('CORRELATED')), p.join('\n'))
  assert.ok(p.some((l) => /^SEARCH \w+ USING INTEGER PRIMARY KEY/.test(l)), p.join('\n'))
}

test('setToolRepos: same rows as before, without scanning the batch once per tool', async (t) => {
  const { db, queries } = fakeD1(t)
  initWriteBudget(0)
  seedTools(db)
  // unchanged, changed, newly null and newly set repo ids
  const rows = Array.from({ length: N }, (_, i): [number, number | null] => [i + 1, i % 5 === 0 ? null : i % 7 === 0 ? 9000 + i : i + 1])
  const select = 'SELECT id, repo_id, repo_checked_at, changed_at FROM tools ORDER BY id'
  const expected = oldResult(db,
    `UPDATE tools SET repo_id = (SELECT value->>1 FROM json_each(?1) WHERE value->>0 = tools.id), repo_checked_at = ?2,
       changed_at = CASE WHEN repo_id IS NOT (SELECT value->>1 FROM json_each(?1) WHERE value->>0 = tools.id) THEN ?2 ELSE changed_at END
     WHERE id IN (SELECT value->>0 FROM json_each(?1))`, [JSON.stringify(rows), 'now'], select)
  await setToolRepos(rows, 'now')
  const got = db.prepare(select).all()
  assert.deepEqual(got, expected)
  assert.equal(queries.length, 3)
  assert.deepEqual(new Set(got.map((r) => r.changed_at)), new Set(['old', 'now']))
  assert.equal(got[N].repo_checked_at, null) // outside the batch
  assertNoCorrelatedScan(db, queries[0])
})

test('setToolCategories and setRepoCategories: same rows as before, same plan fix', async (t) => {
  const { db, queries } = fakeD1(t)
  initWriteBudget(0)
  seedTools(db)
  const rows = Array.from({ length: N }, (_, i): [number, string] => [i + 1, i % 3 ? 'ai' : 'security'])
  const json = JSON.stringify(rows)
  // changed_at is the time of the call: compare whether it moved
  const tools = `SELECT id, category, category_v, changed_at = 'old' AS kept FROM tools ORDER BY id`
  const repos = 'SELECT id, category, category_v FROM repos ORDER BY id'
  const expectedTools = oldResult(db,
    `UPDATE tools SET category = (SELECT value->>1 FROM json_each(?1) WHERE value->>0 = tools.id), category_v = ?2,
       changed_at = CASE WHEN category IS NOT (SELECT value->>1 FROM json_each(?1) WHERE value->>0 = tools.id) THEN ?3 ELSE changed_at END
     WHERE id IN (SELECT value->>0 FROM json_each(?1))`, [json, 7, 'now'], tools)
  const expectedRepos = oldResult(db,
    `UPDATE repos SET category = (SELECT value->>1 FROM json_each(?1) WHERE value->>0 = repos.id), category_v = ?2
     WHERE id IN (SELECT value->>0 FROM json_each(?1))`, [json, 7], repos)
  await setToolCategories(rows, 7)
  assertNoCorrelatedScan(db, queries.at(-1)!)
  await setRepoCategories(rows, 7)
  assertNoCorrelatedScan(db, queries.at(-1)!)
  assert.deepEqual(db.prepare(tools).all(), expectedTools)
  assert.deepEqual(db.prepare(repos).all(), expectedRepos)
})

test('latestDownloads: same result as before from the partial index, read once per UTC day', async (t) => {
  const { db, queries } = fakeD1(t)
  initWriteBudget(0)
  const dir = tempDir(t)
  const now = new Date('2026-12-30T12:00:00Z') // 21 days back: 2026-12-09
  db.exec(`INSERT INTO tool_downloads VALUES (1, '2026-10-12', 1), (1, '2026-12-14', 2), (1, '2026-12-28', 3),
    (2, '2026-12-28', 5), (2, '2026-12-21', 9), (3, '2026-12-07', 7), (4, '2026-12-21', 0)`)
  const old = db.prepare(`SELECT tool_id, downloads FROM tool_downloads d
    WHERE week = (SELECT MAX(week) FROM tool_downloads x WHERE x.tool_id = d.tool_id) AND week >= date(?1, '-21 days')`).all('2026-12-30')
  const got = await latestDownloads(now, dir)
  assert.deepEqual([...got].sort(), old.map((r) => [r.tool_id, r.downloads]).sort())
  assert.deepEqual([...got].sort(), [[1, 3], [2, 5], [4, 0]])
  assert.deepEqual(plan(db, queries[0]), ['SEARCH tool_downloads USING COVERING INDEX tool_downloads_recent (week>?)'])

  await writeDownloads([[2, '2026-12-28', 6]])
  queries.length = 0
  assert.equal((await latestDownloads(new Date('2026-12-30T23:00:00Z'), dir)).get(2), 5)
  assert.equal(queries.length, 0)
  assert.equal((await latestDownloads(new Date('2026-12-31T00:10:00Z'), dir)).get(2), 6)
})

test('the index and the query share one literal date', () => {
  const sql = readFileSync(new URL('../../migrations/0005_discover_indexes.sql', import.meta.url), 'utf8')
  assert.ok(sql.includes(`WHERE week >= '${DOWNLOADS_INDEX_FLOOR}'`))
})

test('writeDownloads: inserts, updates, and leaves equal rows alone', async (t) => {
  const { db } = fakeD1(t)
  initWriteBudget(0)
  await writeDownloads([[1, '2026-12-14', 5], [2, '2026-12-14', 6]])
  const changes = () => Number(db.prepare('SELECT total_changes() AS n').get()!.n)
  const before = changes()
  await writeDownloads([[1, '2026-12-14', 5], [2, '2026-12-14', 8]])
  assert.equal(changes() - before, 1)
  assert.deepEqual(db.prepare('SELECT downloads FROM tool_downloads ORDER BY tool_id').all().map((r) => r.downloads), [5, 8])
})

test('markRemoved: marks only missing items of the scanned repos, through its index', async (t) => {
  const { db, queries } = fakeD1(t)
  db.exec(`INSERT INTO tools (id, type, slug, name, repo_id, status) VALUES (1, 'skill', 'a', 'a', 10, 'active'), (2, 'skill', 'b', 'b', 10, 'active'),
    (3, 'plugin', 'c', 'c', 11, 'active'), (4, 'mcp', 'd', 'd', 10, 'active'), (5, 'skill', 'e', 'e', 12, 'active')`)
  await markRemoved([10, 11], ['a'])
  assert.deepEqual(db.prepare(`SELECT id FROM tools WHERE status = 'removed' ORDER BY id`).all().map((r) => r.id), [2, 3])
  assert.equal(plan(db, queries[0])[0], 'SEARCH tools USING INDEX tools_skill_repo (repo_id=?)')
})

test('windowSums: same sums and day count as before, in one scan', async (t) => {
  const { db, queries } = fakeD1(t)
  // 130 days of history (three bitmasks), backfilled days included, with gap days and late repos
  const last = '2027-01-25'
  const ins = db.prepare('INSERT INTO daily_stats VALUES (?, ?, ?, ?, ?, ?)')
  for (let n = 0; n < 130; n++) {
    if (n % 11 === 3) continue // a day nobody has
    for (let id = 1; id <= 8; id++) if ((n + id) % 3 && n < id * 20) ins.run(id, addDays(last, -n), n + id, id, n % 4, 2)
  }
  ins.run(1, addDays(last, 1), 99, 9, 9, 9) // after the window: ignored
  const args = [addDays(last, -29), addDays(last, -6), last] as const
  const oldRows = db.prepare(`SELECT repo_id AS id,
      SUM(CASE WHEN day >= ?2 THEN stars ELSE 0 END) AS s7, SUM(CASE WHEN day >= ?1 THEN stars ELSE 0 END) AS s30,
      SUM(CASE WHEN day >= ?2 THEN forks ELSE 0 END) AS f7, SUM(CASE WHEN day >= ?1 THEN forks ELSE 0 END) AS f30,
      SUM(CASE WHEN day >= ?2 THEN pushes + issues ELSE 0 END) AS a7, SUM(CASE WHEN day >= ?4 THEN stars ELSE 0 END) AS sAll
    FROM daily_stats WHERE day <= ?3 GROUP BY repo_id`).all(...args, '2026-10-17')
  const oldDays = db.prepare('SELECT COUNT(DISTINCT day) AS n FROM daily_stats WHERE day <= ?1').get(last)!.n
  const got = await windowSums(...args)
  assert.deepEqual(got.rows, oldRows.map((r) => ({ ...r })))
  assert.equal(got.historyDays, oldDays)
  assert.equal(queries.length, 1)
  assert.deepEqual(plan(db, queries[0]), ['SCAN daily_stats'])
})

test('history for item pages: same days as before; later runs of a day read only new repos', async (t) => {
  const { db, queries } = fakeD1(t)
  const dir = tempDir(t)
  db.exec(`INSERT INTO daily_stats (repo_id, day, stars) VALUES (1, '2026-12-16', 4), (1, '2026-12-14', 3), (2, '2026-12-15', 8),
    (2, '2026-09-17', 1), (3, '2026-12-15', 6)`)
  const first = await readHistoryCached(dir, [1, 2, 9], new Date('2026-12-17T01:00:00Z'))
  assert.deepEqual([...first], [[1, [['2026-12-14', 3], ['2026-12-16', 4]]], [2, [['2026-12-15', 8]]], [9, []]])
  const p = plan(db, queries[0])
  assert.ok(p[0].startsWith('SEARCH daily_stats USING PRIMARY KEY (repo_id=? AND day>?)') && !p.some((l) => l.includes('TEMP B-TREE')), p.join('\n'))

  const second = await readHistoryCached(dir, [1, 3, 9], new Date('2026-12-17T05:00:00Z'))
  assert.deepEqual(second.get(3), [['2026-12-15', 6]])
  assert.deepEqual(second.get(1), first.get(1))
  assert.equal(queries.length, 2)
  assert.equal(queries[1].params[0], '[3]')

  // A new day reads everything again; so does a damaged cache file.
  await readHistoryCached(dir, [1, 3], new Date('2026-12-18T01:00:00Z'))
  assert.equal(queries.at(-1)!.params[0], '[1,3]')
  writeFileSync(join(dir, 'history.v1.json.gz'), 'not gzip')
  await readHistoryCached(dir, [1, 3], new Date('2026-12-18T05:00:00Z'))
  assert.equal(queries.at(-1)!.params[0], '[1,3]')
})

test('the write guard counts every index a new skill touches', async (t) => {
  fakeD1(t)
  t.after(() => initWriteBudget(0))
  const row = (i: number) => ({ type: 'skill' as const, slug: `s${i}`, name: 'n', title: null, description: null, repoUrl: null, repoId: 1, path: 'SKILL.md',
    version: null, package: null, packageRegistry: null, remote: 0 as const, website: null, status: 'active', category: 'ai' as const, firstSeen: 'x', sourceUpdatedAt: null, hash: `h${i}` })
  // 10 new skills write 40 rows (measured in workerd): table, slug, changed_at, tools_skill_repo
  initWriteBudget(0, 39)
  await assert.rejects(upsertTools(Array.from({ length: 10 }, (_, i) => row(i))), /write guard/)
  initWriteBudget(0, 40)
  await upsertTools(Array.from({ length: 10 }, (_, i) => row(i)))
})
