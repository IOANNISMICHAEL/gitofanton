import { BADGE_CACHE, badgeSvg, themeOf } from './badge.ts'
import { loadCard } from './cards.ts'
import { record } from './events.ts'
import { fallback, ogImage, redirectFallback } from './og.ts'
import { ITEM_KINDS, LIST_KINDS, clickRoute, githubRepo, normalizePagePath, parseCardPath } from './paths.ts'

export interface Env {
  ASSETS: Fetcher
  IMAGES: ImagesBinding
  EVENTS?: AnalyticsEngineDataset
}

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

const CARD_KINDS = [...ITEM_KINDS, ...LIST_KINDS]
const DAY_MS = 86_400_000
const MAX_BEACON_BYTES = 1024

async function badge(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const path = parseCardPath(url.pathname, '/badge/', '.svg', ITEM_KINDS)
  const theme = themeOf(url.searchParams.get('theme'))
  // Counted only for items in the card data; the site's own embed preview (?preview=1) is not a README load.
  const count = () => {
    if (path && !url.searchParams.has('preview')) record(env.EVENTS, 'badge', path, theme)
  }
  const cache = caches.default
  // Path, theme and day only: other query strings can't add cache entries.
  const key = `${url.origin}/badge/${path ?? '_'}.svg?theme=${theme}&d=${Math.floor(Date.now() / DAY_MS)}`
  const hit = await cache.match(key).catch(() => undefined)
  if (hit) {
    if (hit.headers.get('x-known') === '1') count()
    return hit
  }
  const card = path ? await loadCard(env.ASSETS, url.origin, path).catch(() => null) : null
  if (card) count()
  const res = new Response(badgeSvg(card?.b, theme), {
    headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': BADGE_CACHE, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" },
  })
  const stored = res.clone()
  stored.headers.set('x-known', card ? '1' : '0')
  ctx.waitUntil(cache.put(key, stored).catch(() => {}))
  return res
}

/** The body as text, or null once it passes `max` bytes (stops reading there, chunked bodies too). */
async function readCapped(request: Request, max: number): Promise<string | null> {
  if (Number(request.headers.get('content-length') ?? 0) > max) return null
  if (!request.body) return ''
  const reader = request.body.getReader()
  const parts: Uint8Array[] = []
  let n = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    n += value.byteLength
    if (n > max) {
      await reader.cancel().catch(() => {})
      return null
    }
    parts.push(value)
  }
  const buf = new Uint8Array(n)
  let o = 0
  for (const p of parts) (buf.set(p, o), (o += p.byteLength))
  return new TextDecoder().decode(buf)
}

/** Same-site browser requests only: sendBeacon always sends Origin (and Sec-Fetch-Site). Absent = rejected. */
function sameSite(request: Request, url: URL) {
  const site = request.headers.get('sec-fetch-site')
  const origin = request.headers.get('origin')
  if (site !== null && site !== 'same-origin') return false
  if (origin !== null && origin !== url.origin) return false
  return site !== null || origin !== null
}

/** POST /api/click (navigator.sendBeacon): { p: page path, u: GitHub URL }. 204 for valid shapes; counted only for known repos. */
async function click(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
  if (!sameSite(request, url)) return json({ error: 'forbidden' }, 403)
  const text = await readCapped(request, MAX_BEACON_BYTES)
  if (text === null) return json({ error: 'too_large' }, 413)
  let body: { p?: unknown; u?: unknown }
  try {
    body = JSON.parse(text) as typeof body
  } catch {
    return json({ error: 'bad_request' }, 400)
  }
  const page = normalizePagePath(body?.p)
  const repo = githubRepo(body?.u)
  if (page === null || !repo) return json({ error: 'bad_request' }, 400)
  const done = () => new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
  // Counted only for a repo in the card data (pipeline/src/cards.ts repoKeys) and a fixed route name, so
  // rows stay bounded by known pages x known repos. Shard reads are cached per isolate.
  const route = clickRoute(page)
  if (!route || !repo.includes('/')) return done()
  const known = await loadCard(env.ASSETS, url.origin, `gh/${repo}`).catch(() => null)
  if (!known) return done()
  // An item page is stored by its own path when it is in the card data, else as "item".
  const item = route === 'item' && (await loadCard(env.ASSETS, url.origin, page).catch(() => null)) ? page : null
  record(env.EVENTS, 'click', item ?? route, repo)
  return done()
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname.startsWith('/og/')) {
      try {
        const path = parseCardPath(url.pathname, '/og/', '.png', CARD_KINDS)
        if (!path) return await fallback(env, url.origin)
        return await ogImage(env, url.origin, path, ctx, caches.default)
      } catch {
        return redirectFallback(url.origin)
      }
    }

    if (url.pathname.startsWith('/badge/')) return badge(request, env, ctx, url)

    if (url.pathname === '/api/click') return click(request, env, url)

    if (url.pathname.startsWith('/api/')) {
      // /api/contact lands in M7.
      return json({ error: 'not_found' }, 404)
    }

    return env.ASSETS.fetch(request)
  },
} satisfies ExportedHandler<Env>
