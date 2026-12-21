// Phase 5: apps pipeline (platform mapping, icon probes, candidate filters, daily cache, sitemap gate).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  APPS_BATCH_SIZE,
  DIR_ICON_PROBES,
  buildAppsPayload,
  classifyAsset,
  detectPlatforms,
  isSafeIconPath,
  parseAppNode,
  pickIconFromProbes,
  pickIconPath,
  planIconProbes,
  selectAppCandidates,
  writeApps,
  type AppsData,
  type RepoAppInfo,
} from '../src/apps.ts'
import { graphqlStats } from '../src/github.ts'
import type { Scored } from '../src/score.ts'
import { buildListSitemapUrls } from '../src/sitemaps.ts'
import { optionalStep } from '../src/util.ts'

function repo(over: Partial<Scored> = {}): Scored {
  return {
    id: 1,
    fullName: 'acme/app',
    description: 'An open-source app',
    language: 'TypeScript',
    topics: ['desktop'],
    avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4',
    createdAt: '2025-01-01T00:00:00Z',
    pushedAt: '2026-12-19T00:00:00Z',
    category: 'devtools',
    stars: 500,
    gain: { today: 10, week: 80, month: 200, all: 500 },
    forks: { today: 1, week: 5, month: 15, all: 30 },
    activity7: 10,
    isFork: false,
    isArchived: false,
    hidden: false,
    flag: null,
    ...over,
  }
}

// ---------- asset -> platform table ----------

