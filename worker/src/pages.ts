// Worker-rendered long-tail item pages (phase 2 step 4): reads one packed static JSON shard
// from web/out/data/pages/NNNN.json (0 D1 reads), renders the same content, metadata and JSON-LD
// as the pre-rendered static pages, and supports 301 redirects for renamed/moved item URLs.
import indexingConfig from '../../config/indexing.json' with { type: 'json' }

/** Must match pipeline/src/pages-pack.ts. */
export const PAGE_SHARDS = 2000
export const PAGE_CACHE_CONTROL = 'public, max-age=1800, s-maxage=14400'
export const REDIRECT_CACHE_CONTROL = 'public, max-age=3600, s-maxage=86400'
export const NOT_FOUND_CACHE_CONTROL = 'public, max-age=300, s-maxage=300'

export type SitemapIncludeRule = 'repo_and_description' | 'has_repo' | 'has_description' | 'all'
export const SITEMAP_INCLUDE_RULE = indexingConfig.sitemapRule as SitemapIncludeRule
const MIN_REPO_AGE_DAYS: number = (indexingConfig as { minRepoAgeDays?: number }).minRepoAgeDays ?? 0

/** Young repos (fake-star lures are days old) and repos our checks flagged stay out of the sitemap and get noindex. */
function tooNewOrFlagged(p: { cr?: string | null; flag?: string | null }, nowMs: number): boolean {
  if (p.flag) return true
  const created = p.cr ? Date.parse(p.cr) : NaN
  return Number.isFinite(created) && nowMs - created < MIN_REPO_AGE_DAYS * 86_400_000
}

/** Matches pipeline/src/sitemaps.ts and web/components/item/item-page.tsx via config/indexing.json. */
export function isSitemapEligible(
  p: Pick<PageData, 'repo' | 'd'> & { cr?: string | null; flag?: string | null },
  rule: SitemapIncludeRule = SITEMAP_INCLUDE_RULE,
  nowMs: number = Date.now(),
): boolean {
  if (rule !== 'all' && tooNewOrFlagged(p, nowMs)) return false
  const hasRepo = !!p.repo
  const hasDesc = !!(p.d && p.d.trim().length > 0)
  switch (rule) {
    case 'repo_and_description':
      return hasRepo && hasDesc
    case 'has_repo':
      return hasRepo
    case 'has_description':
      return hasDesc
    case 'all':
      return true
  }
}

const SITE_URL = 'https://gitofanton.com'
const STALE_DAYS = 90
const MAX_CACHED_SHARDS = 32 // ~2.5 MB ceiling in isolate memory

/** FNV-1a over UTF-16 code units, mod PAGE_SHARDS. Must match pipeline/src/pages-pack.ts. */
export function pageShardOf(path: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < path.length; i++) {
    h ^= path.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h % PAGE_SHARDS
}

export type PageKind = 'repo' | 'skill' | 'mcp' | 'agent' | 'plugin'
export type Ref = { p: string; n: string; k: PageKind; s: number; g: number }
export type PageData = {
  p: string
  k: PageKind
  n: string
  d: string | null
  c: string
  repo: string | null
  u: string
  s: number
  g: { today: number; week: number; month: number; all: number }
  f: number
  l: string | null
  lic: string | null
  home: string | null
  t: string[]
  a: string | null
  cr: string | null
  pu: string | null
  seen: string | null
  arch: 0 | 1
  flag: string | null
  dl: number | null
  pk: string | null
  reg: string | null
  rm: 0 | 1
  path: string | null
  ch?: string
  hist: [string, number][]
  gaps?: string[]
  same: Ref[]
  similar: Ref[]
}
export type RedirectEntry = { to: string }
export type PageShardEntry = PageData | RedirectEntry
export type PageShard = { g: string; e: Record<string, PageShardEntry> }

export const isRedirect = (entry: PageShardEntry): entry is RedirectEntry =>
  'to' in entry && typeof entry.to === 'string'

