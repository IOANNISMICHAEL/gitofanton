// Daily open-source app directory (phase 5): inspects latest GitHub releases and repository icons
// for repos already on Trending, Rising, or Hidden Gems, and writes web/public/data/apps.json.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { GEMS_MIN_AGE_DAYS, VIEW_SIZE } from './config.ts'
import { graphql, graphqlStats } from './github.ts'
import { LISTS, LIST_WINDOWS, isEligible, rank, type Scored } from './score.ts'
import { DAY_MS, chunk, gunzipJson, gzipJson, log, utcDay } from './util.ts'

export const PLATFORMS = ['android', 'ios', 'macos', 'windows', 'linux'] as const
export type Platform = (typeof PLATFORMS)[number]

// 50 per request for Stage 1 (releases + root tree only, 1 pt, ~3-5s); Stage 2 probes only
// existing icon directories for matched apps in <=180-probe chunks (1 pt each, ~3-6s, no 502).
export const APPS_BATCH_SIZE = 50
export const APPS_MAX_CANDIDATES = 300
export const APPS_MAX_GRAPHQL_COST = 16
export const APPS_RECHECK_DAYS = 1
export const APPS_MAX_CACHE_DAYS = 7
const APPS_CACHE_FILE = 'apps-cache.v2.json.gz'
const ICON_BATCH_MAX_REPOS = 25
const ICON_BATCH_MAX_PROBES = 180

const MIN_REPO_AGE_DAYS: number = (
  JSON.parse(readFileSync(new URL('../../config/indexing.json', import.meta.url), 'utf8')) as { minRepoAgeDays?: number }
).minRepoAgeDays ?? GEMS_MIN_AGE_DAYS

export type AppEntry = {
  n: string // "owner/name"
  d: string | null // description
  s: number // total stars
  g: number // weekly star gain
  platforms: Platform[]
  tag: string // latestRelease.tagName
  released: string // YYYY-MM-DD (or ISO)
  url: string // https://github.com/<owner>/<repo>/releases/...
  icon: string | null // "/icon/<owner>/<repo>.png" | null
  iconPath?: string // repo-relative path for the Worker (omitted when icon is null)
  a: string | null // owner avatar URL
}

export type AppsData = {
  generatedAt: string
  apps: AppEntry[]
}

export type RepoAppInfo = {
  tag: string | null
  released: string | null
  url: string | null
  platforms: Platform[]
  iconPath: string | null
}

type CachedRepoApp = RepoAppInfo & {
  day: string
  checkedAt?: string
  pushedAt?: string | null
}
type AppsCache = Record<string, CachedRepoApp>

// ---------- asset -> platform mapping ----------

const IGNORED_EXT = /\.(?:sha256|sha512|sha1|md5|sum|sums|b3|cksum|sig|asc|minisig|pem|crt|cer|p7s|sigstore|attestation|blockmap|zsync|delta|patch|diff|pdb|dsym|debug|dbg|map|txt|json|jsonl|yml|yaml|xml|toml|csv|md|html|pdf|dsc|nupkg|whl|egg|gem|jar|vsix|crx|xpi)$/i
const IGNORED_NAME = /(?:^|[-_.])(?:checksums?|sha256sums?|sha512sums?|shasums?|md5sums?|b2sums?|sbom|spdx|cyclonedx|provenance|debuginfo|dbgsym|symbols|dsym|debug|pdb|shaders?|headers?|sdk|man|manpages?|docs|completions?|sigs?|signatures?|attestation|asan|tsan|ubsan|safari|chrome|chromium|firefox|edge|browser[-_.]?ext|extension|webext|latest-mac|latest-linux|freebsd|openbsd|netbsd)(?:[-_.]|$)|^(?:releases|manifest|readme|license|notice|changelog)(?:[-_.]|$)/i
const SOURCE_ARCHIVE = /(?:^|[-_.])(?:src|source|sources)(?:[-_.]|$)|\.src\.rpm$|\.debian\.tar\.|\.orig\.tar\./i
const ARCHIVE_EXT = /\.(?:zip|tar\.gz|tgz|tar\.xz|txz|tar\.bz2|tbz2|tar\.zst|7z)$/i
const HAS_FILE_EXT = /\.[a-z][a-z0-9]{0,7}$/i