test('classifyAsset maps installer extensions and platform-named archives', () => {
  const cases: [string, string | null][] = [
    // Android
    ['MyApp-v2.1.0-arm64-v8a.apk', 'android'],
    ['MyApp-universal.APK', 'android'],
    ['MyApp-release.aab', 'android'],
    // iOS
    ['MyApp-1.2.3.ipa', 'ios'],
    // macOS
    ['MyApp-1.0.0-arm64.dmg', 'macos'],
    ['MyApp-1.0.0-universal.pkg', 'macos'],
    ['MyApp-1.0.0-macos-arm64.zip', 'macos'],
    ['MyApp-1.0.0-darwin-x64.tar.gz', 'macos'],
    ['MyApp-aarch64-apple-darwin.tar.xz', 'macos'],
    ['MyApp_osx_x64.zip', 'macos'],
    ['MyApp-mac-arm64.zip', 'macos'],
    // Windows
    ['MyApp-Setup-1.0.0.exe', 'windows'],
    ['MyApp-1.0.0-x64.msi', 'windows'],
    ['MyApp-1.0.0.msix', 'windows'],
    ['MyApp-1.0.0-windows-x64.zip', 'windows'],
    ['MyApp-1.0.0-win64.zip', 'windows'],
    ['MyApp-x86_64-pc-windows-msvc.zip', 'windows'],
    ['MyApp_win_x64.7z', 'windows'],
    // Linux
    ['MyApp-1.0.0-x86_64.AppImage', 'linux'],
    ['app-latest.AppImage', 'linux'],
    ['foo-latest.dmg', 'macos'],
    ['myapp_1.0.0_amd64.deb', 'linux'],
    ['myapp-1.0.0-1.x86_64.rpm', 'linux'],
    ['org.example.MyApp.flatpak', 'linux'],
    ['myapp_1.0.0_amd64.snap', 'linux'],
    ['myapp-1.0.0-x86_64.pkg.tar.zst', 'linux'],
    ['myapp-1.0.0-linux-x86_64.tar.gz', 'linux'],
    ['myapp-x86_64-unknown-linux-musl.tar.xz', 'linux'],
    // Ignored: checksums, signatures, blockmaps, updaters, debug symbols, sources, ambiguous archives
    ['SHA256SUMS', null],
    ['checksums.txt', null],
    ['MyApp-1.0.0.dmg.sha256', null],
    ['MyApp-1.0.0.exe.sha512', null],
    ['MyApp-1.0.0.apk.md5', null],
    ['MyApp-1.0.0.dmg.sig', null],
    ['MyApp-1.0.0.apk.asc', null],
    ['MyApp-1.0.0.AppImage.minisig', null],
    ['MyApp-1.0.0.dmg.blockmap', null],
    ['MyApp-1.0.0.exe.blockmap', null],
    ['latest-mac.yml', null],
    ['latest-linux.yml', null],
    ['RELEASES', null],
    ['MyApp-1.0.0-src.tar.gz', null],
    ['MyApp-source.zip', null],
    ['myapp-1.0.0-1.src.rpm', null],
    ['MyApp-1.0.0-linux-source.tar.gz', null],
    ['MyApp-macos.dSYM.zip', null],
    ['MyApp-windows.pdb', null],
    ['MyApp-linux-debuginfo.tar.gz', null],
    ['MyApp-1.0.0.zip', null],
    ['release-2026.tar.gz', null],
    ['emacs-30.1.tar.gz', null], // "mac" inside "emacs" must not match macOS
    ['sbom.spdx.json', null],
    // Rejected non-apps: browser extensions, shaders, debug/docs/sdk/man/headers/completions/FreeBSD
    ['gpui-shaders-macos-metal.tar.gz', null],
    ['app-shader-windows-x64.zip', null],
    ['github-chinese-1.9.0-safari-macos.zip', null],
    ['myext-1.0.0-chrome-macos.zip', null],
    ['myext-1.0.0-firefox-linux.tar.gz', null],
    ['myext-1.0.0-edge-windows.zip', null],
    ['tool-browser-ext-macos.zip', null],
    ['tool-extension-windows.zip', null],
    ['solidcraft-0.68.0-windows-x64.pdb.zip', null],
    ['luxir-0.1.0-linux-x86_64-v2-debug.tar.gz', null],
    ['photocraft-0.24.6-windows-x64-symbols.zip', null],
    ['libfoo-headers-linux-x64.tar.gz', null],
    ['libfoo-sdk-macos-arm64.tar.gz', null],
    ['foo-man-linux.tar.gz', null],
    ['foo-docs-macos.zip', null],
    ['foo-completions-linux.tar.gz', null],
    ['photocraft-0.24.6-freebsd-aarch64.pkg', null],
    ['RELEASES-osx-x64', null],
  ]

  for (const [name, expected] of cases) {
    assert.equal(classifyAsset(name), expected, `classifyAsset(${JSON.stringify(name)})`)
  }
})

test('detectPlatforms handles >30 release assets without losing trailing macOS/Windows installers', () => {
  const linuxAssets = Array.from({ length: 40 }, (_, i) => `craft-anything-0.7.0-linux-part${i}.deb`)
  const platforms = detectPlatforms([
    'craft-anything-0.7.0-freebsd-aarch64.pkg',
    'SHA256SUMS.txt',
    ...linuxAssets,
    'craft-anything-0.7.0-macos-universal.dmg',
    'craft-anything-0.7.0-windows-x64.msi',
  ])
  assert.deepEqual(platforms, ['macos', 'windows', 'linux'])
})