const KIND_LABEL: Record<PageKind, string> = {
  repo: 'Repository',
  skill: 'Agent skill',
  mcp: 'MCP server',
  agent: 'Agent',
  plugin: 'Claude Code plugin',
}

const CATEGORY_LABEL: Record<string, string> = {
  ai: 'AI & agents',
  devtools: 'Developer tools',
  frontend: 'Frontend & design',
  backend: 'Backend & APIs',
  data: 'Data & databases',
  devops: 'DevOps & cloud',
  security: 'Security',
  gamedev: 'Game development',
  product: 'Product & project management',
  marketing: 'Marketing & content',
  productivity: 'Productivity & automation',
  research: 'Research & science',
  business: 'Business & finance',
  other: 'Other',
}

const categoryLabel = (id: string) => CATEGORY_LABEL[id] ?? id

export function formatStars(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`
  return String(n)
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Allow only http(s) URLs in rendered href/src attributes (blocks javascript:, data:, etc.). */
export function safeHttpUrl(u: string | null | undefined): string | null {
  if (!u) return null
  try {
    const parsed = new URL(u)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null
  } catch {
    return null
  }
}

export function itemTitle(p: Pick<PageData, 'n' | 'k' | 'repo' | 'dl'>): string {
  if (p.repo) return `${p.n} — star history & growth`
  const dl = p.dl ? `, ${formatStars(p.dl)}/wk downloads` : ''
  return `${p.n} — ${KIND_LABEL[p.k]}${dl}`
}

export function itemDescription(p: Pick<PageData, 'k' | 'd' | 'c' | 'g'>): string {
  const what = KIND_LABEL[p.k]
  const growth = p.g.week > 0 ? ` +${p.g.week.toLocaleString('en-US')} stars this week.` : ''
  const desc = p.d ? `${p.d.slice(0, 150)}${p.d.length > 150 ? '…' : ''}` : `${what} on GitHub.`
  return `${desc}${growth} ${categoryLabel(p.c)}; stats and star growth updated every 4 hours.`.trim()
}

function installCommand(p: PageData): { label: string; cmd: string } | null {
  const last = (s: string) => s.split('/').pop() ?? s
  if (p.k === 'mcp' && p.pk) {
    const name = last(p.n).replace(/[^A-Za-z0-9_-]+/g, '-').toLowerCase()
    if (p.reg === 'npm') return { label: 'Add to Claude Code', cmd: `claude mcp add ${name} -- npx -y ${p.pk}` }
    if (p.reg === 'pypi') return { label: 'Add to Claude Code', cmd: `claude mcp add ${name} -- uvx ${p.pk}` }
    if (p.reg === 'oci') return { label: 'Add to Claude Code', cmd: `claude mcp add ${name} -- docker run -i --rm ${p.pk}` }
    return null
  }
  if (p.k === 'skill' && p.repo && p.path) {
    const dir = p.path.replace(/\/?SKILL\.md$/i, '')
    const name = last(p.p)
    return { label: 'Install for Claude Code', cmd: `npx degit ${p.repo}${dir ? `/${dir}` : ''} ~/.claude/skills/${name}` }
  }
  if (p.k === 'plugin' && p.repo) return { label: 'In Claude Code', cmd: `/plugin marketplace add ${p.repo}` }
  if (p.k === 'repo' && p.repo) return { label: 'Clone', cmd: `git clone https://github.com/${p.repo}.git` }
  return null
}

function renderChart(hist: [string, number][], today: number): string {
  const pts = hist.slice(-60)
  if (!pts.length && today <= 0) {
    return '<p class="muted">Not enough daily history yet. Check back after the next daily rollover.</p>'
  }
  const vals = [...pts.map(([, v]) => Math.max(0, v)), ...(today > 0 ? [today] : [])]
  const max = Math.max(1, ...vals)
  const w = 600
  const h = 140
  const barW = Math.max(2, Math.floor((w - 20) / Math.max(1, vals.length)) - 1)
  const gap = 1
  const bars = vals
    .map((v, i) => {
      const bh = Math.max(2, Math.round((v / max) * (h - 16)))
      const x = 10 + i * (barW + gap)
      const y = h - bh - 4
      return `<rect x="${x}" y="${y}" width="${barW}" height="${bh}" rx="1" fill="#e5e7eb"/>`
    })
    .join('')
  return `<svg viewBox="0 0 ${w} ${h}" class="chart" role="img" aria-label="Daily star growth chart">${bars}</svg>`
}

