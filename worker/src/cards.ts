// Card data the pipeline writes to web/public/data/cards/NN.json (pipeline/src/cards.ts): one small file
// per shard of page paths, so a request reads ~150 items, never D1 and never a 500-item list file.

/** Must match pipeline/src/cards.ts. */
export const CARD_SHARDS = 64

/** FNV-1a over UTF-16 code units, mod CARD_SHARDS. Must match pipeline/src/cards.ts. */
export function shardOf(path: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < path.length; i++) {
    h ^= path.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h % CARD_SHARDS
}

export type Card = {
  k: string // kind label, e.g. "Repository", "Category"
  n: string // name
  c?: string // category label
  s?: number // stars
  g?: number // stars gained this week
  dl?: number // weekly downloads
  h?: number[] // daily stars gained, last 30 days, oldest first, scaled 0-100 by the pipeline
  r?: string // best rank drawn on the preview image (frozen for the week)
  w?: string // Monday of the week the image fields were frozen (preview cache key)
  b?: string // best rank on the badge (fresh every run), e.g. "#3 trending this week in AI & agents"
  top?: [string, number][] // list cards: first items and their gain
}

type Shard = Record<string, Card>

// Static assets change only with a deploy, which starts new isolates: no expiry needed.
const shards = new Map<number, Promise<Shard>>()

/** Tests only: forget the shards read so far. */
export const clearCardCache = () => shards.clear()

export function loadCard(assets: Fetcher, origin: string, path: string): Promise<Card | null> {
  const n = shardOf(path)
  let p = shards.get(n)
  if (!p) {
    p = assets.fetch(new Request(`${origin}/data/cards/${String(n).padStart(2, '0')}.json`)).then(async (r) => {
      if (!r.ok) throw new Error(`card shard ${n}: ${r.status}`)
      return (await r.json()) as Shard
    })
    p.catch(() => shards.delete(n))
    shards.set(n, p)
  }
  return p.then((s) => (Object.hasOwn(s, path) ? s[path] : null))
}
