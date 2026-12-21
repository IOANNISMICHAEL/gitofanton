// Preview cards (phase 1, 1.1): /og/{kind}/{page path}.png -> 1200x630 PNG.
// Static base PNG (ASSETS) + chart PNG encoded here + Images text overlays. The pipeline freezes a card's
// image fields per Monday-to-Monday week (pipeline/src/cards.ts freezeWeek, `w` = that Monday), so a card
// is one unique transformation a week however many edge locations render it; the Cache API keeps each
// location's copy for the week. Shares stay under the 5,000 free unique transformations a month.
// Any failure (unknown page, missing data, Images error such as 9422 over the free limit) serves /og.png.
import { loadCard, type Card } from './cards.ts'
import { record } from './events.ts'
import { chartPng } from './png.ts'

const FONT_BOLD = 'https://cdn.jsdelivr.net/fontsource/fonts/instrument-sans@5.2.8/latin-700-normal.ttf'
const FONT = 'https://cdn.jsdelivr.net/fontsource/fonts/instrument-sans@5.2.8/latin-400-normal.ttf'
const FG = '#ecebe7'
const MUTED = '#9b9a95'
const LINE: [number, number, number] = [236, 235, 231]
const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS

export const CARD_CACHE = 'public, max-age=86400'
export const FALLBACK_CACHE = 'public, max-age=3600'

const fmt = (n: number) => n.toLocaleString('en-US')