const MACOS_TOKEN = /(?:^|[-_.])(?:macos|macosx|osx|darwin|mac)(?:[-_.]|$)/i
const WINDOWS_TOKEN = /(?:^|[-_.])(?:windows|win64|win32|win|mingw|msvc)(?:[-_.]|$)/i
const LINUX_TOKEN = /(?:^|[-_.])(?:linux|ubuntu|debian|fedora|archlinux|nixos)(?:[-_.]|$)/i

function classifyDefinitiveBinary(lower: string): Platform | null {
  if (lower.endsWith('.apk') || lower.endsWith('.aab')) return 'android'
  if (lower.endsWith('.ipa')) return 'ios'
  if (lower.endsWith('.dmg') || lower.endsWith('.pkg')) return 'macos'
  if (
    lower.endsWith('.exe') ||
    lower.endsWith('.msi') ||
    lower.endsWith('.msix') ||
    lower.endsWith('.msixbundle') ||
    lower.endsWith('.appx') ||
    lower.endsWith('.appxbundle')
  ) {
    return 'windows'
  }
  if (
    lower.endsWith('.appimage') ||
    lower.endsWith('.deb') ||
    lower.endsWith('.rpm') ||
    lower.endsWith('.flatpak') ||
    lower.endsWith('.snap') ||
    lower.endsWith('.pkg.tar.zst') ||
    lower.endsWith('.pkg.tar.xz')
  ) {
    return 'linux'
  }
  return null
}

/**
 * Map a GitHub release asset filename to a target platform, or null if it is not an installable app
 * (checksums, signatures, source archives, browser extensions, shader/debug/doc/SDK artifacts,
 * blockmaps, or platform-ambiguous archives).
 */
export function classifyAsset(filename: string): Platform | null {
  const name = filename.trim()
  if (!name) return null
  const lower = name.toLowerCase()

  if (IGNORED_EXT.test(lower)) return null
  if (SOURCE_ARCHIVE.test(lower)) return null
  if (IGNORED_NAME.test(lower)) return null

  const definitive = classifyDefinitiveBinary(lower)
  if (definitive) return definitive

  // Plain archives count only when the filename explicitly names a platform.
  if (ARCHIVE_EXT.test(lower)) {
    const stem = lower.replace(ARCHIVE_EXT, '')
    if (MACOS_TOKEN.test(stem)) return 'macos'
    if (WINDOWS_TOKEN.test(stem)) return 'windows'
    if (LINUX_TOKEN.test(stem)) return 'linux'
  }

  return null
}

function classifyExtensionlessUnix(filename: string): Platform | null {
  const name = filename.trim()
  if (!name) return null
  const lower = name.toLowerCase()
  if (IGNORED_EXT.test(lower) || SOURCE_ARCHIVE.test(lower) || IGNORED_NAME.test(lower)) return null
  if (HAS_FILE_EXT.test(lower)) return null
  if (MACOS_TOKEN.test(lower)) return 'macos'
  if (LINUX_TOKEN.test(lower)) return 'linux'
  return null
}

/**
 * Deduplicated list of platforms in canonical order for a release's asset names.
 * When a release already has a definitive platform binary (e.g. a Windows `.exe`),
 * extensionless OS-tagged Unix sibling binaries (`*-darwin-*`, `*-linux-*`) are also classified
 * so cross-platform CLI releases are not mislabeled as Windows-only.
 */
export function detectPlatforms(assetNames: readonly string[]): Platform[] {
  const found = new Set<Platform>()
  let hasDefinitive = false
  for (const name of assetNames) {
    const lower = name.trim().toLowerCase()
    const p = classifyAsset(name)
    if (p) {
      found.add(p)
      if (!hasDefinitive && classifyDefinitiveBinary(lower) !== null) hasDefinitive = true
    }
  }
  if (hasDefinitive) {
    for (const name of assetNames) {
      const p = classifyExtensionlessUnix(name)
      if (p) found.add(p)
    }
  }
  return PLATFORMS.filter((p) => found.has(p))
}

// ---------- icon probe parsing ----------

export const ICON_PROBE_PATHS = [
  ['i0', 'fastlane/metadata/android/en-US/images/icon.png'],
  ['i1', 'icon.png'],
  ['i2', 'assets/icon.png'],
  ['i3', 'logo.png'],
  ['i4', 'assets/logo.png'],
] as const

export type TreeEntry = { name: string; type: string }

