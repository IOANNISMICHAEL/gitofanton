import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  assertCompareFresh,
  assertFresh,
  buildPicks,
  cleanReadme,
  findSimilarCandidates,
  mostlyLatin,
  pickCoverImage,
  publishCover,
  publishVideo,
  toCompareSpec,
  toSpec,
  hadVideo,
  validateCompareScript,
  validateScript,
  type Picks,
} from '../src/videos.ts'
import { comparePairKey, hadComparePair, pruneFeatured } from '../src/posts.ts'
import { musicVolume } from '../../video/src/repo.ts'

const DATE = '2026-12-22'
const README = `Arke is a free file manager. It handles 100,000 files. Copies 20,000 files in 22 s. Built since 1999, v3.5. ${'More text. '.repeat(80)}`
const HYPER_README = `HyperFrames is an open source AI video editor for Mac, Windows, Linux. ${'More text. '.repeat(80)}`
const picks: Picks = {
  date: DATE,
  generated_at: '',
  untrusted_note: '',
  picks: [
    {
      repo: 'Koimsurai/Arke', id: 7, stars: 22058, gain: 7388, language: 'Rust', category: 'productivity', topics: [], created: '2026-11-08',
      url: 'https://github.com/Koimsurai/Arke', page: 'https://gitofanton.com/repo/koimsurai/arke/',
      untrusted_description: 'A file explorer', untrusted_readme: README,
    },
    {
      repo: 'heygen-com/hyperframes', id: 8, stars: 111268, gain: 5344, language: 'TypeScript', category: 'ai', topics: [], created: '2026-10-01',
      url: 'https://github.com/heygen-com/hyperframes', page: 'https://gitofanton.com/repo/heygen-com/hyperframes/',
      untrusted_description: 'Open source video editor', untrusted_readme: HYPER_README,
    },
  ],
}
const sampleToScript = (file: string, closing?: string) => {
  const s = JSON.parse(readFileSync(new URL(`../../video/samples/${file}`, import.meta.url), 'utf8'))
  const scene = ({ title, caption, say }: Record<string, string>) => ({ title, caption, say })
  return {
    repo: s.name,
    tool: s.tool,
    tags: s.tags,
    hook: scene(s.hook),
    scenes: s.scenes.map(scene),
    ...(closing === undefined ? {} : { closing }),
  }
}
/** The approved Arke sample, in the shape the Copywriter sends. */
const approved = () => sampleToScript('arke.json', "It's free and open source.")
const check = (edit: (s: any) => void) => {
  const s = approved()
  edit(s)
  return validateScript(JSON.stringify(s), picks)
}