test('detectPlatforms classifies cross-platform raw CLI releases with extensionless Unix binaries', () => {
  // BitterSecurity/Decepticon pattern
  assert.deepEqual(
    detectPlatforms([
      'decepticon-windows-amd64.exe',
      'decepticon-windows-arm64.exe',
      'decepticon-darwin-arm64',
      'decepticon-darwin-amd64',
      'decepticon-linux-arm64',
      'decepticon-linux-amd64',
      'checksums.txt',
    ]),
    ['macos', 'windows', 'linux'],
  )
  // hindsightai/hindsight pattern
  assert.deepEqual(
    detectPlatforms([
      'hindsight_api-1.4.0-py3-none-any.whl',
      'hindsight-windows-amd64.exe',
      'hindsight-darwin-arm64',
      'hindsight-darwin-amd64',
      'hindsight-linux-arm64',
      'hindsight-linux-amd64',
    ]),
    ['macos', 'windows', 'linux'],
  )
  // Rust triple pattern
  assert.deepEqual(
    detectPlatforms([
      'rustxng-v1.2.0-x86_64-pc-windows-msvc.exe',
      'rustxng-v1.2.0-aarch64-apple-darwin',
      'rustxng-v1.2.0-x86_64-unknown-linux-gnu',
    ]),
    ['macos', 'windows', 'linux'],
  )
  // Extensionless Squirrel manifest must not trigger macOS even alongside a Windows .exe
  assert.deepEqual(detectPlatforms(['Meitou-Setup.exe', 'RELEASES-osx-x64']), ['windows'])
  // Pure non-app releases with no definitive binary stay rejected
  assert.deepEqual(detectPlatforms(['gpui-shaders-macos-metal.tar.gz', 'gpui-shaders-macos-metal.tar.gz.sha256']), [])
  assert.deepEqual(detectPlatforms(['github-chinese-1.9.0-safari-macos.zip', 'github-chinese-1.9.0-chrome.crx']), [])
  assert.deepEqual(detectPlatforms(['notes-darwin-arm64', 'notes-linux-amd64']), [])
})

test('detectPlatforms deduplicates and returns canonical platform order', () => {
  const platforms = detectPlatforms([
    'app-linux-x64.AppImage',
    'app-1.0.dmg',
    'app-1.0.dmg.blockmap',
    'app-1.0.apk',
    'app-1.0.apk.sha256',
    'app-1.0-arm64.dmg',
    'app-1.0-setup.exe',
  ])
  assert.deepEqual(platforms, ['android', 'macos', 'windows', 'linux'])
})

// ---------- icon probe parsing ----------

test('pickIconPath prefers known PNG probes, then root and .github/assets trees, and never returns SVG', () => {
  assert.equal(
    pickIconPath({ i0: { oid: 'aaa' }, i1: { oid: 'bbb' } }),
    'fastlane/metadata/android/en-US/images/icon.png',
  )
  assert.equal(
    pickIconPath({ i1: { oid: 'bbb' }, i3: { oid: 'ccc' } }),
    'icon.png',
  )
  assert.equal(
    pickIconPath({ i2: { oid: 'ddd' } }),
    'assets/icon.png',
  )
  // SVG-only repo falls back to null (Images binding rejects SVG with error 9412).
  assert.equal(
    pickIconPath({
      i5: { oid: 'svg-oid' },
      root: { entries: [{ name: 'logo.svg', type: 'blob' }, { name: 'README.md', type: 'blob' }] },
    }),
    null,
  )
  // Root tree picks *icon* PNG over *logo* PNG and ignores banners/directories.
  assert.equal(
    pickIconPath({
      root: {
        entries: [
          { name: 'icon-dir', type: 'tree' },
          { name: 'logo-banner.png', type: 'blob' },
          { name: 'project-logo.png', type: 'blob' },
          { name: 'app-icon.png', type: 'blob' },
        ],
      },
    }),
    'app-icon.png',
  )
  // Falls back to .github/assets tree PNGs.
  assert.equal(
    pickIconPath({
      ghAssets: {
        entries: [
          { name: 'logo-dark.svg', type: 'blob' },
          { name: 'logo.png', type: 'blob' },
        ],
      },
    }),
    '.github/assets/logo.png',
  )
})

test('isSafeIconPath rejects traversal, absolute paths, and non-raster extensions', () => {
  assert.equal(isSafeIconPath('assets/icon.png'), true)
  assert.equal(isSafeIconPath('fastlane/metadata/android/en-US/images/icon.png'), true)
  assert.equal(isSafeIconPath('../secret.png'), false)
  assert.equal(isSafeIconPath('/icon.png'), false)
  assert.equal(isSafeIconPath('logo.svg'), false)
  assert.equal(isSafeIconPath('favicon.ico'), false)
  assert.equal(isSafeIconPath('assets/icon.png?raw=1'), false)
})

