// README badges (phase 1, 1.2): /badge/{kind}/{page path}.svg[?theme=dark] -> flat SVG with the item's
// best rank ever (best_ranks, phase 0 step 13). Every piece of text is escaped; unknown items and
// items that never ranked get "Tracked on Git of Anton".

export const BADGE_CACHE = 'public, max-age=3600'
export const TRACKED = 'Tracked on Git of Anton'
const LABEL = 'Git of Anton'

const THEMES = {
  light: { left: '#24292f', right: '#1a7f37', text: '#ffffff' },
  dark: { left: '#30363d', right: '#2ea043', text: '#ffffff' },
} as const
export type Theme = keyof typeof THEMES

export const themeOf = (v: string | null): Theme => (v === 'dark' ? 'dark' : 'light')

export const escapeXml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

/** Approximate width of 11 px Verdana-like text (the badge also sets textLength, so this only sizes the box). */
export function textWidth(s: string) {
  let w = 0
  for (const ch of s) w += /[ilj.,:;|!'`]/.test(ch) ? 3.5 : /[mwMW@%]/.test(ch) ? 10 : /[A-Z#0-9]/.test(ch) ? 7.5 : 6.6
  return Math.ceil(w)
}

/** Drop control characters and cap the length before escaping. */
const clean = (s: string, max: number) => {
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

function part(x: number, w: number, fill: string, text: string, color: string) {
  const t = escapeXml(text)
  const tw = Math.max(1, w - 12)
  return `<rect x="${x}" width="${w}" height="20" fill="${fill}"/><text x="${x + w / 2}" y="14" fill="${color}" textLength="${tw}" lengthAdjust="spacingAndGlyphs">${t}</text>`
}

/** `best`: e.g. "#3 trending this week in AI & agents", or null/undefined for the plain "tracked" badge. */
export function badgeSvg(best: string | null | undefined, theme: Theme) {
  const c = THEMES[theme]
  const msg = best ? clean(best, 60) : ''
  const label = msg ? LABEL : TRACKED
  const lw = textWidth(label) + 12
  const mw = msg ? textWidth(msg) + 12 : 0
  const w = lw + mw
  const title = escapeXml(msg ? `${LABEL}: ${msg}` : TRACKED)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${title}"><title>${title}</title><clipPath id="r"><rect width="${w}" height="20" rx="3"/></clipPath><g clip-path="url(#r)" font-family="Verdana,DejaVu Sans,Geneva,sans-serif" font-size="11" text-anchor="middle">${part(0, lw, msg ? c.left : c.right, label, c.text)}${msg ? part(lw, mw, c.right, msg, c.text) : ''}</g></svg>`
}