function renderRefList(title: string, refs: Ref[]): string {
  if (!refs.length) return ''
  const items = refs
    .map((r) => {
      const stars = r.s ? `${formatStars(r.s)}★` : ''
      const gain = r.g > 0 ? ` <span class="fg">+${formatStars(r.g)}</span>` : ''
      return `<li><a href="/${escapeHtml(r.p)}/" class="ref-row"><span class="ref-main"><span class="ref-name">${escapeHtml(r.n)}</span><span class="mono muted">${escapeHtml(KIND_LABEL[r.k])}</span></span><span class="mono muted">${stars}${gain}</span></a></li>`
    })
    .join('')
  return `<section class="card"><h2>${escapeHtml(title)}</h2><ul class="ref-list">${items}</ul></section>`
}

const STYLE = `*{box-sizing:border-box}body{margin:0;background:#08090c;color:#f4f5f7;font:15px/1.6 system-ui,-apple-system,sans-serif}a{color:inherit;text-decoration:none}a:hover{text-decoration:underline}.nav{border-bottom:1px solid #1e2128;padding:14px 20px;display:flex;align-items:center;justify-content:space-between;max-width:1100px;margin:0 auto}.brand{font-weight:600;letter-spacing:-.01em}.nav-links{display:flex;gap:16px;font-size:14px;color:#9ca3af}.wrap{max-width:1100px;margin:0 auto;padding:36px 20px 72px}.crumb{font-size:14px;color:#9ca3af;margin-bottom:12px}.hdr{display:flex;gap:18px;align-items:flex-start}.avatar{width:64px;height:64px;border-radius:8px;border:1px solid #1e2128;flex-shrink:0}.kicker{font:12px/1.4 ui-monospace,monospace;text-transform:uppercase;letter-spacing:.12em;color:#9ca3af;margin:0}h1{font-size:clamp(30px,5vw,48px);line-height:1.1;margin:6px 0 0;word-break:break-word;font-weight:600}.desc{color:#9ca3af;font-size:17px;max-width:68ch;margin:12px 0 0}.actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px;font-size:14px}.btn{display:inline-flex;align-items:center;padding:7px 12px;border-radius:6px;border:1px solid #272b34}.btn-primary{background:#f4f5f7;color:#08090c;border-color:#f4f5f7;font-weight:500}.badges{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;font-size:12px}.pill{padding:2px 8px;border-radius:4px;border:1px solid #272b34;color:#9ca3af}.pill-warn{border-color:#7f1d1d;color:#f87171}.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:20px;margin-top:32px}.stat{border-left:1px solid #1e2128;padding-left:14px}.stat-l{font:11px/1.3 ui-monospace,monospace;text-transform:uppercase;letter-spacing:.14em;color:#9ca3af;margin:0}.stat-v{font-size:28px;font-weight:600;margin:4px 0 0;font-variant-numeric:tabular-nums}.grid{display:grid;grid-template-columns:1fr;gap:16px;margin-top:32px}@media(min-width:900px){.grid{grid-template-columns:2fr 1fr}}.col{display:flex;flex-direction:column;gap:16px}.card{border:1px solid #1e2128;border-radius:10px;padding:18px;background:#0d0f14}.card h2{font-size:20px;margin:0 0 12px;font-weight:600}.code{display:block;overflow-x:auto;padding:10px 12px;border-radius:6px;background:#08090c;border:1px solid #1e2128;font:13px/1.5 ui-monospace,monospace}.chart{width:100%;height:auto;display:block}.topics{display:flex;flex-wrap:wrap;gap:8px}.topic{padding:4px 10px;border-radius:999px;border:1px solid #1e2128;font:12px ui-monospace,monospace;color:#9ca3af}dl{display:grid;grid-template-columns:auto 1fr;gap:8px 20px;font-size:14px;margin:0}dt{color:#9ca3af}dd{margin:0;word-break:break-word}.ref-list{list-style:none;margin:0;padding:0}.ref-list li+li{border-top:1px solid #1e2128}.ref-row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 0}.ref-main{min-width:0;display:flex;flex-direction:column}.ref-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.mono{font:12px ui-monospace,monospace}.muted{color:#9ca3af}.fg{color:#f4f5f7}.foot{margin-top:36px;font-size:12px;color:#9ca3af}`

