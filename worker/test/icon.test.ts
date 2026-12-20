// Phase 5: Worker /icon/<owner>/<repo>.png route tests.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.ts'
import { clearAppsCache } from '../src/icon.ts'
import { parseIconPath } from '../src/paths.ts'

const ORIGIN = 'https://gitofanton.com'
const RESIZED_PNG = new Uint8Array(128).fill(5)

type AppRow = { n: string; icon?: string | null; iconPath?: string | null; a?: string | null }

function setup(
  apps: AppRow[] | null,
  opts: {
    upstreamStatus?: number
    upstreamType?: string
    upstreamContentLength?: string
    imagesThrows?: boolean
  } = {},
) {
  clearAppsCache()
  const store = new Map<string, Response>()
  ;(globalThis as unknown as { caches: unknown }).caches = {
    default: {
      match: async (k: string) => store.get(k)?.clone(),
      put: async (k: string, r: Response) => void store.set(k, r),
    },
  }

  const assetCalls: string[] = []
  const ASSETS = {
    fetch: async (req: Request) => {
      const u = new URL(req.url)
      assetCalls.push(u.pathname)
      if (u.pathname === '/data/apps.json' && apps !== null) {
        return Response.json({ generatedAt: '2026-12-20T00:00:00Z', apps })
      }
      return new Response('not found', { status: 404 })
    },
  }

  const transforms: unknown[] = []
  const IMAGES = {
    input: () => ({
      transform(t: unknown) {
        transforms.push(t)
        return {
          async output() {
            if (opts.imagesThrows) throw new Error('IMAGES_TRANSFORM_ERROR 9412')
            return { response: () => new Response(RESIZED_PNG, { headers: { 'content-type': 'image/png' } }) }
          },
        }
      },
    }),
  }

  const fetchCalls: string[] = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    fetchCalls.push(url)
    const headers: Record<string, string> = { 'content-type': opts.upstreamType ?? 'image/png' }
    if (opts.upstreamContentLength !== undefined) headers['content-length'] = opts.upstreamContentLength
    return new Response(new Uint8Array(100).fill(3), {
      status: opts.upstreamStatus ?? 200,
      headers,
    })
  }) as typeof fetch

  const waits: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException() {} }
  const env = { ASSETS, IMAGES } as never
  const call = async (path: string, init?: RequestInit) => {
    const res = await worker.fetch(new Request(`${ORIGIN}${path}`, init) as never, env, ctx as never)
    await Promise.all(waits)
    return res as unknown as Response
  }
  const restore = () => {
    globalThis.fetch = origFetch
  }
  return { call, assetCalls, fetchCalls, transforms, store, restore }
}

test('parseIconPath accepts valid lowercase owner/repo.png and rejects bad shapes', () => {
  assert.deepEqual(parseIconPath('/icon/acme/my-app.png'), { owner: 'acme', repo: 'my-app', key: 'acme/my-app' })
  assert.deepEqual(parseIconPath('/icon/user123/next.js.png'), { owner: 'user123', repo: 'next.js', key: 'user123/next.js' })

  const bad = [
    '/icon/acme/app.svg',
    '/icon/../secret.png',
    '/icon/acme/..%2fsecret.png',
    '/icon/Acme/App.png',
    '/icon/acme/app/extra.png',
    '/icon/acme.png',
    '/icon/-bad/app.png',
    '/icon/acme/.hidden.png',
    '/icon/acme/app%20name.png',
  ]
  for (const p of bad) assert.equal(parseIconPath(p), null, p)
})

test('GET /icon/ returns 400 on bad path shape without hitting ASSETS or GitHub', async () => {
  const s = setup([{ n: 'acme/app', icon: '/icon/acme/app.png', iconPath: 'icon.png' }])
  try {
    const res = await s.call('/icon/acme/../secret.png')
    assert.equal(res.status, 400)
    assert.equal(s.assetCalls.length, 0)
    assert.equal(s.fetchCalls.length, 0)
  } finally {
    s.restore()
  }
})