test('the approved samples pass and stats come from our data', () => {
  const { script, pick } = check(() => {})
  const spec = toSpec(script, pick, DATE, 1)
  assert.equal(spec.stars, 22058)
  assert.equal(spec.scenes[0].particle, 'Arke')
  assert.match(spec.outro.say, /^It's free and open source\. Find more at Git of Anton dot com\.$/)
  assert.throws(() => toSpec(script, pick, DATE, 3), /slot/)

  const hyper = validateScript(JSON.stringify(sampleToScript('hyperframes.json')), picks)
  assert.equal(hyper.script.tool, 'HyperFrames')
})

test('scripts that break the approved setup are rejected', () => {
  assert.throws(() => check((s) => (s.repo = 'evil/repo')), /one of the picks/)
  assert.throws(() => check((s) => (s.scenes[1].say = 'Beware, fake sites exist out there.')), /negative/)
  assert.throws(() => check((s) => (s.hook.caption = 'Get it at evil.com now')), /links/)
  assert.throws(() => check((s) => (s.hook.title = 'Fast‮')), /not allowed/)
  assert.throws(() => check((s) => (s.scenes[1].title = '99 seconds')), /not in the README/)
  assert.throws(() => check((s) => (s.scenes[1].caption = 'Over a million stars')), /stars/)
  assert.throws(() => check((s) => s.scenes.pop()), /exactly 3/)
  assert.throws(() => check((s) => (s.stars = 1)), /unknown field/)
  assert.throws(() => check((s) => (s.scenes[0].say = 'This is Arke, a file manager.')), /Meet/)
  assert.throws(() => validateScript('x'.repeat(7000), picks), /too long/)
})

test('numbersFromSource checks whole numbers across scenes, tags and closing', () => {
  // Whole numbers only: "99" must not match "1999", "5" must not match "3.5"
  assert.throws(() => check((s) => (s.scenes[1].title = '99 files')), /not in the README/)
  assert.throws(() => check((s) => (s.scenes[1].title = '5x faster')), /not in the README/)
  // Comma-grouped numbers and decimals match their whole values
  check((s) => (s.scenes[1].title = '20,000 files in 22 s'))
  check((s) => (s.scenes[1].title = '20000 files'))
  check((s) => (s.scenes[1].caption = 'Version 3.5 since 1999.'))
  // tags and closing are also checked
  assert.throws(() => check((s) => (s.tags = ['Windows 11'])), /tags\[0\].*not in the README/)
  check((s) => (s.tags = ['v3.5', 'open source']))
  assert.throws(() => check((s) => (s.closing = 'Trusted by 99 teams.')), /closing.*not in the README/)
  check((s) => (s.closing = 'Open source since 1999.'))
  // closing does not count towards the 45-95 word limit on hook + scenes
  check((s) => (s.closing = 'One two three four five six seven eight nine ten eleven twelve.'))
})

test('tool must match the repo name, description or README', () => {
  assert.throws(() => check((s) => (s.tool = 'OtherTool')), /tool.*does not match/)
  assert.throws(() => check((s) => (s.tool = '---')), /tool.*does not match/)
  // Matches case-insensitively and ignoring punctuation (e.g. "File-Explorer" matches "A file explorer")
  check((s) => (s.tool = 'File-Explorer'))
})

test('a repo never gets a second video, even after a rename or years later', () => {
  const arke = { repo: 'Koimsurai/Arke', id: 7 }
  const rec = (o = {}) => [{ item: 'koimsurai/arke', date: '2024-01-01', format: 'repo-video' as const, milestones: [], ...o }]
  assert.equal(hadVideo(arke, rec()), true)
  assert.equal(hadVideo(arke, rec({ item: 'old/name', id: 7 })), true)
  assert.equal(hadVideo(arke, rec({ item: 'old/name', id: 8 })), false)
  assert.equal(pruneFeatured(rec(), DATE).length, 1)
  assert.throws(() => assertFresh(arke, DATE, { repo: 'koimsurai/arke' }, []), /other video/)
  assert.throws(() => assertFresh(arke, DATE, null, rec()), /already had a video/)
  assertFresh(arke, DATE, null, rec({ date: DATE })) // re-render of the same day
})

test('buildPicks skips flagged, new, recent and non-tool repos', async () => {
  const it = (n: string, o = {}) => ({ n, id: [...n].reduce((h, c) => h * 31 + c.charCodeAt(0), 0), d: 'A tool', c: 'ai', l: 'Go', t: [], s: 100, g: 10, cr: '2026-01-01', ...o })
  const items = [it('a/flagged', { f: 'x' }), it('a/new', { cr: '2026-12-10' }), it('a/used'), it('a/awesome-list'), it('a/one'), it('a/two')]
  const fetcher = async (u: string | URL) =>
    String(u).includes('/lists/') ? Response.json({ items }) : new Response(README)
  const featured = [{ item: 'a/used', date: '2026-12-20', format: 'repo-video' as const, milestones: [] }]
  const p = await buildPicks({ date: DATE, featured, fetcher })
  assert.deepEqual(p.picks.map((x) => x.repo), ['a/one', 'a/two'])
})

function fakePng(width: number, totalBytes = 12_000): Buffer {
  const buf = Buffer.alloc(totalBytes)
  // PNG magic + IHDR chunk header + width (4 bytes BE at offset 16)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).copy(buf, 0)
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(600, 20)
  return buf
}

function fakeJpeg(totalBytes = 15_000): Buffer {
  const buf = Buffer.alloc(totalBytes)
  buf[0] = 0xff
  buf[1] = 0xd8
  buf[2] = 0xff
  buf[3] = 0xe0
  return buf
}

test('pickCoverImage skips badges, icons, tiny/narrow images, resolves relative URLs, and falls back to OpenGraph', async () => {
  const seen: string[] = []
  const goodPng = fakePng(1200, 16_000)
  const narrowPng = fakePng(200, 16_000)
  const smallPng = fakePng(1200, 4_000)
  const ogPng = fakePng(1200, 20_000)

  const readme = [
    '<img src="resources/icon.png" width="64" />',
    '![stars](https://img.shields.io/github/stars/acme/tool)',
    '![badgen](https://badgen.net/badge/license/MIT/blue)',
    '![badge](https://example.com/api/badge/status.png)',
    '![svg](docs/logo.svg)',
    '![stats](https://github-readme-stats.vercel.app/api?username=acme)',
    '![history](https://api.star-history.com/svg?repos=acme/tool)',
    '![contrib](https://contrib.rocks/image?repo=acme/tool)',
    '![insecure](http://example.com/shot.png)',
    '![too-small](docs/small.png)',
    '![too-narrow](docs/narrow.png)',
    '![hero](./docs/hero.png)',
  ].join('\n')

  const fetcher = async (u: string | URL) => {
    const url = String(u)
    seen.push(url)
    if (url.endsWith('/docs/small.png')) return new Response(new Uint8Array(smallPng))
    if (url.endsWith('/docs/narrow.png')) return new Response(new Uint8Array(narrowPng))
    if (url.endsWith('/docs/hero.png')) return new Response(new Uint8Array(goodPng))
    if (url.startsWith('https://opengraph.githubassets.com/1/')) return new Response(new Uint8Array(ogPng))
    return new Response('not found', { status: 404 })
  }

  const picked = await pickCoverImage('acme/tool', readme, { fetcher })
  assert.equal(picked.url, 'https://raw.githubusercontent.com/acme/tool/HEAD/docs/hero.png')
  assert.equal(picked.ext, 'png')
  assert.equal(picked.fallback, false)
  // Badges, svg, http, and width=64 icon were never even fetched
  assert.deepEqual(seen, [
    'https://raw.githubusercontent.com/acme/tool/HEAD/docs/small.png',
    'https://raw.githubusercontent.com/acme/tool/HEAD/docs/narrow.png',
    'https://raw.githubusercontent.com/acme/tool/HEAD/docs/hero.png',
  ])

  // Fallback to GitHub OpenGraph when README has only badges / no valid image
  const fb = await pickCoverImage('acme/tool', '![badge](https://shields.io/badge/a-b-green.svg)', { fetcher })
  assert.equal(fb.url, 'https://opengraph.githubassets.com/1/acme/tool')
  assert.equal(fb.fallback, true)
})

test('publishVideo writes the media before the entry, validates JPEG cover, and records the repo once', async () => {
  const store = new Map<string, Buffer>()
  const order: string[] = []
  const kv = {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: Buffer) => {
      order.push(k)
      store.set(k, v)
    },
  }
  const { script, pick } = check(() => {})
  const o = { spec: toSpec(script, pick, DATE, 2), video: Buffer.from('v'), sheet: Buffer.from('s'), cover: fakeJpeg(), page: pick.page }
  const post = await publishVideo(o, kv)
  assert.equal(post.cover, `https://gitofanton.com/media/posts/${DATE}-2-cover.jpg`)
  await publishVideo(o, kv)
  assert.deepEqual(order.slice(0, 5), [`postvideo:${DATE}-2`, `postsheet:${DATE}-2`, `postcover:${DATE}-2`, `post:${DATE}-2`, 'featured'])
  const { loadFeatured } = await import('../src/posts.ts')
  assert.equal((await loadFeatured(kv.get)).length, 1)
  await assert.rejects(publishVideo({ ...o, video: Buffer.alloc(0) }, kv), /empty/)
  await assert.rejects(publishVideo({ ...o, cover: Buffer.alloc(0) }, kv), /missing or not a JPEG/)
  await assert.rejects(publishVideo({ ...o, cover: fakePng(1200, 15_000) }, kv), /not a JPEG/)
  await assert.rejects(publishVideo({ ...o, cover: fakeJpeg(5_000) }, kv), /> 10 KB/)
  await assert.rejects(publishVideo({ ...o, cover: fakeJpeg(8 * 1024 * 1024) }, kv), /< 8 MB/)

  // publishCover updates postcover:<id> and adds cover to existing post:<id>
  const legacyId = `${DATE}-1`
  store.set(`post:${legacyId}`, Buffer.from(JSON.stringify({ id: legacyId, repo: 'acme/tool' })))
  const updated = await publishCover({ id: legacyId, cover: fakeJpeg() }, kv)
  assert.equal(updated.cover, `https://gitofanton.com/media/posts/${legacyId}-cover.jpg`)
  assert.ok(store.has(`postcover:${legacyId}`))
  await assert.rejects(publishCover({ id: '2026-12-25-1', cover: fakeJpeg() }, kv), /No post record/)
})

