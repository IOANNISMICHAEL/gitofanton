// Writes web/public/og-base.png, the static background of every preview card (phase 1, 1.1).
// The Worker reads it from ASSETS; re-run only to change the design:
//   node worker/scripts/og-base.ts
import { writeFileSync } from 'node:fs'
import { palettePng } from '../src/png.ts'

const W = 1200
const H = 630
const px = new Uint8Array(W * H) // 0 = background
const set = (x: number, y: number, c: number) => (px[y * W + x] = c)
// Card frame.
for (let x = 24; x < W - 24; x++) for (const y of [24, 25, H - 25, H - 26]) set(x, y, 1)
for (let y = 24; y < H - 24; y++) for (const x of [24, 25, W - 25, W - 26]) set(x, y, 1)
// Site colours: --background, --border (dark theme, web/app/globals.css).
const png = await palettePng(W, H, px, [[8, 9, 12], [42, 44, 49]])
writeFileSync(new URL('../../web/public/og-base.png', import.meta.url), png)
console.log(`og-base.png: ${png.length} bytes`)
