import { test } from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { ingestGhArchive } from '../src/ingest-gharchive.ts'
import { MAX_HOURS_PER_RUN } from '../src/config.ts'

async function withFetch(mock: typeof fetch, fn: () => Promise<void>) {
  const orig = globalThis.fetch
  globalThis.fetch = mock
  try {
    await fn()
  } finally {
    globalThis.fetch = orig
  }
}

function gzResponse(chunks: Uint8Array[]): Response {
  let i = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) {
        const chunk = chunks[i++]
        return new Promise((resolve) => {
          setImmediate(() => {
            controller.enqueue(chunk)
            resolve()
          })
        })
      }
      controller.close()
    },
  })
  return new Response(stream, { status: 200 })
}

test('ingestGhArchive: raw U+2028 and U+2029 inside JSON string are counted once', async () => {
  const ls = String.fromCharCode(0x2028)
  const ps = String.fromCharCode(0x2029)
  const line = JSON.stringify({
    type: 'WatchEvent',
    repo: { id: 42, name: 'acme/widget' },
    payload: { note: `line${ls}sep${ps}end` },
  })
  const body = gzipSync(Buffer.from(`${line}\n`, 'utf8'))

  await withFetch(
    async () => gzResponse([body]),
    async () => {
      const res = await ingestGhArchive('2026-12-12T02', new Date('2026-12-12T04:00:00Z'))
      assert.equal(res.hours, 1)
      assert.equal(res.lastHour, '2026-12-12T03')
      assert.deepEqual(res.activityByDay['2026-12-12']?.['42'], [1, 0, 0, 0])
      assert.equal(res.names.get(42), 'acme/widget')
    },
  )
})

test('ingestGhArchive: multi-byte UTF-8 character split across chunks', async () => {
  const repoName = 'acme/rocket-🚀'
  const raw = Buffer.from(
    `${JSON.stringify({ type: 'ForkEvent', repo: { id: 7, name: repoName } })}\n`,
    'utf8',
  )
  // Split right inside the 4-byte UTF-8 sequence for 🚀 (f0 9f 9a 80).
  const emojiStart = raw.indexOf(Buffer.from('🚀', 'utf8'))
  assert.ok(emojiStart > 0)
  const splitAt = emojiStart + 2
  const part1 = gzipSync(raw.subarray(0, splitAt))
  const part2 = gzipSync(raw.subarray(splitAt))

  await withFetch(
    async () => gzResponse([part1, part2]),
    async () => {
      const res = await ingestGhArchive('2026-12-12T02', new Date('2026-12-12T04:00:00Z'))
      assert.equal(res.hours, 1)
      assert.equal(res.names.get(7), repoName)
      assert.deepEqual(res.activityByDay['2026-12-12']?.['7'], [0, 1, 0, 0])
    },
  )
})

test('ingestGhArchive: handles last line with no trailing newline', async () => {
  const e1 = JSON.stringify({ type: 'WatchEvent', repo: { id: 1, name: 'a/one' } })
  const e2 = JSON.stringify({ type: 'PushEvent', repo: { id: 2, name: 'b/two' } })
  const body = gzipSync(Buffer.from(`${e1}\n${e2}`, 'utf8'))

  await withFetch(
    async () => gzResponse([body]),
    async () => {
      const res = await ingestGhArchive('2026-12-12T02', new Date('2026-12-12T04:00:00Z'))
      assert.equal(res.hours, 1)
      assert.deepEqual(res.activityByDay['2026-12-12']?.['1'], [1, 0, 0, 0])
      assert.deepEqual(res.activityByDay['2026-12-12']?.['2'], [0, 0, 0, 1])
      assert.equal(res.names.get(2), 'b/two')
    },
  )
})

test('ingestGhArchive: backlog larger than cap stops at MAX_HOURS_PER_RUN with right lastHour', async () => {
  const now = new Date('2026-12-17T12:00:00Z')
  const startMs = now.getTime() - (MAX_HOURS_PER_RUN + 10) * 3_600_000
  const initialLastHour = new Date(startMs).toISOString().slice(0, 13)
  const expectedLastHour = new Date(startMs + MAX_HOURS_PER_RUN * 3_600_000).toISOString().slice(0, 13)
  const emptyGz = gzipSync(Buffer.from('', 'utf8'))
  let calls = 0

  await withFetch(
    async () => {
      calls++
      return gzResponse([emptyGz])
    },
    async () => {
      const res = await ingestGhArchive(initialLastHour, now)
      assert.equal(calls, MAX_HOURS_PER_RUN)
      assert.equal(res.hours, MAX_HOURS_PER_RUN)
      assert.equal(res.lastHour, expectedLastHour)
    },
  )
})

test('ingestGhArchive: 404 stops without advancing lastHour', async () => {
  await withFetch(
    async () => new Response(null, { status: 404 }),
    async () => {
      const res = await ingestGhArchive('2026-12-12T02', new Date('2026-12-12T06:00:00Z'))
      assert.equal(res.hours, 0)
      assert.equal(res.lastHour, '2026-12-12T02')
    },
  )
})

test('ingestGhArchive: rejects on gunzip and download stream errors', async () => {
  await withFetch(
    async () => gzResponse([Buffer.from('not-valid-gzip')]),
    async () => {
      await assert.rejects(ingestGhArchive('2026-12-12T02', new Date('2026-12-12T04:00:00Z')))
    },
  )

  await withFetch(
    async () => {
      const broken = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error('network reset'))
        },
      })
      return new Response(broken, { status: 200 })
    },
    async () => {
      await assert.rejects(
        ingestGhArchive('2026-12-12T02', new Date('2026-12-12T04:00:00Z')),
        /network reset/,
      )
    },
  )
})