test('cleanReadme drops images, comments and tags; music ducks under the voice', () => {
  assert.equal(cleanReadme('<!-- hidden --><p>Hi ![x](y)</p>'), 'Hi')
  assert.equal(mostlyLatin('A fast tool (快速)'), true)
  assert.equal(mostlyLatin('快速、现代、信息丰富的 Windows 任务管理器'), false)
  const voice = [{ durationSec: 2 }, { durationSec: 2 }]
  assert.equal(musicVolume(30, voice), 0.22)
  assert.ok(musicVolume(74, voice) > 0.4)
})

test('compare helpers dedupe pairs symmetrically without blocking solo videos', () => {
  assert.equal(comparePairKey(['stablyai/Orca', 'pingdotgg/t3code']), 'pingdotgg/t3code|stablyai/orca')
  assert.equal(comparePairKey(['pingdotgg/t3code', 'stablyai/orca']), 'pingdotgg/t3code|stablyai/orca')
  const featured = [
    { item: 'pingdotgg/t3code|stablyai/orca', date: '2025-01-01', format: 'repo-compare', milestones: [] },
    { item: 'old/post', date: '2025-01-01', format: 'legacy', milestones: [] },
  ]
  const pruned = pruneFeatured(featured, DATE)
  assert.equal(pruned.length, 1)
  assert.equal(pruned[0].format, 'repo-compare')
  assert.equal(hadComparePair(['stablyai/orca', 'pingdotgg/t3code'], pruned), true)
  assert.equal(hadComparePair(['stablyai/orca', 'other/tool'], pruned), false)
  // Pair record does NOT block either repo from a future solo video.
  assert.equal(hadVideo({ repo: 'stablyai/orca', id: 10 }, pruned), false)
  assert.throws(() => assertCompareFresh(['stablyai/orca', 'pingdotgg/t3code'], DATE, pruned), /already had a video/)
})