test('planIconProbes targets only existing top-level directories and stays worker-safe', () => {
  const probes = planIconProbes([
    { name: 'src', type: 'tree' },
    { name: 'src-tauri', type: 'tree' },
    { name: 'docs', type: 'tree' },
    { name: 'assets', type: 'blob' }, // file named "assets" is not a directory
  ])
  const paths = probes.map((p) => p.path)
  assert.ok(paths.includes('src-tauri/icons'))
  assert.ok(paths.includes('docs/images'))
  assert.equal(paths.includes('assets'), false)
  assert.equal(paths.includes('android/app/src/main/res/mipmap-xxxhdpi'), false)

  // Every configured probe path must be compatible with worker/src/icon.ts segment limits.
  for (const specs of Object.values(DIR_ICON_PROBES)) {
    for (const spec of specs) {
      const segs = spec.path.split('/')
      assert.ok(segs.length <= 7, `probe dir too deep for worker: ${spec.path}`)
      if (spec.kind === 'blob') {
        assert.equal(isSafeIconPath(spec.path), true, `unsafe blob probe: ${spec.path}`)
      }
    }
  }
})

test('pickIconFromProbes prefers dedicated high-res raster icons and skips UI/sponsor/SVG assets', () => {
  const tauriProbes = planIconProbes([
    { name: 'src-tauri', type: 'tree' },
    { name: 'docs', type: 'tree' },
  ])
  const tauriIdx = tauriProbes.findIndex((p) => p.path === 'src-tauri/icons')
  const docsImgIdx = tauriProbes.findIndex((p) => p.path === 'docs/images')
  assert.equal(
    pickIconFromProbes(tauriProbes, {
      [`p${tauriIdx}`]: {
        entries: [
          { name: '32x32.png', type: 'blob' },
          { name: '128x128.png', type: 'blob' },
          { name: 'icon.icns', type: 'blob' },
          { name: 'icon.ico', type: 'blob' },
          { name: 'StoreLogo.png', type: 'blob' },
        ],
      },
      [`p${docsImgIdx}`]: {
        entries: [{ name: 'logo.png', type: 'blob' }],
      },
    }),
    'src-tauri/icons/128x128.png',
  )

  // Android mipmap webp launcher icon
  const androidProbes = planIconProbes([{ name: 'android', type: 'tree' }])
  const mipIdx = androidProbes.findIndex((p) => p.path === 'android/app/src/main/res/mipmap-xxxhdpi')
  assert.equal(
    pickIconFromProbes(androidProbes, {
      [`p${mipIdx}`]: {
        entries: [
          { name: 'ic_launcher_round.webp', type: 'blob' },
          { name: 'ic_launcher.webp', type: 'blob' },
        ],
      },
    }),
    'android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.webp',
  )

  // Rejects sponsor logos, wordmarks, UI button icons, and SVGs
  const assetsProbes = planIconProbes([
    { name: 'assets', type: 'tree' },
    { name: 'docs', type: 'tree' },
  ])
  const assetsIdx = assetsProbes.findIndex((p) => p.path === 'assets')
  const docsIdx = assetsProbes.findIndex((p) => p.path === 'docs/images')
  assert.equal(
    pickIconFromProbes(assetsProbes, {
      [`p${assetsIdx}`]: {
        entries: [
          { name: 'help_icon.png', type: 'blob' },
          { name: 'logo.svg', type: 'blob' },
        ],
      },
      [`p${docsIdx}`]: {
        entries: [
          { name: 'sponsor-acme-logo.png', type: 'blob' },
          { name: 'logo-wordmark-dark.png', type: 'blob' },
        ],
      },
    }),
    null,
  )
})