export type RawAppIcons = {
  i0?: { oid?: string } | null
  i1?: { oid?: string } | null
  i2?: { oid?: string } | null
  i3?: { oid?: string } | null
  i4?: { oid?: string } | null
  i5?: { oid?: string } | null // logo.svg — intentionally not used by Images (error 9412)
  root?: { entries?: (TreeEntry | null)[] | null } | null
  ghAssets?: { entries?: (TreeEntry | null)[] | null } | null
}

export type IconProbeSpec = {
  kind: 'blob' | 'tree'
  path: string
  /** Dedicated icon directories allow any non-excluded raster filename (e.g. `128x128.png`). */
  dedicated?: boolean
  /** Priority tier (lower wins): 1 = dedicated app icon, 3 = general assets, 4 = docs/web. */
  tier: 1 | 3 | 4
}

// Root-guided directory probes: only queried in Stage 2 when the corresponding top-level directory
// actually exists in `HEAD:`, keeping GraphQL batches fast (1 pt, no 502) while covering Tauri,
// Electron, Android, brand, docs, and web layouts. All paths satisfy worker/src/icon.ts limits.
export const DIR_ICON_PROBES: Readonly<Record<string, readonly IconProbeSpec[]>> = {
  fastlane: [{ kind: 'blob', path: 'fastlane/metadata/android/en-US/images/icon.png', tier: 1 }],
  'src-tauri': [{ kind: 'tree', path: 'src-tauri/icons', dedicated: true, tier: 1 }],
  assets: [
    { kind: 'tree', path: 'assets/app-icon', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'assets/icons', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'assets/icon', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'assets/icons/app', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'assets/brand', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'assets/branding', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'assets', tier: 3 },
    { kind: 'tree', path: 'assets/images', tier: 3 },
  ],
  resources: [
    { kind: 'tree', path: 'resources/app-icons', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'resources/icons', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'resources/branding', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'resources', tier: 3 },
  ],
  Resources: [
    { kind: 'tree', path: 'Resources/Icons', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'Resources', tier: 3 },
  ],
  icons: [{ kind: 'tree', path: 'icons', dedicated: true, tier: 1 }],
  images: [{ kind: 'tree', path: 'images', tier: 3 }],
  img: [{ kind: 'tree', path: 'img', tier: 3 }],
  public: [
    { kind: 'tree', path: 'public/icons', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'public', tier: 3 },
  ],
  static: [{ kind: 'tree', path: 'static', tier: 3 }],
  build: [
    { kind: 'tree', path: 'build/icons', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'build/store-assets', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'build', tier: 3 },
  ],
  brand: [
    { kind: 'tree', path: 'brand', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'brand/icon/png', dedicated: true, tier: 1 },
  ],
  branding: [{ kind: 'tree', path: 'branding', dedicated: true, tier: 1 }],
  docs: [
    { kind: 'tree', path: 'docs/logo', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'docs', tier: 4 },
    { kind: 'tree', path: 'docs/images', tier: 4 },
    { kind: 'tree', path: 'docs/assets', tier: 4 },
  ],
  '.github': [
    { kind: 'tree', path: '.github/assets', tier: 3 },
    { kind: 'tree', path: '.github/images', tier: 3 },
  ],
  android: [
    { kind: 'blob', path: 'android/app/src/main/ic_launcher-playstore.png', tier: 1 },
    { kind: 'tree', path: 'android/app/src/main/res/mipmap-xxxhdpi', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'android/app/src/main/res/mipmap-xxhdpi', dedicated: true, tier: 1 },
  ],
  app: [
    { kind: 'blob', path: 'app/src/main/ic_launcher-playstore.png', tier: 1 },
    { kind: 'tree', path: 'app/src/main/res/mipmap-xxxhdpi', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'app/src-tauri/icons', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'app/desktop/src-tauri/icons', dedicated: true, tier: 1 },
  ],
  apps: [
    { kind: 'tree', path: 'apps/desktop/src-tauri/icons', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'apps/android/app/src/main/res/mipmap-xxxhdpi', dedicated: true, tier: 1 },
  ],
  desktop: [
    { kind: 'tree', path: 'desktop/src-tauri/icons', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'desktop/assets', tier: 3 },
  ],
  electron: [{ kind: 'tree', path: 'electron/assets', tier: 3 }],
  mobile: [{ kind: 'tree', path: 'mobile/assets', tier: 3 }],
  packages: [{ kind: 'tree', path: 'packages/desktop/src-tauri/icons', dedicated: true, tier: 1 }],
  packaging: [
    { kind: 'tree', path: 'packaging/icons', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'packaging/msix/Assets', dedicated: true, tier: 1 },
    { kind: 'tree', path: 'packaging', tier: 3 },
  ],
  web: [{ kind: 'tree', path: 'web/public', tier: 4 }],
  site: [
    { kind: 'tree', path: 'site/public', tier: 4 },
    { kind: 'tree', path: 'site/images', tier: 4 },
    { kind: 'tree', path: 'site/assets', tier: 4 },
  ],
  website: [{ kind: 'tree', path: 'website/public', tier: 4 }],
  frontend: [{ kind: 'tree', path: 'frontend/public', tier: 4 }],
  ui: [{ kind: 'tree', path: 'ui', tier: 3 }],
}

