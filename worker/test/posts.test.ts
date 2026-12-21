import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.ts'
import {
  POST_JSON_CACHE,
  POST_VIDEO_CACHE,
  isValidPostDate,
  parseByteRange,
  parsePostApiPath,
  parsePostCoverPath,
  parsePostMediaPath,
  parsePostSheetPath,
} from '../src/posts.ts'

const ORIGIN = 'https://gitofanton.com'

function setup(kvEntries: Record<string, string | Uint8Array>) {
  const reads: string[] = []
  const store = new Map<string, string | Uint8Array>(Object.entries(kvEntries))
  const STATE = {
    get: async (key: string, type?: string) => {
      reads.push(key)
      const v = store.get(key)
      if (v === undefined) return null
      if (type === 'arrayBuffer') {
        if (typeof v === 'string') {
          const enc = new TextEncoder().encode(v)
          return enc.buffer.slice(enc.byteOffset, enc.byteOffset + enc.byteLength)
        }
        return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)
      }
      return typeof v === 'string' ? v : new TextDecoder().decode(v)
    },
    list: async ({ prefix = '' }: { prefix?: string } = {}) => ({
      keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  }
  const ASSETS = { fetch: async () => new Response('not found', { status: 404 }) }
  const IMAGES = {}
  const ctx = { waitUntil() {}, passThroughOnException() {} }
  const env = { ASSETS, IMAGES, STATE } as never
  const call = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`${ORIGIN}${path}`, init) as never, env, ctx as never) as unknown as Promise<Response>
  return { call, reads }
}

// ---------- Path & range validators ----------

test('isValidPostDate, parsePostApiPath, parsePostMediaPath, and parsePostSheetPath enforce strict dates and paths', () => {
  assert.equal(isValidPostDate('2026-12-21'), true)
  assert.equal(isValidPostDate('2026-02-29'), false) // 2026 is not a leap year
  assert.equal(isValidPostDate('2024-02-29'), true)
  assert.equal(isValidPostDate('2026-13-01'), false)
  assert.equal(isValidPostDate('2026-1-1'), false)

  assert.equal(parsePostApiPath('/api/posts/2026-12-21-1'), '2026-12-21-1')
  assert.equal(parsePostApiPath('/api/posts/2026-12-21-2'), '2026-12-21-2')
  assert.equal(parsePostApiPath('/api/posts/2026-12-21-picks'), '2026-12-21-picks')
  for (const bad of [
    '/api/posts/',
    '/api/posts/latest',
    '/api/posts/2026-12-21',
    '/api/posts/2026-12-21-3',
    '/api/posts/featured',
    '/api/posts/state',
    '/api/posts/2026-02-30-1',
    '/api/posts/2026-12-21-1/',
    '/api/posts/../state',
    '/api/posts/2026-12-21-1/extra',
    '/api/posts/2026-12-21-1.json',
  ]) {
    assert.equal(parsePostApiPath(bad), null, bad)
  }

  assert.equal(parsePostMediaPath('/media/posts/2026-12-21-1.mp4'), '2026-12-21-1')
  assert.equal(parsePostMediaPath('/media/posts/2026-12-21-2.mp4'), '2026-12-21-2')
  for (const bad of [
    '/media/posts/2026-12-21.mp4',
    '/media/posts/2026-12-21-3.mp4',
    '/media/posts/2026-12-21-picks.mp4',
    '/media/posts/latest.mp4',
    '/media/posts/2026-02-30-1.mp4',
    '/media/posts/2026-12-21-1.MP4',
    '/media/posts/../state.mp4',
    '/media/posts/2026-12-21-1',
    '/media/other/2026-12-21-1.mp4',
    '/media/posts/2026-12-21-1.mp4/extra',
  ]) {
    assert.equal(parsePostMediaPath(bad), null, bad)
  }

  assert.equal(parsePostSheetPath('/media/posts/2026-12-21-1.jpg'), '2026-12-21-1')
  assert.equal(parsePostSheetPath('/media/posts/2026-12-21-2.jpg'), '2026-12-21-2')
  for (const bad of ['/media/posts/2026-12-21.jpg', '/media/posts/2026-12-21-3.jpg', '/media/posts/2026-02-30-1.jpg']) {
    assert.equal(parsePostSheetPath(bad), null, bad)
  }

  assert.equal(parsePostCoverPath('/media/posts/2026-12-21-1-cover.jpg'), '2026-12-21-1')
  assert.equal(parsePostCoverPath('/media/posts/2026-12-21-2-cover.jpg'), '2026-12-21-2')
  for (const bad of [
    '/media/posts/2026-12-21-cover.jpg',
    '/media/posts/2026-12-21-3-cover.jpg',
    '/media/posts/2026-02-30-1-cover.jpg',
    '/media/posts/2026-12-21-1-cover.png',
  ]) {
    assert.equal(parsePostCoverPath(bad), null, bad)
  }
})