export function renderItemHtml(p: PageData, generatedAt: string): string {
  const title = itemTitle(p)
  const description = itemDescription(p)
  const canonical = `${SITE_URL}/${p.p}/`
  const ogImg = `${SITE_URL}/og/${p.p}.png`
  const cat = categoryLabel(p.c)
  const asOfMs = Date.parse(generatedAt)
  const stale = !!p.pu && Number.isFinite(asOfMs) && asOfMs - Date.parse(p.pu) > STALE_DAYS * 86_400_000
  const install = installCommand(p)
  const [owner] = (p.repo ?? '').split('/')

  const jsonLd = [
    {
      '@context': 'https://schema.org',
      '@type': 'SoftwareSourceCode',
      name: p.n,
      url: canonical,
      ...(p.d ? { description: p.d } : {}),
      ...(p.repo ? { codeRepository: `https://github.com/${p.repo}` } : {}),
      ...(p.l ? { programmingLanguage: p.l } : {}),
      ...(p.lic ? { license: p.lic } : {}),
      ...(p.t.length ? { keywords: p.t.join(', ') } : {}),
      ...(p.cr ? { dateCreated: p.cr } : {}),
      ...(p.pu ? { dateModified: p.pu } : {}),
      ...(owner ? { author: { '@type': 'Organization', name: owner, url: `https://github.com/${owner}` } } : {}),
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Git of Anton', item: `${SITE_URL}/` },
        { '@type': 'ListItem', position: 2, name: cat, item: `${SITE_URL}/category/${p.c}/` },
        { '@type': 'ListItem', position: 3, name: p.n, item: canonical },
      ],
    },
  ]
  const safeJsonLd = JSON.stringify(jsonLd).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')

  const sourceHref = safeHttpUrl(p.u)
  const homeHref = p.home && p.home !== p.u ? safeHttpUrl(p.home) : null
  const avatarSrc = safeHttpUrl(p.a)

  const stats: string[] = []
  if (p.s) stats.push(`<div class="stat"><p class="stat-l">Stars</p><p class="stat-v">${formatStars(p.s)}</p>${p.k !== 'repo' ? '<p class="muted mono">of the repo behind it</p>' : ''}</div>`)
  if (p.repo) stats.push(`<div class="stat"><p class="stat-l">Today</p><p class="stat-v">+${formatStars(p.g.today)}</p><p class="muted mono">last 24 hours</p></div>`)
  if (p.repo) stats.push(`<div class="stat"><p class="stat-l">This week</p><p class="stat-v">+${formatStars(p.g.week)}</p></div>`)
  if (p.dl != null) stats.push(`<div class="stat"><p class="stat-l">Downloads</p><p class="stat-v">${formatStars(p.dl)}</p><p class="muted mono">per week${p.reg ? ` on ${escapeHtml(p.reg)}` : ''}</p></div>`)
  else if (p.repo) stats.push(`<div class="stat"><p class="stat-l">Forks</p><p class="stat-v">${formatStars(p.f)}</p></div>`)

  const dlRows: string[] = []
  if (p.cr) dlRows.push(`<dt>Created</dt><dd>${escapeHtml(p.cr)}</dd>`)
  if (p.pu) dlRows.push(`<dt>Last commit</dt><dd>${escapeHtml(p.pu)}</dd>`)
  if (p.seen && p.k !== 'repo') dlRows.push(`<dt>First seen</dt><dd>${escapeHtml(p.seen)}</dd>`)
  if (p.path) dlRows.push(`<dt>File</dt><dd class="mono">${escapeHtml(p.path)}</dd>`)
  if (p.s) dlRows.push(`<dt>Gained since tracking</dt><dd>+${p.g.all.toLocaleString('en-US')} ★</dd>`)
  if (p.dl != null) dlRows.push(`<dt>Weekly downloads</dt><dd>${p.dl.toLocaleString('en-US')}</dd>`)

  const badgeUrl = `${SITE_URL}/badge/${p.p}.svg`
  const badgeMd = `[![${p.n} on Git of Anton](${badgeUrl})](${canonical})`
  const updatedStr = Number.isFinite(asOfMs) ? new Date(asOfMs).toUTCString().replace(':00 GMT', ' UTC') : escapeHtml(generatedAt)
  const robotsMeta = isSitemapEligible(p) ? '' : '\n<meta name="robots" content="noindex,follow">'

  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Git of Anton</title>