test('GET /icon/ redirects unknown repo to GitHub avatar and never fetches raw.githubusercontent.com', async () => {
  const s = setup([{ n: 'acme/known', icon: '/icon/acme/known.png', iconPath: 'icon.png' }])
  try {
    const res = await s.call('/icon/other/unknown.png')
    assert.equal(res.status, 302)
    assert.equal(res.headers.get('location'), 'https://avatars.githubusercontent.com/other?s=128')
    assert.equal(s.fetchCalls.length, 0)
  } finally {
    s.restore()
  }
})

test('GET /icon/ never fetches an unsafe or SVG iconPath from apps.json', async () => {
  const s = setup([
    { n: 'acme/traversal', icon: '/icon/acme/traversal.png', iconPath: '../../etc/passwd.png' },
    { n: 'acme/svgicon', icon: '/icon/acme/svgicon.png', iconPath: 'logo.svg' },
  ])
  try {
    const r1 = await s.call('/icon/acme/traversal.png')
    assert.equal(r1.status, 302)
    assert.equal(r1.headers.get('location'), 'https://avatars.githubusercontent.com/acme?s=128')

    const r2 = await s.call('/icon/acme/svgicon.png')
    assert.equal(r2.status, 302)
    assert.equal(r2.headers.get('location'), 'https://avatars.githubusercontent.com/acme?s=128')

    assert.equal(s.fetchCalls.length, 0)
  } finally {
    s.restore()
  }
})

test('GET /icon/ fetches only the recorded iconPath, resizes to 128x128 PNG, and caches in caches.default', async () => {
  const s = setup([{ n: 'Acme/MyApp', icon: '/icon/acme/myapp.png', iconPath: 'assets/icon.png' }])
  try {
    const r1 = await s.call('/icon/acme/myapp.png?ignored=1')
    assert.equal(r1.status, 200)
    assert.equal(r1.headers.get('content-type'), 'image/png')
    assert.equal(r1.headers.get('cache-control'), 'public, max-age=86400')
    assert.deepEqual(s.fetchCalls, ['https://raw.githubusercontent.com/Acme/MyApp/HEAD/assets/icon.png'])
    assert.deepEqual(s.transforms, [{ width: 128, height: 128, fit: 'contain' }])

    // Second request with a different query string hits caches.default without fetching GitHub again.
    const r2 = await s.call('/icon/acme/myapp.png?bust=2')
    assert.equal(r2.status, 200)
    assert.equal(s.fetchCalls.length, 1)
    assert.equal(s.transforms.length, 1)
  } finally {
    s.restore()
  }
})

test('GET /icon/ redirects to avatar when upstream fails, returns SVG, or Images throws', async () => {
  const s1 = setup([{ n: 'acme/app', icon: '/icon/acme/app.png', iconPath: 'icon.png' }], { upstreamStatus: 404 })
  try {
    const r = await s1.call('/icon/acme/app.png')
    assert.equal(r.status, 302)
    assert.equal(r.headers.get('location'), 'https://avatars.githubusercontent.com/acme?s=128')
  } finally {
    s1.restore()
  }

  const s2 = setup([{ n: 'acme/app', icon: '/icon/acme/app.png', iconPath: 'icon.png' }], { upstreamType: 'image/svg+xml' })
  try {
    const r = await s2.call('/icon/acme/app.png')
    assert.equal(r.status, 302)
    assert.equal(r.headers.get('location'), 'https://avatars.githubusercontent.com/acme?s=128')
  } finally {
    s2.restore()
  }

  const s3 = setup([{ n: 'acme/app', icon: '/icon/acme/app.png', iconPath: 'icon.png' }], { imagesThrows: true })
  try {
    const r = await s3.call('/icon/acme/app.png')
    assert.equal(r.status, 302)
    assert.equal(r.headers.get('location'), 'https://avatars.githubusercontent.com/acme?s=128')
  } finally {
    s3.restore()
  }
})

test('GET /icon/ redirects to avatar when upstream content-length exceeds 5 MB', async () => {
  const s = setup([{ n: 'acme/huge', icon: '/icon/acme/huge.png', iconPath: 'icon.png' }], {
    upstreamContentLength: String(6 * 1024 * 1024),
  })
  try {
    const r = await s.call('/icon/acme/huge.png')
    assert.equal(r.status, 302)
    assert.equal(r.headers.get('location'), 'https://avatars.githubusercontent.com/acme?s=128')
    assert.equal(s.transforms.length, 0)
  } finally {
    s.restore()
  }
})