const RASTER_EXT = /\.(?:png|webp|jpe?g)$/i
const ICON_OR_LOGO = /(?:icon|logo|favicon|ic_launcher|appicon)/i
const NON_ICON_HINT =
  /(?:banner|screenshot|preview|social|hero|cover|demo|diagram|architecture|og[-_.]?image|sponsor|badge|shield|tray|statusbar|status[-_.]?bar|menubar|menu[-_.]?bar|background|wallpaper|splash|thumb|tile|card|placeholder|disabled|noicon|qr[-_.]?code|wechat|alipay|paypal|patreon|kofi|afdian|discord|twitter|youtube|wide310|wordmark)/i
const UI_BUTTON_ICON =
  /(?:^|[-_.])(?:help|close|settings|search|menu|back|arrow|play|pause|info|warn|warning|error|check|edit|delete|copy|share|download|upload|plus|minus|btn|button)[-_.]icon/i
const ICON_SIZE_RE =
  /(?:^|[^0-9])(1024|512|310|284|256|192|180|150|142|128|107|96|71|64|48|44|32|30|24|16)(?:x\1)?(?:[^0-9]|$)/
const SAFE_PATH_SEG = /^[A-Za-z0-9._-]+$/

/** Validate a repo-relative icon path before storing it in apps.json. */
export function isSafeIconPath(path: string): boolean {
  if (!path || path.length > 200 || path.startsWith('/') || path.includes('\\')) return false
  if (!RASTER_EXT.test(path)) return false
  const segs = path.split('/')
  if (segs.length > 8) return false
  return segs.every((s) => s.length > 0 && s !== '.' && s !== '..' && SAFE_PATH_SEG.test(s))
}

function scoreIconName(name: string): number {
  const lower = name.toLowerCase()
  let s = 0
  if (lower.endsWith('.png')) s += 20
  else if (lower.endsWith('.webp')) s += 10
  if (/^(?:icon|app[-_.]?icon|appicon|ic_launcher|logo)\.(?:png|webp|jpe?g)$/i.test(lower)) s += 30
  else if (lower.includes('ic_launcher')) s += 25
  else if (lower.includes('icon')) s += 15
  else if (lower.includes('logo')) s += 10

  const sizeMatch = lower.match(ICON_SIZE_RE)
  if (sizeMatch) {
    const px = Number(sizeMatch[1])
    if (px >= 128 && px <= 512) s += 22
    else if (px === 1024) s += 18
    else if (px >= 64) s += 10
    else s -= 15
  }

  if (/(?:^|[-_.])(?:nightly|beta|dev|dark|light|mono|monochrome)(?:[-_.]|$)/i.test(lower)) s -= 5
  if (/(?:^|[-_.])(?:round|foreground|adaptive)(?:[-_.]|$)/i.test(lower)) s -= 8
  if (lower.includes('storelogo')) s -= 10
  s -= Math.min(10, lower.length / 6)
  return s
}

function pickFromTreeScored(
  entries: (TreeEntry | null)[] | null | undefined,
  prefix: string,
  dedicated = false,
): { path: string; score: number } | null {
  if (!entries?.length) return null
  const candidates: { path: string; score: number }[] = []
  for (const e of entries) {
    if (!e || e.type !== 'blob' || !e.name) continue
    if (!RASTER_EXT.test(e.name)) continue
    if (!dedicated && !ICON_OR_LOGO.test(e.name)) continue
    if (NON_ICON_HINT.test(e.name) || UI_BUTTON_ICON.test(e.name)) continue
    const rel = prefix ? `${prefix}/${e.name}` : e.name
    if (!isSafeIconPath(rel)) continue
    candidates.push({ path: rel, score: scoreIconName(e.name) })
  }
  candidates.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  return candidates[0] ?? null
}

