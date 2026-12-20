// Minimal palette-PNG encoder (phase 1 spike recipe): Cloudflare Images does not rasterize SVG, so the
// card's chart is drawn here as a small 2-colour PNG and composited by the Images binding.
// Lean on purpose (cold requests must stay under the free 10 ms CPU limit): synchronous, no streams,
// stored (uncompressed) deflate blocks, integer drawing from points the pipeline already scaled to 0-100.

const CRC = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(b: Uint8Array) {
  let c = 0xffffffff
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Uint8Array) {
  const out = new Uint8Array(12 + data.length)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

/** zlib stream of stored (uncompressed) deflate blocks: no compressor to start on a cold isolate. */
function zlibStored(raw: Uint8Array) {
  const MAX = 65535
  const blocks = Math.max(1, Math.ceil(raw.length / MAX))
  const out = new Uint8Array(2 + blocks * 5 + raw.length + 4)
  out[0] = 0x78
  out[1] = 0x01
  let o = 2
  for (let i = 0; i < blocks; i++) {
    const part = raw.subarray(i * MAX, Math.min(raw.length, (i + 1) * MAX))
    out[o] = i === blocks - 1 ? 1 : 0
    out[o + 1] = part.length & 0xff
    out[o + 2] = part.length >>> 8
    out[o + 3] = ~part.length & 0xff
    out[o + 4] = (~part.length >>> 8) & 0xff
    out.set(part, o + 5)
    o += 5 + part.length
  }
  let a = 1
  let b = 0
  for (let i = 0; i < raw.length; i++) {
    a = (a + raw[i]) % 65521
    b = (b + a) % 65521
  }
  new DataView(out.buffer).setUint32(o, ((b << 16) | a) >>> 0)
  return out
}

/** Compressed zlib stream; build-time only (worker/scripts/og-base.ts), never on the request path. */
async function deflate(raw: Uint8Array) {
  const cs = new CompressionStream('deflate')
  const w = cs.writable.getWriter()
  void w.write(raw)
  void w.close()
  return new Uint8Array(await new Response(cs.readable).arrayBuffer())
}

/** raw: per row a filter byte (0) then one palette index per pixel. palette: [r, g, b, a?][] (alpha 0 = transparent). */
function pngFromRows(w: number, h: number, raw: Uint8Array, palette: number[][], idat = zlibStored(raw)) {
  const ihdr = new Uint8Array(13)
  const dv = new DataView(ihdr.buffer)
  dv.setUint32(0, w)
  dv.setUint32(4, h)
  ihdr.set([8, 3, 0, 0, 0], 8)
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('PLTE', new Uint8Array(palette.flatMap((p) => p.slice(0, 3)))),
    chunk('tRNS', new Uint8Array(palette.map((p) => p[3] ?? 255))),
    chunk('IDAT', idat),
    chunk('IEND', new Uint8Array()),
  ]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

/** Compressed palette PNG for build scripts. pixels: one palette index per pixel. palette: [r, g, b, a?][]. */
export async function palettePng(w: number, h: number, pixels: Uint8Array, palette: number[][]) {
  const raw = new Uint8Array(h * (w + 1))
  for (let y = 0; y < h; y++) raw.set(pixels.subarray(y * w, y * w + w), y * (w + 1) + 1)
  return pngFromRows(w, h, raw, palette, await deflate(raw))
}

/**
 * Line chart on a transparent background, 5 px line. `points`: 0-100, already scaled by the pipeline
 * (pipeline/src/cards.ts chartPoints). Null for fewer than 2 points.
 */
export function chartPng(cw: number, ch: number, points: number[], rgb: [number, number, number]) {
  if (points.length < 2) return null
  const stride = cw + 1
  const raw = new Uint8Array(ch * stride) // filter byte 0 per row, palette index 0 (transparent) elsewhere
  const n = points.length - 1
  const px = (i: number) => 3 + (((i * (cw - 6)) / n) | 0)
  const py = (i: number) => ch - 3 - (((Math.min(100, Math.max(0, points[i] | 0)) * (ch - 6)) / 100) | 0)
  let x0 = px(0)
  let y0 = py(0)
  for (let i = 1; i <= n; i++) {
    const x1 = px(i)
    const y1 = py(i)
    const dx = x1 - x0
    const dy = y1 - y0
    const steps = Math.max(1, Math.abs(dx), Math.abs(dy))
    for (let k = 0; k <= steps; k++) {
      const x = x0 + Math.round((dx * k) / steps)
      const y = y0 + Math.round((dy * k) / steps)
      const from = Math.max(0, x - 2)
      const to = Math.min(cw, x + 3)
      for (let yy = Math.max(0, y - 2); yy <= Math.min(ch - 1, y + 2); yy++) raw.fill(1, yy * stride + 1 + from, yy * stride + 1 + to)
    }
    x0 = x1
    y0 = y1
  }
  return pngFromRows(cw, ch, raw, [[0, 0, 0, 0], [...rgb, 255]])
}