test('parseByteRange handles full, open-ended, suffix, and invalid ranges', () => {
  assert.equal(parseByteRange(null, 100), null)
  assert.deepEqual(parseByteRange('bytes=0-9', 100), { start: 0, end: 9 })
  assert.deepEqual(parseByteRange('bytes=0-999', 100), { start: 0, end: 99 })
  assert.deepEqual(parseByteRange('bytes=50-', 100), { start: 50, end: 99 })
  assert.deepEqual(parseByteRange('bytes=-10', 100), { start: 90, end: 99 })
  assert.deepEqual(parseByteRange('bytes=-500', 100), { start: 0, end: 99 })

  for (const bad of [
    'bytes=100-110',
    'bytes=50-40',
    'bytes=0-5, 10-15',
    'items=0-5',
    'bytes=-',
    'bytes=-0',
    'bytes=abc-def',
  ]) {
    assert.equal(parseByteRange(bad, 100), 'invalid', bad)
  }
})

// ---------- /api/posts/* routes ----------

test('GET/HEAD /api/posts/<date>-<slot|picks> returns KV JSON with 5-min cache and rejects legacy/arbitrary keys', async () => {
  const sample = JSON.stringify({ id: '2026-12-21-1', date: '2026-12-21', slot: 1, format: 'repo-video' })
  const { call, reads } = setup({
    'post:2026-12-21-1': sample,
    'post:2026-12-21-picks': '{"picks":[]}',
    'post:2026-12-21': '{"legacy":true}',
    'post:latest': '{"date":"2026-12-21"}',
    state: 'secret-pipeline-state',
    featured: '[]',
  })

  const ok = await call('/api/posts/2026-12-21-1')
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(ok.headers.get('cache-control'), POST_JSON_CACHE)
  assert.equal(await ok.text(), sample)

  // HEAD returns headers and empty body
  const head = await call('/api/posts/2026-12-21-1', { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')

  // Picks route
  const picksRes = await call('/api/posts/2026-12-21-picks')
  assert.equal(picksRes.status, 200)

  // Missing slot -> 404
  const miss = await call('/api/posts/2026-12-21-2')
  assert.equal(miss.status, 404)

  // POST rejected -> 405
  const post = await call('/api/posts/2026-12-21-1', { method: 'POST' })
  assert.equal(post.status, 405)

  // Legacy and arbitrary KV keys are never queried
  reads.length = 0
  for (const probe of [
    '/api/posts/latest',
    '/api/posts/2026-12-21',
    '/api/posts/state',
    '/api/posts/featured',
    '/api/posts/2026-02-30-1',
    '/api/posts/..%2fstate',
  ]) {
    const r = await call(probe)
    assert.equal(r.status, 404, probe)
  }
  assert.deepEqual(reads, [])
})

// ---------- /media/posts/<date>-<slot>.mp4 and .jpg routes ----------

test('GET/HEAD /media/posts/<date>-<slot>.mp4 serves video/mp4 with Content-Length and HTTP Range support', async () => {
  const mp4 = new Uint8Array(100)
  for (let i = 0; i < 100; i++) mp4[i] = i

  const { call, reads } = setup({
    'postvideo:2026-12-21-1': mp4,
    'postvideo:2026-12-21': mp4,
    state: 'secret',
  })

  // Full GET
  const full = await call('/media/posts/2026-12-21-1.mp4')
  assert.equal(full.status, 200)
  assert.equal(full.headers.get('content-type'), 'video/mp4')
  assert.equal(full.headers.get('content-length'), '100')
  assert.equal(full.headers.get('accept-ranges'), 'bytes')
  assert.equal(full.headers.get('cache-control'), POST_VIDEO_CACHE)
  assert.deepEqual(new Uint8Array(await full.arrayBuffer()), mp4)

  // HEAD request
  const head = await call('/media/posts/2026-12-21-1.mp4', { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-type'), 'video/mp4')
  assert.equal(head.headers.get('content-length'), '100')
  assert.equal(head.headers.get('accept-ranges'), 'bytes')
  assert.equal((await head.arrayBuffer()).byteLength, 0)

  // Partial Range request (Instagram Reels fetcher style)
  const partial = await call('/media/posts/2026-12-21-1.mp4', { headers: { range: 'bytes=10-29' } })
  assert.equal(partial.status, 206)
  assert.equal(partial.headers.get('content-type'), 'video/mp4')
  assert.equal(partial.headers.get('content-range'), 'bytes 10-29/100')
  assert.equal(partial.headers.get('content-length'), '20')
  const slice = new Uint8Array(await partial.arrayBuffer())
  assert.equal(slice.length, 20)
  assert.equal(slice[0], 10)
  assert.equal(slice[19], 29)

  // Open-ended Range request
  const openEnd = await call('/media/posts/2026-12-21-1.mp4', { headers: { range: 'bytes=90-' } })
  assert.equal(openEnd.status, 206)
  assert.equal(openEnd.headers.get('content-range'), 'bytes 90-99/100')
  assert.equal(openEnd.headers.get('content-length'), '10')
  assert.equal((await openEnd.arrayBuffer()).byteLength, 10)

  // Suffix Range request
  const suffix = await call('/media/posts/2026-12-21-1.mp4', { headers: { range: 'bytes=-5' } })
  assert.equal(suffix.status, 206)
  assert.equal(suffix.headers.get('content-range'), 'bytes 95-99/100')
  assert.equal(suffix.headers.get('content-length'), '5')

  // Unsatisfiable Range -> 416
  const oob = await call('/media/posts/2026-12-21-1.mp4', { headers: { range: 'bytes=500-600' } })
  assert.equal(oob.status, 416)
  assert.equal(oob.headers.get('content-range'), 'bytes */100')

  // Missing video -> 404
  const missing = await call('/media/posts/2026-12-21-2.mp4')
  assert.equal(missing.status, 404)

  // POST rejected -> 405
  const method = await call('/media/posts/2026-12-21-1.mp4', { method: 'POST' })
  assert.equal(method.status, 405)

  // Strict path validation: legacy plain-date and non-date / traversal paths never touch KV
  reads.length = 0
  for (const bad of [
    '/media/state',
    '/media/posts/2026-12-21.mp4',
    '/media/posts/state.mp4',
    '/media/posts/2026-02-30-1.mp4',
    '/media/posts/latest.mp4',
  ]) {
    const r = await call(bad)
    assert.equal(r.status, 404, bad)
  }
  assert.deepEqual(reads, [])
})

test('two videos a day: picks, entries, MP4 and contact sheet', async () => {
  const { call } = setup({
    'post:2026-12-22-picks': '{"picks":[]}',
    'post:2026-12-22-2': '{"id":"2026-12-22-2"}',
    'postvideo:2026-12-22-2': new Uint8Array([1, 2, 3]),
    'postsheet:2026-12-22-2': new Uint8Array([4, 5]),
  })
  assert.equal((await call('/api/posts/2026-12-22-picks')).status, 200)
  assert.deepEqual(await (await call('/api/posts/2026-12-22-2')).json(), { id: '2026-12-22-2' })
  assert.equal((await call('/api/posts/2026-12-22-1')).status, 404)
  assert.equal((await call('/media/posts/2026-12-22-2.mp4')).headers.get('content-type'), 'video/mp4')
  const sheet = await call('/media/posts/2026-12-22-2.jpg')
  assert.equal(sheet.status, 200)
  assert.equal(sheet.headers.get('content-type'), 'image/jpeg')
  assert.equal(sheet.headers.get('content-length'), '2')
  assert.equal((await sheet.arrayBuffer()).byteLength, 2)
  const sheetHead = await call('/media/posts/2026-12-22-2.jpg', { method: 'HEAD' })
  assert.equal(sheetHead.status, 200)
  assert.equal(sheetHead.headers.get('content-type'), 'image/jpeg')
  assert.equal(sheetHead.headers.get('content-length'), '2')
  assert.equal((await sheetHead.arrayBuffer()).byteLength, 0)
  for (const bad of ['/api/posts/2026-12-22-3', '/api/posts/2026-02-30-1', '/media/posts/2026-12-22-picks.mp4', '/media/posts/2026-12-22.jpg', '/media/posts/2026-12-22-1.jpg']) {
    assert.equal((await call(bad)).status, 404, bad)
  }
})

test('GET/HEAD /media/posts/<date>-<slot>-cover.jpg returns 200 JPEG from KV and 404 when missing or invalid', async () => {
  const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
  const { call, reads } = setup({
    'postcover:2026-12-21-1': jpg,
  })

  const ok = await call('/media/posts/2026-12-21-1-cover.jpg')
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('content-type'), 'image/jpeg')
  assert.equal(ok.headers.get('content-length'), String(jpg.byteLength))
  assert.equal(ok.headers.get('cache-control'), POST_JSON_CACHE)
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
  assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), jpg)

  const head = await call('/media/posts/2026-12-21-1-cover.jpg', { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-type'), 'image/jpeg')
  assert.equal(head.headers.get('content-length'), String(jpg.byteLength))
  assert.equal((await head.arrayBuffer()).byteLength, 0)

  const missing = await call('/media/posts/2026-12-21-2-cover.jpg')
  assert.equal(missing.status, 404)

  const post = await call('/media/posts/2026-12-21-1-cover.jpg', { method: 'POST' })
  assert.equal(post.status, 405)

  reads.length = 0
  for (const bad of [
    '/media/posts/2026-12-21-cover.jpg',
    '/media/posts/2026-12-21-3-cover.jpg',
    '/media/posts/2026-02-30-1-cover.jpg',
  ]) {
    assert.equal((await call(bad)).status, 404, bad)
  }
  assert.deepEqual(reads, [])
})