<meta name="description" content="${escapeHtml(description)}">${robotsMeta}
<link rel="canonical" href="${escapeHtml(canonical)}">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${escapeHtml(canonical)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Git of Anton">
<meta property="og:image" content="${escapeHtml(ogImg)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${escapeHtml(p.n)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${escapeHtml(ogImg)}">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<script type="application/ld+json">${safeJsonLd}</script>
<style>${STYLE}</style>
</head>
<body>
<nav class="nav" aria-label="Primary">
  <a href="/" class="brand">Git of Anton</a>
  <div class="nav-links">
    <a href="/trending/">Trending</a>
    <a href="/toolbox/">Toolbox</a>
    <a href="/categories/">Categories</a>
    <a href="/search/">Search</a>
    <a href="/about/">About</a>
  </div>
</nav>
<main class="wrap">
  <nav aria-label="Breadcrumb" class="crumb">
    <a href="/">Home</a> <span aria-hidden="true">/</span> <a href="/category/${escapeHtml(p.c)}/">${escapeHtml(cat)}</a>
  </nav>
  <header class="hdr">
    ${avatarSrc ? `<img src="${escapeHtml(avatarSrc)}" alt="" width="64" height="64" class="avatar">` : ''}
    <div>
      <p class="kicker">${escapeHtml(KIND_LABEL[p.k])}${p.repo && p.k !== 'repo' ? ` · ${escapeHtml(p.repo)}` : ''}</p>
      <h1>${escapeHtml(p.n)}</h1>
      ${p.d ? `<p class="desc">${escapeHtml(p.d)}</p>` : ''}
      <div class="actions">
        ${sourceHref ? `<a href="${escapeHtml(sourceHref)}" target="_blank" rel="noopener" class="btn btn-primary">Open source</a>` : ''}
        ${homeHref ? `<a href="${escapeHtml(homeHref)}" target="_blank" rel="noopener nofollow" class="btn">Website</a>` : ''}
        <a href="/category/${escapeHtml(p.c)}/" class="btn">${escapeHtml(cat)}</a>
        ${p.l ? `<span class="btn muted">${escapeHtml(p.l)}</span>` : ''}
        ${p.lic ? `<span class="btn muted">${escapeHtml(p.lic)}</span>` : ''}
      </div>
      ${p.flag || p.arch || stale ? `<div class="badges">${p.flag ? `<span class="pill pill-warn">${escapeHtml(p.flag)}</span>` : ''}${p.arch ? '<span class="pill">Archived</span>' : ''}${stale && !p.arch ? `<span class="pill">No commits since ${escapeHtml(p.pu!)}</span>` : ''}</div>` : ''}
    </div>
  </header>
  ${stats.length ? `<section class="stats">${stats.join('')}</section>` : ''}
  <div class="grid">
    <div class="col">
      ${install ? `<section class="card"><h2>${escapeHtml(install.label)}</h2><code class="code">${escapeHtml(install.cmd)}</code>${p.pk && p.k === 'mcp' ? `<p class="mono muted">Package: ${escapeHtml(p.pk)}${p.reg ? ` (${escapeHtml(p.reg)})` : ''}</p>` : ''}</section>` : p.rm ? '<section class="card"><p class="muted">Hosted MCP server: connect to it from your client using the endpoint on its source page.</p></section>' : ''}
      ${p.repo ? `<section class="card"><h2>Star growth</h2>${renderChart(p.hist, p.g.today)}</section>` : ''}
      ${p.t.length ? `<div class="topics">${p.t.map((t) => `<a href="https://github.com/topics/${encodeURIComponent(t)}" target="_blank" rel="noopener" class="topic">#${escapeHtml(t)}</a>`).join('')}</div>` : ''}
      ${dlRows.length ? `<section class="card"><dl>${dlRows.join('')}</dl></section>` : ''}
    </div>
    <aside class="col">
      <section class="card">
        <h2>Embed badge</h2>
        <p><img src="/badge/${escapeHtml(p.p)}.svg?preview=1" alt="${escapeHtml(p.n)} badge" height="20"></p>
        <code class="code">${escapeHtml(badgeMd)}</code>
      </section>
      ${renderRefList('From the same repo', p.same)}
      ${renderRefList(`${p.n} alternatives`, p.similar)}
    </aside>
  </div>
  <p class="foot">Updated ${updatedStr} · description from the project itself</p>
</main>
</body>
</html>`
}

// Bounded per-isolate LRU cache of parsed shards so memory stays well under Worker isolate limits.
const shardCache = new Map<number, Promise<PageShard>>()

/** Tests only: forget cached page shards. */
export const clearPageCache = () => shardCache.clear()

export async function loadPageEntry(
  assets: Fetcher,
  origin: string,
  path: string,
): Promise<{ entry: PageShardEntry; generatedAt: string } | null> {
  const n = pageShardOf(path)
  let p = shardCache.get(n)
  if (p) {
    // Refresh LRU position.
    shardCache.delete(n)
    shardCache.set(n, p)
  } else {
    if (shardCache.size >= MAX_CACHED_SHARDS) {
      const oldest = shardCache.keys().next().value
      if (oldest !== undefined) shardCache.delete(oldest)
    }
    p = assets.fetch(new Request(`${origin}/data/pages/${String(n).padStart(4, '0')}.json`)).then(async (r) => {
      if (!r.ok) throw new Error(`page shard ${n}: ${r.status}`)
      return (await r.json()) as PageShard
    })
    p.catch(() => shardCache.delete(n))
    shardCache.set(n, p)
  }
  const shard = await p
  if (!Object.hasOwn(shard.e, path)) return null
  return { entry: shard.e[path], generatedAt: shard.g }
}

export async function notFoundResponse(assets: Fetcher, origin: string): Promise<Response> {
  try {
    const res = await assets.fetch(new Request(`${origin}/404.html`))
    if (res.ok) {
      const body = await res.text()
      return new Response(body, {
        status: 404,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': NOT_FOUND_CACHE_CONTROL, 'x-content-type-options': 'nosniff' },
      })
    }
  } catch {
    // Fall through to minimal 404 HTML.
  }
  return new Response(
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Not found · Git of Anton</title><style>${STYLE}</style></head><body><main class="wrap"><h1>Page not found</h1><p class="desc">The page you requested does not exist.</p><p class="actions"><a href="/" class="btn btn-primary">Back to Git of Anton</a></p></main></body></html>`,
    {
      status: 404,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': NOT_FOUND_CACHE_CONTROL, 'x-content-type-options': 'nosniff' },
    },
  )
}