test('findSimilarCandidates ranks same-category overlapping rivals and skips same owner / paired repos', () => {
  const mkItem = (n: string, id: number, c: string, t: string[], d: string, s: number) => ({
    n, id, c, t, d, s, g: 500, l: 'TypeScript', cr: '2026-01-01', f: null, ip: null,
  }) as any
  const target = { repo: 'pingdotgg/t3code', category: 'ai', topics: ['agent-orchestration', 'coding-agents'], untrusted_description: 'Desktop app for parallel coding agents' }
  const pool = [
    mkItem('pingdotgg/other', 1, 'ai', ['agent-orchestration', 'coding-agents'], 'Same owner', 9000),
    mkItem('stablyai/orca', 2, 'ai', ['agent-orchestration', 'coding-agents'], 'Parallel coding agents in terminal', 50000),
    mkItem('rival/paired', 3, 'ai', ['agent-orchestration', 'coding-agents'], 'Already paired', 40000),
    mkItem('other/db-tool', 4, 'devtools', ['agent-orchestration'], 'Wrong category', 80000),
    mkItem('someone/unrelated', 5, 'ai', ['image-gen'], 'Makes pictures', 70000),
    mkItem('third/agent-ui', 6, 'ai', ['coding-agents'], 'Orchestrate coding agents in desktop workspace', 15000),
  ]
  const featured = [{ item: 'pingdotgg/t3code|rival/paired', date: '2026-12-01', format: 'repo-compare', milestones: [] }]
  const out = findSimilarCandidates(target, pool, featured, DATE)
  assert.deepEqual(out.map((c) => c.item.n), ['stablyai/orca', 'third/agent-ui'])
  assert.deepEqual(out[0].sharedTopics, ['agent-orchestration', 'coding-agents'])
})