/** Keep what Instrument Sans' latin subset can draw; cut to `max` characters. No ★ glyph: words only. */
export function cardText(s: string, max: number) {
  const t = s.replace(/[^\x20-\x7e -ÿ‐-‧]/g, '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t
}

/** Monday (UTC) week number, the same boundary as pipeline weekStart; only for cards without `w`. */
export const mondayWeek = (now = Date.now()) => String(Math.floor((now - 4 * DAY_MS) / WEEK_MS))

/** Cache key: path only (query strings can't force renders) plus the card's frozen week. */
export const weekKey = (origin: string, path: string, week: string) => `${origin}/og/${path}.png?w=${week}`

type Line = { text: string; size: number; color: string; bold?: boolean; top: number }

/** Text lines of a card, top to bottom. */
export function cardLines(c: Card): Line[] {
  const lines: Line[] = []
  const add = (text: string, size: number, color: string, top: number, bold = false) => text && lines.push({ text, size, color, top, bold })
  add(cardText(c.c ? `${c.k} · ${c.c}` : c.k, 60).toUpperCase(), 24, MUTED, 80)
  add(cardText(c.n, 34), 60, FG, 120, true)
  if (c.top) {
    c.top.slice(0, 3).forEach(([name, gain], i) => add(cardText(`${i + 1}. ${name}${gain > 0 ? `  +${fmt(gain)}` : ''}`, 48), 34, FG, 250 + i * 60))
    return lines
  }
  if (c.r) add(cardText(`Best: ${c.r}`, 60), 28, MUTED, 220)
  let y = 290
  if (c.s) (add(`${fmt(c.s)} stars`, 44, FG, y, true), (y += 70))
  if (c.g && c.g > 0) (add(`+${fmt(c.g)} stars this week`, 30, FG, y), (y += 56))
  if (c.dl) add(`${fmt(c.dl)} downloads a week`, 30, MUTED, y)
  return lines
}

async function render(env: { ASSETS: Fetcher; IMAGES: ImagesBinding }, origin: string, card: Card): Promise<ArrayBuffer> {
  const base = await env.ASSETS.fetch(new Request(`${origin}/og-base.png`))
  const chart = card.h && !card.top ? chartPng(480, 200, card.h, LINE) : null
  if (!base.ok || !base.body) throw new Error(`og-base.png: ${base.status}`)
  let t = env.IMAGES.input(base.body)
  if (chart) t = t.draw(env.IMAGES.input(new Response(chart).body!), { top: 296, left: 644 })
  for (const l of cardLines(card)) t = t.draw(env.IMAGES.text(l.text, { font: { url: l.bold ? FONT_BOLD : FONT }, size: l.size, color: l.color }), { top: l.top, left: 72 })
  t = t.draw(env.IMAGES.text('gitofanton.com', { font: { url: FONT_BOLD }, size: 26, color: MUTED }), { bottom: 56, left: 72 })
  if (chart) t = t.draw(env.IMAGES.text('stars gained a day, last 30 days', { font: { url: FONT }, size: 20, color: MUTED }), { top: 516, left: 644 })
  const out = await t.output({ format: 'image/png' })
  // Read it all here: an error while streaming would otherwise reach the client as a broken image.
  const buf = await out.response().arrayBuffer()
  if (buf.byteLength < 100) throw new Error('empty render')
  return buf
}

/** Last resort when even /og.png can't be read here: send the client to the static file. */
export const redirectFallback = (origin: string) => Response.redirect(`${origin}/og.png`, 302)

/** /og.png, the site-wide card, with its own (shorter) cache lifetime. */
export async function fallback(env: { ASSETS: Fetcher }, origin: string) {
  const r = await env.ASSETS.fetch(new Request(`${origin}/og.png`))
  if (!r.ok || !r.body) return redirectFallback(origin)
  return new Response(r.body, { headers: { 'content-type': 'image/png', 'cache-control': FALLBACK_CACHE } })
}

/**
 * Known generic search, SEO, and AI crawlers that scrape <meta property="og:image"> across thousands of pages.
 * Carefully excludes social/chat link-preview fetchers (Twitterbot, LinkedInBot, Slackbot, Discordbot,
 * facebookexternalhit, Facebot, WhatsApp, TelegramBot, Bluesky, Mastodon, Applebot/iMessage, Pinterest,
 * Embedly, SkypeUriPreview) and regular browsers. Note: matches Applebot-Extended, NOT Applebot.
 */
const GENERIC_CRAWLER_RE =
  /\b(?:googlebot(?:-[a-z]+)?|googleother|google-extended|adsbot-google|mediapartners-google|bingbot|msnbot|adidxbot|bytespider|ahrefsbot|ahrefssiteaudit|semrushbot|siteauditbot|mj12bot|dotbot|gptbot|oai-searchbot|claudebot|claude-searchbot|anthropic-ai|amazonbot|yandex(?:bot|images|mobilebot|renderresources)|baiduspider|sogou|petalbot|dataforseobot|barkrowler|blexbot|applebot-extended|ccbot|duckduckbot|seznambot|mojeekbot|qwantify|perplexitybot|diffbot|meta-externalagent|imagesiftbot|omgilibot|timpibot|rogerbot|serpstatbot|screaming frog)\b/i

export function isGenericCrawler(userAgent: string | null | undefined): boolean {
  return Boolean(userAgent && GENERIC_CRAWLER_RE.test(userAgent))
}

/** `path`: already validated page path, e.g. "repo/owner/name". Counts loads of known cards only. */
export async function ogImage(
  env: { ASSETS: Fetcher; IMAGES: ImagesBinding; EVENTS?: AnalyticsEngineDataset },
  origin: string,
  path: string,
  ctx: ExecutionContext,
  cache: Cache,
  userAgent?: string | null,
): Promise<Response> {
  // Serve the static /og.png fallback directly to generic crawlers (0 Images transforms, 0 cache pollution, 0 og inflation).
  if (isGenericCrawler(userAgent)) return fallback(env, origin)
  // The shard is read once per isolate; it also gives the frozen week the cache key needs.
  let card: Card | null = null
  try {
    card = await loadCard(env.ASSETS, origin, path)
  } catch {
    card = null
  }
  if (!card) return fallback(env, origin)
  record(env.EVENTS, 'og', path)
  const key = weekKey(origin, path, card.w ?? mondayWeek())
  try {
    const hit = await cache.match(key)
    if (hit) return withCache(hit, hit.headers.get('x-card') === '1' ? CARD_CACHE : FALLBACK_CACHE)
  } catch {
    // Cache trouble: render anyway.
  }
  let res: Response
  let rendered = false
  try {
    const png = await render(env, origin, card)
    res = new Response(png, { headers: { 'content-type': 'image/png', 'cache-control': CARD_CACHE } })
    rendered = true
  } catch (e) {
    console.log(`og render failed for ${path}: ${(e as { code?: number }).code ?? ''} ${String(e).slice(0, 200)}`)
    res = await fallback(env, origin)
    if (!res.ok) return res
  }
  // Edge copy: the card for the rest of the week (its key changes weekly); a failed render's fallback
  // for an hour, so an over-limit month doesn't call Images on every request.
  const stored = withCache(res.clone(), rendered ? `public, max-age=${WEEK_MS / 1000}` : FALLBACK_CACHE)
  stored.headers.set('x-card', rendered ? '1' : '0')
  ctx.waitUntil(cache.put(key, stored).catch(() => {}))
  return res
}

function withCache(r: Response, cacheControl: string) {
  const out = new Response(r.body, r)
  out.headers.set('cache-control', cacheControl)
  out.headers.delete('x-card')
  return out
}