function pickFromTree(entries: (TreeEntry | null)[] | null | undefined, prefix: string, dedicated = false): string | null {
  return pickFromTreeScored(entries, prefix, dedicated)?.path ?? null
}

/** Plan Stage 2 icon probes from the top-level directory names present in `HEAD:`. */
export function planIconProbes(rootEntries: (TreeEntry | null)[] | null | undefined): IconProbeSpec[] {
  if (!rootEntries?.length) return []
  const dirs = new Set<string>()
  for (const e of rootEntries) {
    if (e?.type === 'tree' && e.name) dirs.add(e.name)
  }
  const probes: IconProbeSpec[] = []
  for (const [dir, list] of Object.entries(DIR_ICON_PROBES)) {
    if (dirs.has(dir)) probes.push(...list)
  }
  return probes
}

export type RawDynamicProbeValue = { oid?: string; entries?: (TreeEntry | null)[] | null } | null | undefined

/** Pick the best raster icon path from Stage 2 dynamic probe results. */
export function pickIconFromProbes(
  probes: readonly IconProbeSpec[],
  raw: Record<string, RawDynamicProbeValue> | null | undefined,
): string | null {
  if (!raw || !probes.length) return null
  const candidates: { path: string; tier: number; score: number }[] = []
  for (let i = 0; i < probes.length; i++) {
    const spec = probes[i]
    const val = raw[`p${i}`]
    if (!val) continue
    if (spec.kind === 'blob') {
      if (val.oid && isSafeIconPath(spec.path)) {
        candidates.push({ path: spec.path, tier: spec.tier, score: 100 })
      }
    } else {
      const picked = pickFromTreeScored(val.entries, spec.path, Boolean(spec.dedicated))
      if (picked) candidates.push({ path: picked.path, tier: spec.tier, score: picked.score })
    }
  }
  candidates.sort((a, b) => a.tier - b.tier || b.score - a.score || a.path.localeCompare(b.path))
  return candidates[0]?.path ?? null
}

/**
 * Pick the best raster icon path from aliased GraphQL probes and tree listings.
 * Never returns SVG paths: Cloudflare Images rejects SVG input (error 9412).
 */
export function pickIconPath(raw: RawAppIcons): string | null {
  for (const [alias, path] of ICON_PROBE_PATHS) {
    if (raw[alias]?.oid && isSafeIconPath(path)) return path
  }
  const fromRoot = pickFromTree(raw.root?.entries, '')
  if (fromRoot) return fromRoot
  const fromGh = pickFromTree(raw.ghAssets?.entries, '.github/assets')
  if (fromGh) return fromGh
  return null
}

// ---------- candidate selection & payload ----------

/**
 * Repos eligible for the app directory: present on Trending (any window), Rising, or Hidden Gems,
 * not flagged, eligible, and at least `minAgeDays` old (default 30).
 * Ordered by best list rank (tie-broken by weekly gain, stars, name) and capped at `maxCandidates`
 * so the daily GraphQL cost stays well under budget.
 */
export function selectAppCandidates(
  repos: Scored[],
  now: Date,
  minAgeDays = MIN_REPO_AGE_DAYS,
  maxCandidates = APPS_MAX_CANDIDATES,
): Scored[] {
  const seen = new Map<number, { repo: Scored; bestRank: number }>()
  const minAgeMs = minAgeDays * DAY_MS
  const nowMs = now.getTime()

  for (const list of LISTS) {
    for (const w of LIST_WINDOWS[list]) {
      const ranked = rank(list, repos, w, now).slice(0, VIEW_SIZE)
      for (let i = 0; i < ranked.length; i++) {
        const r = ranked[i]
        const prev = seen.get(r.id)
        if (prev) {
          if (i < prev.bestRank) prev.bestRank = i
          continue
        }
        if (!isEligible(r) || r.flag) continue
        const created = Date.parse(r.createdAt)
        if (!Number.isFinite(created) || nowMs - created < minAgeMs) continue
        seen.set(r.id, { repo: r, bestRank: i })
      }
    }
  }
  return [...seen.values()]
    .sort(
      (a, b) =>
        a.bestRank - b.bestRank ||
        b.repo.gain.week - a.repo.gain.week ||
        b.repo.stars - a.repo.stars ||
        a.repo.fullName.localeCompare(b.repo.fullName),
    )
    .slice(0, Math.max(0, maxCandidates))
    .map((x) => x.repo)
}

function validReleaseUrl(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' || u.hostname !== 'github.com') return null
    return u.toString()
  } catch {
    return null
  }
}