test('parseAppNode extracts release metadata, platforms, and icon path', () => {
  const parsed = parseAppNode({
    id: 'R_node_owner_myapp',
    nameWithOwner: 'Owner/MyApp',
    latestRelease: {
      tagName: 'v1.4.0',
      publishedAt: '2026-12-18T12:00:00Z',
      url: 'https://github.com/Owner/MyApp/releases/tag/v1.4.0',
      releaseAssets: {
        nodes: [{ name: 'MyApp-1.4.0.dmg' }, { name: 'MyApp-1.4.0.dmg.sha256' }],
      },
    },
    i1: { oid: 'abc123' },
  })
  assert.ok(parsed)
  assert.equal(parsed.id, 'R_node_owner_myapp')
  assert.equal(parsed.fullName, 'Owner/MyApp')
  assert.deepEqual(parsed.info.platforms, ['macos'])
  assert.equal(parsed.info.tag, 'v1.4.0')
  assert.equal(parsed.info.iconPath, 'icon.png')
})

// ---------- app-set filters & daily cache ----------

test('selectAppCandidates drops repos under 30 days old and flagged repos', () => {
  const now = new Date('2026-12-20T12:00:00Z')
  const repos: Scored[] = [
    repo({ id: 1, fullName: 'ok/mature', createdAt: '2026-10-01T00:00:00Z' }),
    repo({ id: 2, fullName: 'too/young', createdAt: '2026-12-05T00:00:00Z' }), // 15 days old
    repo({ id: 3, fullName: 'bad/flagged', createdAt: '2025-01-01T00:00:00Z', flag: 'burst' }),
    repo({ id: 4, fullName: 'ok/rising-mature', createdAt: '2026-11-01T00:00:00Z' }), // 49 days old (in rising & trending)
  ]
  const names = selectAppCandidates(repos, now).map((r) => r.fullName).sort()
  assert.deepEqual(names, ['ok/mature', 'ok/rising-mature'])
})

test('selectAppCandidates caps results at maxCandidates by best list rank', () => {
  const now = new Date('2026-12-20T12:00:00Z')
  const repos: Scored[] = Array.from({ length: 10 }, (_, i) =>
    repo({
      id: i + 1,
      fullName: `acme/app-${i + 1}`,
      createdAt: '2025-01-01T00:00:00Z',
      stars: 500,
      gain: { today: 1, week: 100 - i * 5, month: 200, all: 500 },
    }),
  )
  const capped = selectAppCandidates(repos, now, 30, 3)
  assert.deepEqual(capped.map((r) => r.fullName), ['acme/app-1', 'acme/app-2', 'acme/app-3'])
})

test('buildAppsPayload excludes repos without installable assets and sorts by weekly gain', () => {
  const a = repo({ id: 1, fullName: 'acme/small-gain', gain: { today: 2, week: 20, month: 50, all: 100 } })
  const b = repo({ id: 2, fullName: 'acme/big-gain', gain: { today: 10, week: 150, month: 300, all: 800 } })
  const c = repo({ id: 3, fullName: 'acme/no-assets', gain: { today: 50, week: 500, month: 900, all: 1000 } })

  const details = new Map<string, RepoAppInfo>([
    ['acme/small-gain', { tag: 'v1.0', released: '2026-12-10T00:00:00Z', url: 'https://github.com/acme/small-gain/releases/tag/v1.0', platforms: ['linux'], iconPath: null }],
    ['acme/big-gain', { tag: 'v2.0', released: '2026-12-15T00:00:00Z', url: 'https://github.com/acme/big-gain/releases/tag/v2.0', platforms: ['macos', 'windows'], iconPath: 'assets/icon.png' }],
    ['acme/no-assets', { tag: 'v3.0', released: '2026-12-18T00:00:00Z', url: 'https://github.com/acme/no-assets/releases/tag/v3.0', platforms: [], iconPath: 'icon.png' }],
  ])

  const out = buildAppsPayload([a, b, c], details, '2026-12-20T12:00:00.000Z')
  assert.equal(out.apps.length, 2)
  assert.equal(out.apps[0].n, 'acme/big-gain')
  assert.equal(out.apps[0].icon, '/icon/acme/big-gain.png')
  assert.equal(out.apps[0].iconPath, 'assets/icon.png')
  assert.equal(out.apps[1].n, 'acme/small-gain')
  assert.equal(out.apps[1].icon, null)
  assert.equal(out.apps[1].iconPath, undefined)
})