test('validateCompareScript enforces per-repo grounding and supports 2 or 3 repos', async () => {
  const comparePicks: Picks = {
    date: DATE,
    generated_at: '',
    untrusted_note: '',
    picks: [
      {
        repo: 'stablyai/orca', id: 101, stars: 201000, gain: 16000, language: 'TypeScript', category: 'ai',
        topics: ['agent-orchestration', 'claude-code'], created: '2026-03-17',
        url: 'https://github.com/stablyai/orca', page: 'https://gitofanton.com/repo/stablyai/orca/',
        untrusted_description: 'Orca runs 10 parallel agent tabs.', untrusted_readme: `Orca runs 10 coding agents in isolated worktrees. ${'Details. '.repeat(90)}`,
        similar: [
          {
            repo: 'pingdotgg/t3code', id: 102, stars: 110000, gain: 6900, language: 'TypeScript', category: 'ai',
            topics: ['agent-orchestration', 'agents'], created: '2026-02-01',
            url: 'https://github.com/pingdotgg/t3code', page: 'https://gitofanton.com/repo/pingdotgg/t3code/',
            untrusted_description: 'T3 Code is a minimal desktop GUI for agents.', untrusted_readme: `T3 Code orchestrates agents with 2 clicks in a clean GUI. ${'Details. '.repeat(90)}`,
            score: 8, sharedTopics: ['agent-orchestration'],
          },
          {
            repo: 'acme/agentdeck', id: 103, stars: 40000, gain: 3000, language: 'Rust', category: 'ai',
            topics: ['agent-orchestration'], created: '2026-04-01',
            url: 'https://github.com/acme/agentdeck', page: 'https://gitofanton.com/repo/acme/agentdeck/',
            untrusted_description: 'AgentDeck is a fast Rust CLI orchestrator.', untrusted_readme: `AgentDeck uses 1 single binary to launch agents. ${'Details. '.repeat(90)}`,
            score: 6, sharedTopics: ['agent-orchestration'],
          },
        ],
      },
    ],
  }

  const twoWay = {
    kind: 'compare',
    tags: ['AI agents', 'open source'],
    hook: { title: 'Orca vs T3Code', caption: 'Two ways to run coding agents.', say: 'Orca versus T Three Code: two ways to run A.I. coding agents side by side.' },
    items: [
      { repo: 'stablyai/orca', tool: 'Orca', pickIf: 'You want parallel worktrees.', caption: 'Runs 10 coding agents in isolated worktrees.', say: 'Pick Orca if you live in the terminal and want ten agents in isolated worktrees.' },
      { repo: 'pingdotgg/t3code', tool: 'T3Code', pickIf: 'You want a clean desktop GUI.', caption: 'Starts agents in 2 clicks with a minimal UI.', say: 'Pick T Three Code if you prefer a minimal desktop app with fewer moving parts.' },
    ],
    verdict: { title: 'Two workflows', caption: 'Terminal worktrees vs desktop simplicity.', say: 'Same goal, different workflows. One fits terminal power users, the other fits desktop focus.' },
    closing: 'Which one would you pick?',
  }
  const res2 = validateCompareScript(JSON.stringify(twoWay), comparePicks)
  const spec2 = toCompareSpec(res2.script, res2.resolved, DATE, 2)
  assert.equal(spec2.kind, 'compare')
  assert.equal(spec2.name, 'pingdotgg/t3code|stablyai/orca')
  assert.equal(spec2.tool, 'Orca vs T3Code')

  // Cross-README number leak rejected (number "10" is in Orca, NOT in T3Code!)
  const badCross = structuredClone(twoWay)
  badCross.items[1].caption = 'Runs 10 coding agents cleanly.'
  assert.throws(() => validateCompareScript(JSON.stringify(badCross), comparePicks), /not in the README/)

  // 3-way comparison supported
  const threeWay = {
    ...twoWay,
    hook: { title: 'Orca vs T3Code vs Deck', caption: 'Three ways to orchestrate agents.', say: 'Orca, T Three Code, or Agent Deck: three tools for running coding agents.' },
    items: [
      ...twoWay.items,
      { repo: 'acme/agentdeck', tool: 'AgentDeck', pickIf: 'You want one Rust binary.', caption: 'Uses 1 single binary to launch agents.', say: 'Or pick Agent Deck if you just want one tiny Rust binary.' },
    ],
  }
  const res3 = validateCompareScript(JSON.stringify(threeWay), comparePicks)
  const spec3 = toCompareSpec(res3.script, res3.resolved, DATE, 2)
  assert.equal(spec3.items.length, 3)

  // publishVideo writes repo-compare without blocking solo videos
  const store = new Map<string, Buffer>()
  const kv = { get: async (k: string) => store.get(k) ?? null, put: async (k: string, v: Buffer) => { store.set(k, v) } }
  const post = await publishVideo({ spec: spec2, video: Buffer.from('v'), sheet: Buffer.from('s'), cover: fakeJpeg(), page: comparePicks.picks[0].page }, kv)
  assert.equal(post.format, 'repo-compare')
  assert.equal(post.pair, 'pingdotgg/t3code|stablyai/orca')
  const { loadFeatured } = await import('../src/posts.ts')
  const saved = await loadFeatured(kv.get)
  assert.equal(saved.length, 1)
  assert.equal(hadVideo({ repo: 'stablyai/orca', id: 101 }, saved), false)
})