export function iconRouteFor(fullName: string): string | null {
  const parts = fullName.split('/')
  if (parts.length !== 2) return null
  const [owner, repo] = parts.map((s) => s.toLowerCase())
  if (!owner || !repo) return null
  return `/icon/${owner}/${repo}.png`
}

/** Assemble the sorted `apps.json` payload from candidates and their release/icon metadata. */
export function buildAppsPayload(candidates: Scored[], details: Map<string, RepoAppInfo>, generatedAt: string): AppsData {
  const apps: AppEntry[] = []
  for (const r of candidates) {
    const info = details.get(r.fullName)
    if (!info || !info.platforms.length || !info.tag) continue
    const url = validReleaseUrl(info.url)
    if (!url) continue
    const iconPath = info.iconPath && isSafeIconPath(info.iconPath) ? info.iconPath : null
    const icon = iconPath ? iconRouteFor(r.fullName) : null
    apps.push({
      n: r.fullName,
      d: r.description,
      s: r.stars,
      g: r.gain.week,
      platforms: info.platforms,
      tag: info.tag,
      released: info.released ? info.released.slice(0, 10) : generatedAt.slice(0, 10),
      url,
      icon,
      ...(icon && iconPath ? { iconPath } : {}),
      a: r.avatarUrl,
    })
  }
  apps.sort((a, b) => b.g - a.g || b.s - a.s || a.n.localeCompare(b.n))
  return { generatedAt, apps }
}

// ---------- GitHub GraphQL batching ----------

type RawAppNode = RawAppIcons & {
  id?: string
  databaseId?: number
  nameWithOwner?: string
  latestRelease?: {
    tagName?: string | null
    publishedAt?: string | null
    url?: string | null
    releaseAssets?: { nodes?: ({ name?: string | null } | null)[] | null } | null
  } | null
}

const APPS_RELEASES_QUERY = `query($ids: [ID!]!) {
  rateLimit { cost remaining }
  nodes(ids: $ids) {
    ... on Repository {
      id
      databaseId
      nameWithOwner
      latestRelease {
        tagName
        publishedAt
        url
        releaseAssets(first: 100) { nodes { name } }
      }
      root: object(expression: "HEAD:") { ... on Tree { entries { name type } } }
    }
  }
}`

export function parseAppNode(node: RawAppNode): { id: string | null; fullName: string; info: RepoAppInfo } | null {
  if (!node?.nameWithOwner) return null
  const rel = node.latestRelease
  const assetNames = (rel?.releaseAssets?.nodes ?? []).map((a) => a?.name).filter((n): n is string => !!n)
  const platforms = rel ? detectPlatforms(assetNames) : []
  return {
    id: node.id ?? null,
    fullName: node.nameWithOwner,
    info: {
      tag: rel?.tagName ?? null,
      released: rel?.publishedAt ?? null,
      url: validReleaseUrl(rel?.url),
      platforms,
      iconPath: platforms.length ? pickIconPath(node) : null,
    },
  }
}

type IconProbeTarget = {
  id: string
  probes: IconProbeSpec[]
}

function buildIconProbeBatches(targets: IconProbeTarget[]): IconProbeTarget[][] {
  const batches: IconProbeTarget[][] = []
  let cur: IconProbeTarget[] = []
  let curProbes = 0
  for (const t of targets) {
    if (!t.probes.length) continue
    if (cur.length >= ICON_BATCH_MAX_REPOS || (cur.length > 0 && curProbes + t.probes.length > ICON_BATCH_MAX_PROBES)) {
      batches.push(cur)
      cur = []
      curProbes = 0
    }
    cur.push(t)
    curProbes += t.probes.length
  }
  if (cur.length) batches.push(cur)
  return batches
}

