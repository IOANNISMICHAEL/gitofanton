// Public post draft and video endpoints (Phase 6 step 5):
//   GET|HEAD /api/posts/<YYYY-MM-DD>      -> KV `post:<date>` JSON (cache 5 min)
//   GET|HEAD /api/posts/latest            -> latest post JSON (via KV `post:latest` or `post:` listing)
//   GET|HEAD /media/posts/<YYYY-MM-DD>.mp4 -> KV `postvideo:<date>` MP4 with HEAD + HTTP Range support
// Strict path validation ensures no other KV keys (e.g. state, urls, featured, snapshots) are ever readable.

export const POST_JSON_CACHE = 'public, max-age=300'
export const POST_VIDEO_CACHE = 'public, max-age=3600'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const POST_API_RE = /^\/api\/posts\/(\d{4}-\d{2}-\d{2})$/
const POST_MEDIA_RE = /^\/media\/posts\/(\d{4}-\d{2}-\d{2})\.mp4$/
const POST_KEY_RE = /^post:(\d{4}-\d{2}-\d{2})$/

export function isValidPostDate(date: string): boolean {
  if (!DATE_RE.test(date)) return false
  const ms = Date.parse(`${date}T00:00:00Z`)
  if (!Number.isFinite(ms)) return false
  return new Date(ms).toISOString().slice(0, 10) === date
}

export function parsePostApiPath(pathname: string): { kind: 'latest' } | { kind: 'date'; date: string } | null {
  if (pathname === '/api/posts/latest') return { kind: 'latest' }
  const m = pathname.match(POST_API_RE)
  if (!m) return null
  return isValidPostDate(m[1]) ? { kind: 'date', date: m[1] } : null
}

export function parsePostMediaPath(pathname: string): string | null {
  const m = pathname.match(POST_MEDIA_RE)
  if (!m) return null
  return isValidPostDate(m[1]) ? m[1] : null
}

export type ByteRange = { start: number; end: number }

/**
 * Parse a single HTTP `Range: bytes=...` header against a resource of `total` bytes.
 * Returns:
 *   - `null` if no Range header was supplied
 *   - `'invalid'` if the Range header is malformed or unsatisfiable (caller returns 416)
 *   - `{ start, end }` (inclusive) for a valid single byte range (caller returns 206)
 */
export function parseByteRange(header: string | null, total: number): ByteRange | 'invalid' | null {
  if (header === null) return null
  const trimmed = header.trim()
  if (!trimmed.toLowerCase().startsWith('bytes=')) return 'invalid'
  const spec = trimmed.slice('bytes='.length).trim()
  if (!spec || spec.includes(',') || total <= 0) return 'invalid'

  const m = spec.match(/^(\d*)-(\d*)$/)
  if (!m) return 'invalid'
  const [, rawStart, rawEnd] = m
  if (!rawStart && !rawEnd) return 'invalid'

  if (!rawStart) {
    // Suffix range: bytes=-N (last N bytes)
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid'
    const start = Math.max(0, total - suffix)
    return { start, end: total - 1 }
  }

  const start = Number(rawStart)
  if (!Number.isSafeInteger(start) || start < 0 || start >= total) return 'invalid'

  if (!rawEnd) {
    return { start, end: total - 1 }
  }

  const end = Number(rawEnd)
  if (!Number.isSafeInteger(end) || end < start) return 'invalid'
  return { start, end: Math.min(end, total - 1) }
}

const jsonNotFound = () =>
  Response.json({ error: 'not_found' }, { status: 404, headers: { 'cache-control': 'no-store' } })

const methodNotAllowed = () =>
  new Response(null, {
    status: 405,
    headers: { allow: 'GET, HEAD', 'cache-control': 'no-store' },
  })

async function resolveLatestDate(kv: KVNamespace): Promise<string | null> {
  const raw = await kv.get('post:latest', 'text')
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { date?: unknown } | string
      const d = typeof parsed === 'string' ? parsed : typeof parsed?.date === 'string' ? parsed.date : null
      if (d && isValidPostDate(d)) return d
    } catch {
      const trimmed = raw.trim()
      if (isValidPostDate(trimmed)) return trimmed
    }
  }

  // Fallback when `post:latest` has not been written yet: scan `post:` date keys only.
  if (typeof kv.list !== 'function') return null
  const listed = await kv.list({ prefix: 'post:' })
  let latest: string | null = null
  for (const k of listed.keys) {
    const m = k.name.match(POST_KEY_RE)
    if (!m || !isValidPostDate(m[1])) continue
    if (!latest || m[1] > latest) latest = m[1]
  }
  return latest
}

export async function handlePostApi(
  request: Request,
  env: { STATE?: KVNamespace },
  url: URL,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed()
  const parsed = parsePostApiPath(url.pathname)
  if (!parsed || !env.STATE) return jsonNotFound()

  const date = parsed.kind === 'latest' ? await resolveLatestDate(env.STATE) : parsed.date
  if (!date) return jsonNotFound()

  const body = await env.STATE.get(`post:${date}`, 'text')
  if (body === null) return jsonNotFound()

  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': POST_JSON_CACHE,
    'x-content-type-options': 'nosniff',
  }
  return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers })
}

export async function handlePostMedia(
  request: Request,
  env: { STATE?: KVNamespace },
  url: URL,
): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed()
  const date = parsePostMediaPath(url.pathname)
  if (!date || !env.STATE) {
    return new Response('Not Found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  const buf = await env.STATE.get(`postvideo:${date}`, 'arrayBuffer')
  if (buf === null) {
    return new Response('Not Found', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    })
  }

  const total = buf.byteLength
  const range = parseByteRange(request.headers.get('range'), total)

  if (range === 'invalid') {
    return new Response(null, {
      status: 416,
      headers: {
        'content-range': `bytes */${total}`,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
      },
    })
  }

  if (range) {
    const length = range.end - range.start + 1
    const slice = request.method === 'HEAD' ? null : buf.slice(range.start, range.end + 1)
    return new Response(slice, {
      status: 206,
      headers: {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        'content-range': `bytes ${range.start}-${range.end}/${total}`,
        'content-length': String(length),
        'cache-control': POST_VIDEO_CACHE,
        'x-content-type-options': 'nosniff',
      },
    })
  }

  return new Response(request.method === 'HEAD' ? null : buf, {
    status: 200,
    headers: {
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      'content-length': String(total),
      'cache-control': POST_VIDEO_CACHE,
      'x-content-type-options': 'nosniff',
    },
  })
}