test('findSimilarCandidates ignores generic vendor/platform tags and URL tokens, and boosts solo-featured rivals', () => {
  const mkItem = (n: string, id: number, c: string, t: string[], d: string, s: number) => ({
    n, id, c, t, d, s, g: 500, l: 'TypeScript', cr: '2026-01-01', f: null, ip: null,
  }) as any
  const target = {
    repo: 'morluto/rea',
    category: 'ai',
    topics: ['anthropic', 'claude-code', 'mcp', 'dsh-plugin', 'simulation'],
    untrusted_description: 'Reverse engineer native binaries https://discord.gg/reatools',
  }
  const pool = [
    mkItem('bad/generic-tags', 1, 'ai', ['anthropic', 'claude-code', 'mcp', 'dsh-plugin', 'simulation'], 'Unrelated slides https://discord.gg/foo', 90000),
    mkItem('bad/url-only', 2, 'ai', ['ai'], 'Chat tool https://discord.gg/bar', 80000),
    mkItem('kalil0321/reverse-api-engineer', 3, 'ai', ['api'], 'Reverse engineer web apps into clean clients', 12000),
    mkItem('other/re-tool', 4, 'ai', ['api'], 'Reverse engineer binary apps', 12000),
  ]
  const featured = [{ item: 'kalil0321/reverse-api-engineer', id: 3, date: '2026-12-26', format: 'repo-video', milestones: [] }]
  const out = findSimilarCandidates(target, pool, featured, DATE)
  assert.deepEqual(out.map((c) => c.item.n), ['kalil0321/reverse-api-engineer', 'other/re-tool'])
})
