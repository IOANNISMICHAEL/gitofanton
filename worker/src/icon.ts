// App icon proxy & resizer (phase 5): GET /icon/<owner>/<repo>.png -> 128x128 PNG.
// Looks up the repo in /data/apps.json (ASSETS, cached per isolate) and only ever fetches the
// iconPath recorded there from raw.githubusercontent.com — never a path from the request.
// Any failure or unknown repo redirects (302) to the GitHub owner avatar or /og.png.
import { parseIconPath } from './paths.ts'

export const ICON_CACHE = 'public, max-age=86400'
const FALLBACK_CACHE = 'public, max-age=3600'
const DAY_MS = 86_400_000
const MAX_ICON_BYTES = 5 * 1024 * 1024 // 5 MB

const RASTER_EXT = /\.(?:png|webp|jpe?g)$/i
const SAFE_PATH_SEG = /^[A-Za-z0-9._-]+$/

type AppRecord = {
  n: string
  icon?: string | null
  iconPath?: string | null
  a?: string | null
}

type AppsFile = {
  apps?: AppRecord[]
}

// Static assets change only with a deploy, which starts new isolates.
let appsIndexPromise: Promise<Map<string, AppRecord>> | null = null

/** Tests only: clear the cached apps.json index. */
export const clearAppsCache = () => {
  appsIndexPromise = null
}

function isSafeIconPath(path: string): boolean {
  if (!path || path.length > 200 || path.startsWith('/') || path.includes('\\')) return false
  if (!RASTER_EXT.test(path)) return false
  const segs = path.split('/')
  if (segs.length > 8) return false
  return segs.every((s) => s.length > 0 && s !== '.' && s !== '..' && SAFE_PATH_SEG.test(s))
}

function loadAppsIndex(assets: Fetcher, origin: string): Promise<Map<string, AppRecord>> {
  if (!appsIndexPromise) {
    appsIndexPromise = assets.fetch(new Request(`${origin}/data/apps.json`)).then(async (r) => {
      if (!r.ok) throw new Error(`apps.json: ${r.status}`)
      const data = (await r.json()) as AppsFile
      const map = new Map<string, AppRecord>()
      for (const app of data.apps ?? []) {
        if (app && typeof app.n === 'string' && app.n.includes('/')) {
          map.set(app.n.toLowerCase(), app)
        }
      }
      return map
    })
    appsIndexPromise.catch(() => {
      appsIndexPromise = null
    })
  }
  return appsIndexPromise
}

function avatarRedirect(origin: string, owner?: string): Response {
  const target = owner ? `https://avatars.githubusercontent.com/${owner}?s=128` : `${origin}/og.png`
  return new Response(null, {
    status: 302,
    headers: {
      location: target,
      'cache-control': FALLBACK_CACHE,
    },
  })
}

export async function handleIcon(
  request: Request,
  env: { ASSETS: Fetcher; IMAGES: ImagesBinding },
  ctx: ExecutionContext,
  url: URL,
  cache: Cache = caches.default,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { 'cache-control': 'no-store' } })
  }

  const parsed = parseIconPath(url.pathname)
  if (!parsed) {
    return new Response('Bad Request', {
      status: 400,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  const cacheKey = `${url.origin}/icon/${parsed.key}.png?d=${Math.floor(Date.now() / DAY_MS)}`
  const hit = await cache.match(cacheKey).catch(() => undefined)
  if (hit) {
    return request.method === 'HEAD' ? new Response(null, { status: hit.status, headers: hit.headers }) : hit
  }

  let entry: AppRecord | undefined
  try {
    const index = await loadAppsIndex(env.ASSETS, url.origin)
    entry = index.get(parsed.key)
  } catch {
    return avatarRedirect(url.origin, parsed.owner)
  }

  if (!entry || !entry.iconPath || !isSafeIconPath(entry.iconPath)) {
    return avatarRedirect(url.origin, parsed.owner)
  }

  const rawUrl = `https://raw.githubusercontent.com/${entry.n}/HEAD/${entry.iconPath}`
  try {
    const upstream = await fetch(rawUrl, {
      headers: { 'user-agent': 'git-of-anton-worker' },
    })
    if (!upstream.ok || !upstream.body) return avatarRedirect(url.origin, parsed.owner)
    const ct = (upstream.headers.get('content-type') ?? '').toLowerCase()
    if (ct.includes('svg')) return avatarRedirect(url.origin, parsed.owner)
    const cl = upstream.headers.get('content-length')
    if (cl !== null) {
      const bytes = Number(cl)
      if (!Number.isFinite(bytes) || bytes < 0 || bytes > MAX_ICON_BYTES) {
        await upstream.body.cancel().catch(() => {})
        return avatarRedirect(url.origin, parsed.owner)
      }
    }

    const transformed = await env.IMAGES
      .input(upstream.body)
      .transform({ width: 128, height: 128, fit: 'contain' })
      .output({ format: 'image/png' })
    const buf = await transformed.response().arrayBuffer()
    if (buf.byteLength < 64) return avatarRedirect(url.origin, parsed.owner)

    const res = new Response(buf, {
      status: 200,
      headers: {
        'content-type': 'image/png',
        'cache-control': ICON_CACHE,
        'x-content-type-options': 'nosniff',
      },
    })
    if (request.method === 'GET') {
      ctx.waitUntil(cache.put(cacheKey, res.clone()).catch(() => {}))
    }
    return request.method === 'HEAD' ? new Response(null, { status: 200, headers: res.headers }) : res
  } catch {
    return avatarRedirect(url.origin, parsed.owner)
  }
}