test('writeApps caches by node id with 1-day minimum TTL and 7-day reuse for unchanged pushedAt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'goa-apps-'))
  try {
    const outDir = join(dir, 'public')
    const cacheDir = join(dir, 'cache')
    const baseRepo = repo({
      id: 42,
      fullName: 'Acme/Tool',
      createdAt: '2025-05-01T00:00:00Z',
      pushedAt: '2026-12-19T00:00:00Z',
    })
    const nodeIds = new Map([[42, 'R_node_42']])
    let fetchCalls = 0
    const fetcher = async () => {
      fetchCalls++
      return new Map<string, RepoAppInfo>([
        [
          'R_node_42',
          {
            tag: 'v1.0.0',
            released: '2026-12-19T00:00:00Z',
            url: 'https://github.com/Acme/Tool/releases/tag/v1.0.0',
            platforms: ['android'],
            iconPath: 'icon.png',
          },
        ],
      ])
    }

    const r1 = await writeApps(outDir, cacheDir, [baseRepo], nodeIds, new Date('2026-12-20T08:00:00Z'), fetcher)
    assert.equal(r1.apps, 1)
    assert.equal(r1.queried, 1)
    assert.equal(fetchCalls, 1)

    // 8 hours later (same UTC day): cached.
    const r2 = await writeApps(outDir, cacheDir, [baseRepo], nodeIds, new Date('2026-12-20T16:00:00Z'), fetcher)
    assert.equal(r2.apps, 1)
    assert.equal(r2.queried, 0)
    assert.equal(fetchCalls, 1)

    // 17 hours later (next UTC day, still < 24h): stays cached.
    const r3 = await writeApps(outDir, cacheDir, [baseRepo], nodeIds, new Date('2026-12-21T01:00:00Z'), fetcher)
    assert.equal(r3.apps, 1)
    assert.equal(r3.queried, 0)
    assert.equal(fetchCalls, 1)

    // 25 hours later, same pushedAt and existing release tag: reused for up to 7 days.
    const r4 = await writeApps(outDir, cacheDir, [baseRepo], nodeIds, new Date('2026-12-21T09:00:00Z'), fetcher)
    assert.equal(r4.apps, 1)
    assert.equal(r4.queried, 0)
    assert.equal(fetchCalls, 1)

    // 26 hours later, newer pushedAt: re-queries once.
    const pushedRepo = { ...baseRepo, pushedAt: '2026-12-21T09:30:00Z' }
    const r5 = await writeApps(outDir, cacheDir, [pushedRepo], nodeIds, new Date('2026-12-21T10:00:00Z'), fetcher)
    assert.equal(r5.apps, 1)
    assert.equal(r5.queried, 1)
    assert.equal(fetchCalls, 2)

    // > 7 days later, even with unchanged pushedAt: re-queries to refresh icons/releases.
    const r6 = await writeApps(outDir, cacheDir, [pushedRepo], nodeIds, new Date('2026-12-29T11:00:00Z'), fetcher)
    assert.equal(r6.apps, 1)
    assert.equal(r6.queried, 1)
    assert.equal(fetchCalls, 3)

    const written = JSON.parse(readFileSync(join(outDir, 'data', 'apps.json'), 'utf8')) as AppsData
    assert.equal(written.apps.length, 1)
    assert.equal(written.apps[0].icon, '/icon/acme/tool.png')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writeApps survives a failed batch using stale cache fallback and still writes apps.json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'goa-apps-fail-'))
  try {
    const outDir = join(dir, 'public')
    const cacheDir = join(dir, 'cache')
    const repos = Array.from({ length: APPS_BATCH_SIZE + 1 }, (_, i) =>
      repo({
        id: i + 1,
        fullName: `acme/app-${i + 1}`,
        createdAt: '2025-01-01T00:00:00Z',
        pushedAt: '2026-12-19T00:00:00Z',
      }),
    )
    const nodeIds = new Map(repos.map((r) => [r.id, `R_${r.id}`]))
    const okFetcher = async (ids: string[]) =>
      new Map<string, RepoAppInfo>(
        ids.map((id) => [
          id,
          {
            tag: 'v1.0.0',
            released: '2026-12-19T00:00:00Z',
            url: `https://github.com/acme/app-${id.slice(2)}/releases/tag/v1.0.0`,
            platforms: ['linux'],
            iconPath: null,
          },
        ]),
      )

    // Seed cache on day 1.
    const seed = await writeApps(outDir, cacheDir, repos, nodeIds, new Date('2026-12-20T08:00:00Z'), okFetcher)
    assert.equal(seed.apps, APPS_BATCH_SIZE + 1)
    assert.equal(seed.failedBatches, 0)

    // Push all repos and fail batch 1 while batch 2 succeeds.
    const pushed = repos.map((r) => ({ ...r, pushedAt: '2026-12-21T08:00:00Z' }))
    let batchNum = 0
    const partialFailFetcher = async (ids: string[]) => {
      batchNum++
      if (batchNum === 1) throw new Error('simulated batch 1 timeout')
      return okFetcher(ids)
    }
    const r = await writeApps(outDir, cacheDir, pushed, nodeIds, new Date('2026-12-21T10:00:00Z'), partialFailFetcher)
    assert.equal(r.failedBatches, 1)
    assert.equal(r.apps, APPS_BATCH_SIZE + 1)

    const written = JSON.parse(readFileSync(join(outDir, 'data', 'apps.json'), 'utf8')) as AppsData
    assert.equal(written.apps.length, APPS_BATCH_SIZE + 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writeApps enforces graphql cost cap and skips remaining batches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'goa-apps-cap-'))
  const origCost = graphqlStats.cost
  const origRemaining = graphqlStats.remaining
  try {
    const outDir = join(dir, 'public')
    const cacheDir = join(dir, 'cache')
    const repos = Array.from({ length: APPS_BATCH_SIZE * 2 + 1 }, (_, i) =>
      repo({
        id: i + 1,
        fullName: `acme/app-${i + 1}`,
        createdAt: '2025-01-01T00:00:00Z',
        pushedAt: '2026-12-19T00:00:00Z',
      }),
    )
    const nodeIds = new Map(repos.map((r) => [r.id, `R_${r.id}`]))
    let calls = 0
    const costlyFetcher = async (ids: string[]) => {
      calls++
      graphqlStats.cost += 5
      graphqlStats.remaining = 4990
      return new Map<string, RepoAppInfo>(
        ids.map((id) => [
          id,
          {
            tag: 'v1.0.0',
            released: '2026-12-19T00:00:00Z',
            url: `https://github.com/acme/app-${id.slice(2)}/releases/tag/v1.0.0`,
            platforms: ['macos'],
            iconPath: null,
          },
        ]),
      )
    }

    const r = await writeApps(outDir, cacheDir, repos, nodeIds, new Date('2026-12-20T08:00:00Z'), costlyFetcher, {
      maxCandidates: APPS_BATCH_SIZE * 2 + 1,
      maxGraphqlCost: 8,
    })
    assert.equal(calls, 2) // 5 + 5 = 10 >= 8, so batch 3 is skipped
    assert.equal(r.budgetStopped, true)
    assert.equal(r.queried, APPS_BATCH_SIZE * 2)
    assert.equal(r.apps, APPS_BATCH_SIZE * 2)
    assert.equal(r.graphqlCost, 10)
  } finally {
    graphqlStats.cost = origCost
    graphqlStats.remaining = origRemaining
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writeApps does not cache missing GraphQL nodes as empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'goa-apps-missing-'))
  try {
    const outDir = join(dir, 'public')
    const cacheDir = join(dir, 'cache')
    const repos = [repo({ id: 77, fullName: 'acme/transient', createdAt: '2025-01-01T00:00:00Z' })]
    const nodeIds = new Map([[77, 'R_77']])
    let calls = 0
    const fetcher = async () => {
      calls++
      if (calls === 1) return new Map<string, RepoAppInfo>() // missing node
      return new Map<string, RepoAppInfo>([
        [
          'R_77',
          {
            tag: 'v2.0.0',
            released: '2026-12-20T00:00:00Z',
            url: 'https://github.com/acme/transient/releases/tag/v2.0.0',
            platforms: ['windows'],
            iconPath: null,
          },
        ],
      ])
    }

    const r1 = await writeApps(outDir, cacheDir, repos, nodeIds, new Date('2026-12-20T08:00:00Z'), fetcher)
    assert.equal(r1.apps, 0)
    assert.equal(calls, 1)

    // Same day retry: must re-query because the missing node was not cached.
    const r2 = await writeApps(outDir, cacheDir, repos, nodeIds, new Date('2026-12-20T12:00:00Z'), fetcher)
    assert.equal(r2.apps, 1)
    assert.equal(r2.queried, 1)
    assert.equal(calls, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writeApps matches renamed repos by node id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'goa-apps-rename-'))
  try {
    const outDir = join(dir, 'public')
    const cacheDir = join(dir, 'cache')
    const repos = [repo({ id: 88, fullName: 'old-owner/old-name', createdAt: '2025-01-01T00:00:00Z' })]
    const nodeIds = new Map([[88, 'R_88']])
    const fetcher = async () =>
      new Map<string, RepoAppInfo>([
        [
          'R_88',
          {
            tag: 'v3.0.0',
            released: '2026-12-20T00:00:00Z',
            url: 'https://github.com/new-owner/new-name/releases/tag/v3.0.0',
            platforms: ['linux'],
            iconPath: 'icon.png',
          },
        ],
      ])

    const r = await writeApps(outDir, cacheDir, repos, nodeIds, new Date('2026-12-20T08:00:00Z'), fetcher)
    assert.equal(r.apps, 1)
    const written = JSON.parse(readFileSync(join(outDir, 'data', 'apps.json'), 'utf8')) as AppsData
    assert.equal(written.apps[0].url, 'https://github.com/new-owner/new-name/releases/tag/v3.0.0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('optionalStep returns fallback on error without throwing', async () => {
  const res = await optionalStep('apps-test', async () => {
    throw new Error('boom')
  }, null)
  assert.equal(res, null)
})

// ---------- sitemap gate ----------

test('buildListSitemapUrls omits /apps/ when disabled and includes /apps/ + platforms when enabled', () => {
  const off = buildListSitemapUrls({}, 'https://gitofanton.com', { appsEnabled: false }).map((u) => u.loc)
  assert.equal(off.some((u) => u.includes('/apps/')), false)

  const on = buildListSitemapUrls({ 'apps.json': '2026-12-20T00:00:00.000Z' }, 'https://gitofanton.com', { appsEnabled: true })
  const locs = new Set(on.map((u) => u.loc))
  for (const p of ['/apps/', '/apps/android/', '/apps/ios/', '/apps/macos/', '/apps/windows/', '/apps/linux/']) {
    assert.ok(locs.has(`https://gitofanton.com${p}`), `missing ${p}`)
  }
})