async function fetchDynamicIcons(targets: IconProbeTarget[]): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  const batches = buildIconProbeBatches(targets)
  for (const batch of batches) {
    const varDefs = batch.map((_, idx) => `$id${idx}: ID!`).join(', ')
    const vars: Record<string, string> = {}
    const nodeFields = batch
      .map((target, idx) => {
        vars[`id${idx}`] = target.id
        const fields = target.probes
          .map((spec, pi) =>
            spec.kind === 'blob'
              ? `p${pi}: object(expression: "HEAD:${spec.path}") { oid }`
              : `p${pi}: object(expression: "HEAD:${spec.path}") { ... on Tree { entries { name type } } }`,
          )
          .join(' ')
        return `r${idx}: node(id: $id${idx}) { ... on Repository { id ${fields} } }`
      })
      .join('\n  ')
    const query = `query(${varDefs}) {\n  rateLimit { cost remaining }\n  ${nodeFields}\n}`
    try {
      const data = await graphql<Record<string, Record<string, RawDynamicProbeValue> | null>>(query, vars)
      for (let idx = 0; idx < batch.length; idx++) {
        const iconPath = pickIconFromProbes(batch[idx].probes, data[`r${idx}`])
        if (iconPath) found.set(batch[idx].id, iconPath)
      }
    } catch (e) {
      log('apps: icon probe batch failed, keeping root/null icons', {
        repos: batch.length,
        probes: batch.reduce((s, t) => s + t.probes.length, 0),
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }
  return found
}

export type AppBatchFetcher = (nodeIds: string[]) => Promise<Map<string, RepoAppInfo>>

async function fetchAppBatch(nodeIds: string[]): Promise<Map<string, RepoAppInfo>> {
  const data = await graphql<{ nodes: (RawAppNode | null)[] }>(APPS_RELEASES_QUERY, { ids: nodeIds })
  const out = new Map<string, RepoAppInfo>()
  const iconTargets: IconProbeTarget[] = []
  for (const n of data.nodes) {
    if (!n) continue
    const parsed = parseAppNode(n)
    if (!parsed?.id) continue
    out.set(parsed.id, parsed.info)
    if (parsed.info.platforms.length && !parsed.info.iconPath) {
      const probes = planIconProbes(n.root?.entries)
      if (probes.length) iconTargets.push({ id: parsed.id, probes })
    }
  }
  if (iconTargets.length) {
    const icons = await fetchDynamicIcons(iconTargets)
    for (const [id, iconPath] of icons) {
      const info = out.get(id)
      if (info) info.iconPath = iconPath
    }
  }
  return out
}

// ---------- cache & entrypoint ----------

function cachedAtMs(cached: CachedRepoApp): number {
  if (cached.checkedAt) {
    const t = Date.parse(cached.checkedAt)
    if (Number.isFinite(t)) return t
  }
  const t = Date.parse(`${cached.day}T00:00:00Z`)
  return Number.isFinite(t) ? t : 0
}

function isCacheFresh(cached: CachedRepoApp, repo: Scored, nowMs: number): boolean {
  const ageMs = nowMs - cachedAtMs(cached)
  if (ageMs < APPS_RECHECK_DAYS * DAY_MS) return true
  if (
    ageMs < APPS_MAX_CACHE_DAYS * DAY_MS &&
    cached.tag !== null &&
    repo.pushedAt !== null &&
    cached.pushedAt === repo.pushedAt
  ) {
    return true
  }
  return false
}

function readAppsCache(cacheDir: string): AppsCache {
  const p = join(cacheDir, APPS_CACHE_FILE)
  if (!existsSync(p)) return {}
  try {
    return gunzipJson<AppsCache>(readFileSync(p))
  } catch {
    return {}
  }
}

function writeAppsCache(cacheDir: string, cache: AppsCache) {
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(join(cacheDir, APPS_CACHE_FILE), gzipJson(cache))
}

export type WriteAppsOptions = {
  maxCandidates?: number
  maxGraphqlCost?: number
}

/**
 * Build and write `<outDir>/data/apps.json` for top eligible list repos.
 * Cached by numeric repo id in `<cacheDir>`: entries younger than 1 day are never re-queried,
 * and unchanged pushedAt entries with a release tag are reused for up to 7 days.
 * Batch failures and budget stops fall back to stale cache entries so `apps.json` is still written.
 */
export async function writeApps(
  outDir: string,
  cacheDir: string,
  scored: Scored[],
  nodeIds: Map<number, string>,
  now: Date,
  fetcher: AppBatchFetcher = fetchAppBatch,
  opts: WriteAppsOptions = {},
): Promise<{
  apps: number
  withIcon: number
  queried: number
  failedBatches: number
  budgetStopped: boolean
  graphqlCost: number
}> {
  const today = utcDay(now)
  const nowIso = now.toISOString()
  const nowMs = now.getTime()
  const maxCandidates = opts.maxCandidates ?? APPS_MAX_CANDIDATES
  const maxGraphqlCost = opts.maxGraphqlCost ?? APPS_MAX_GRAPHQL_COST
  const candidates = selectAppCandidates(scored, now, MIN_REPO_AGE_DAYS, maxCandidates)
  const cache = readAppsCache(cacheDir)

  const toQuery: { cacheKey: string; fullName: string; nodeId: string; pushedAt: string | null }[] = []
  const details = new Map<string, RepoAppInfo>()

  for (const r of candidates) {
    const cacheKey = String(r.id)
    let cached = cache[cacheKey]
    if (!cached && cache[r.fullName]) {
      cached = cache[r.fullName]
      cache[cacheKey] = cached
      delete cache[r.fullName]
    }
    if (cached && isCacheFresh(cached, r, nowMs)) {
      details.set(r.fullName, cached)
      continue
    }
    const nid = nodeIds.get(r.id)
    if (nid) {
      toQuery.push({ cacheKey, fullName: r.fullName, nodeId: nid, pushedAt: r.pushedAt })
    } else if (cached) {
      details.set(r.fullName, cached)
    }
  }

  const costBefore = graphqlStats.cost
  let graphqlCost = 0
  let queried = 0
  let failedBatches = 0
  let budgetStopped = false

  if (toQuery.length) {
    const batches = chunk(toQuery, APPS_BATCH_SIZE)
    for (let i = 0; i < batches.length; i++) {
      if (graphqlCost >= maxGraphqlCost) {
        budgetStopped = true
        const remainingItems = batches.slice(i).flat()
        for (const item of remainingItems) {
          const stale = cache[item.cacheKey]
          if (stale) details.set(item.fullName, stale)
        }
        log('apps: graphql cost budget reached, skipping remaining batches', {
          graphqlCost,
          maxGraphqlCost,
          skippedBatches: batches.length - i,
          skippedRepos: remainingItems.length,
        })
        break
      }

      const batch = batches[i]
      const batchCostBefore = graphqlStats.cost
      queried += batch.length
      try {
        const fetched = await fetcher(batch.map((x) => x.nodeId))
        const batchCost = graphqlStats.cost - batchCostBefore
        graphqlCost = graphqlStats.cost - costBefore
        log('apps: batch fetched', {
          batch: i + 1,
          of: batches.length,
          requested: batch.length,
          returned: fetched.size,
          cost: batchCost,
          totalCost: graphqlCost,
          ...(graphqlStats.remaining >= 0 ? { remaining: graphqlStats.remaining } : {}),
        })
        for (const item of batch) {
          const info = fetched.get(item.nodeId)
          if (info) {
            details.set(item.fullName, info)
            cache[item.cacheKey] = { ...info, day: today, checkedAt: nowIso, pushedAt: item.pushedAt }
          } else {
            // Missing node (deleted, renamed, or path-scoped error): do not cache as empty;
            // fall back to any previous cached entry.
            const stale = cache[item.cacheKey]
            if (stale) details.set(item.fullName, stale)
          }
        }
      } catch (e) {
        failedBatches++
        graphqlCost = graphqlStats.cost - costBefore
        log('apps: batch failed, falling back to stale cache', {
          batch: i + 1,
          of: batches.length,
          requested: batch.length,
          error: e instanceof Error ? e.message : String(e),
        })
        for (const item of batch) {
          const stale = cache[item.cacheKey]
          if (stale) details.set(item.fullName, stale)
        }
      }
    }
  }

  // Keep current candidates (for stale fallback) and entries checked within APPS_MAX_CACHE_DAYS.
  const keep = new Set(candidates.map((c) => String(c.id)))
  for (const k of Object.keys(cache)) {
    if (!keep.has(k) && nowMs - cachedAtMs(cache[k]) >= APPS_MAX_CACHE_DAYS * DAY_MS) delete cache[k]
  }
  writeAppsCache(cacheDir, cache)

  const payload = buildAppsPayload(candidates, details, nowIso)
  const dataDir = join(outDir, 'data')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'apps.json'), JSON.stringify(payload))

  const withIcon = payload.apps.filter((a) => a.icon !== null).length
  log('apps', {
    candidates: candidates.length,
    queried,
    cached: candidates.length - toQuery.length,
    failedBatches,
    budgetStopped,
    apps: payload.apps.length,
    withIcon,
    graphqlCost,
    maxGraphqlCost,
    ...(graphqlStats.remaining >= 0 ? { rateLimitRemaining: graphqlStats.remaining } : {}),
  })
  return { apps: payload.apps.length, withIcon, queried, failedBatches, budgetStopped, graphqlCost }
}
