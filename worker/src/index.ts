import { BADGE_CACHE, badgeSvg, themeOf } from './badge.ts'
import { loadCard } from './cards.ts'
import { record } from './events.ts'
import { handleIcon } from './icon.ts'
import { handleMcp } from './mcp.ts'
import { handlePostApi, handlePostMedia } from './posts.ts'
import { MAX_CONFIRM_BYTES, MAX_SUBSCRIBE_BYTES, confirmPage, confirmSubscription, subscribe } from './subscribe.ts'
import { fallback, ogImage, redirectFallback } from './og.ts'
import { PAGE_CACHE_CONTROL, REDIRECT_CACHE_CONTROL, isRedirect, loadPageEntry, notFoundResponse, renderItemHtml } from './pages.ts'
import { ITEM_KINDS, LIST_KINDS, clickRoute, githubRepo, normalizePagePath, parseCardPath, parseItemPath } from './paths.ts'

export interface Env {
  ASSETS: Fetcher
  IMAGES: ImagesBinding
  EVENTS?: AnalyticsEngineDataset
  MCP_RATE_LIMITER?: RateLimit
  DB?: D1Database
  STATE?: KVNamespace
  TURNSTILE_SECRET?: string
  RESEND_API_KEY?: string
  RESEND_AUDIENCE_ID?: string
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

/** POST /api/subscribe: see subscribe.ts. Errors never say whether an address is already on the list. */
async function subscribeRoute(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
  if (!sameSite(request, url)) return json({ error: 'forbidden' }, 403)
  const text = await readCapped(request, MAX_SUBSCRIBE_BYTES)
  if (text === null) return json({ error: 'too_large' }, 413)
  try {
    const r = await subscribe(env, text, request.headers.get('cf-connecting-ip'), url.hostname, new Date(), ctx)
    return json(r.body, r.status)
  } catch {
    return json({ error: 'unavailable' }, 503)
  }
}

/** GET /api/confirm?t=<token> shows confirmation button; POST /api/confirm performs double opt-in confirmation. */
async function confirmRoute(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return new Response('Method not allowed', {
      status: 405,
      headers: { allow: 'GET, POST', 'cache-control': 'no-store' },
    })
  }
  try {
    if (request.method === 'GET') {
      return await confirmPage(env, url.searchParams.get('t'))
    }
    const capped = await readCapped(request, MAX_CONFIRM_BYTES)
    if (capped === null) {
      return new Response('Payload too large', {
        status: 413,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      })
    }
    const token = new URLSearchParams(capped.trim()).get('t') ?? url.searchParams.get('t')
    return await confirmSubscription(env, token)
  } catch {
    return new Response('Temporarily unavailable', {
      status: 503,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname.startsWith('/og/')) {
      try {
        const path = parseCardPath(url.pathname, '/og/', '.png', CARD_KINDS)
        if (!path) return await fallback(env, url.origin)
        return await ogImage(env, url.origin, path, ctx, caches.default, request.headers.get('user-agent'))
      } catch {
        return redirectFallback(url.origin)
      }
    }

    if (url.pathname.startsWith('/badge/')) return badge(request, env, ctx, url)

    if (url.pathname.startsWith('/icon/')) return handleIcon(request, env, ctx, url, caches.default)

    if (url.pathname === '/mcp') return handleMcp(request, env, url)

    if (url.pathname.startsWith('/media/')) return handlePostMedia(request, env, url)

    if (url.pathname.startsWith('/api/posts/')) return handlePostApi(request, env, url)

    if (url.pathname === '/api/click') return click(request, env, url)

    if (url.pathname === '/api/subscribe') return subscribeRoute(request, env, ctx, url)

    if (url.pathname === '/api/confirm') return confirmRoute(request, env, url)

    if (url.pathname.startsWith('/api/')) {
      // /api/contact lands in M7.
      return json({ error: 'not_found' }, 404)
    }

    // Long-tail item pages and permanent-URL redirects (phase 2 steps 3-4).
    // With assets.not_found_handling="none", static assets are served directly without invoking
    // the Worker; only requests with no matching static file reach here.
    // Build files (CSS/JS) reach here only while a deploy is still spreading. Never cache that miss:
    // a cached 404 leaves the site unstyled for minutes at the edge and for hours in the browser.
    if (url.pathname.startsWith('/_next/')) {
      return new Response(request.method === 'HEAD' ? null : 'Not found', {
        status: 404,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      })
    }

    if (request.method === 'GET' || request.method === 'HEAD') {
      const item = parseItemPath(url.pathname)
      const kindBucket = item ? item.path.split('/')[0] : 'other'
      const cache = caches.default
      // Keyed on pathname only so query strings cannot bust the edge cache.
      const cacheKey = `${url.origin}${url.pathname}`
      const hit = await cache.match(cacheKey).catch(() => undefined)
      if (hit) {
        if (hit.status === 200) record(env.EVENTS, 'page', kindBucket, 'hit')
        else if (hit.status === 301) record(env.EVENTS, 'redirect', kindBucket, 'hit')
        // Do not record notfound cache hits (only misses) so probe floods cannot exhaust Analytics Engine points.
        return request.method === 'HEAD' ? new Response(null, { status: hit.status, headers: hit.headers }) : hit
      }
      if (item) {
        let found: Awaited<ReturnType<typeof loadPageEntry>>
        try {
          found = await loadPageEntry(env.ASSETS, url.origin, item.path)
        } catch {
          // Shard fetch error: never return a cached 404 for a page that may exist.
          return new Response(request.method === 'HEAD' ? null : 'Service temporarily unavailable', {
            status: 503,
            headers: {
              'content-type': 'text/plain; charset=utf-8',
              'cache-control': 'no-store',
              'retry-after': '60',
            },
          })
        }
        if (found) {
          if (isRedirect(found.entry)) {
            const loc = `${url.origin}/${found.entry.to}/`
            const res = new Response(null, {
              status: 301,
              headers: { location: loc, 'cache-control': REDIRECT_CACHE_CONTROL },
            })
            record(env.EVENTS, 'redirect', kindBucket, 'moved')
            if (request.method === 'GET') ctx.waitUntil(cache.put(cacheKey, res.clone()).catch(() => {}))
            return res
          }
          if (!item.hasTrailingSlash) {
            const res = new Response(null, {
              status: 301,
              headers: { location: `${url.origin}/${item.path}/`, 'cache-control': REDIRECT_CACHE_CONTROL },
            })
            record(env.EVENTS, 'redirect', kindBucket, 'slash')
            if (request.method === 'GET') ctx.waitUntil(cache.put(cacheKey, res.clone()).catch(() => {}))
            return res
          }
          const html = renderItemHtml(found.entry, found.generatedAt)
          const res = new Response(request.method === 'HEAD' ? null : html, {
            status: 200,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': PAGE_CACHE_CONTROL,
              'x-content-type-options': 'nosniff',
            },
          })
          record(env.EVENTS, 'page', kindBucket, 'miss')
          if (request.method === 'GET') ctx.waitUntil(cache.put(cacheKey, res.clone()).catch(() => {}))
          return res
        }
      }
      const res = await notFoundResponse(env.ASSETS, url.origin)
      record(env.EVENTS, 'notfound', kindBucket, 'miss')
      if (request.method === 'GET') ctx.waitUntil(cache.put(cacheKey, res.clone()).catch(() => {}))
      return request.method === 'HEAD' ? new Response(null, { status: 404, headers: res.headers }) : res
    }

    return env.ASSETS.fetch(request)
  },
} satisfies ExportedHandler<Env>
