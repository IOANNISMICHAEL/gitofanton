// Matches the site's dark theme fonts (web/app/globals.css).

export const FONTS = {
  sans: "'Instrument Sans Variable', 'Instrument Sans', system-ui, -apple-system, sans-serif",
  display: "'Instrument Serif', Georgia, serif",
  mono: "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace",
} as const

export const fmtNumber = (n: number) => Math.round(n).toLocaleString('en-US')
