// Matches the site's dark theme (web/app/globals.css) and share-card palette (worker/src/og.ts & badge.ts).
import type { Milestone, PostFormat } from './types'

export const COLORS = {
  bg: '#090a0d',
  surface: '#121318',
  surfaceRaised: '#181a21',
  border: '#272830',
  borderStrong: '#383a46',
  fg: '#ecebe7',
  muted: '#9b9a95',
  dim: '#6c6b67',
  badgeLeft: '#30363d',
  badgeRight: '#2ea043',
  badgeBgSoft: 'rgba(46, 160, 67, 0.14)',
  badgeBorderSoft: 'rgba(46, 160, 67, 0.38)',
  line: '#ecebe7',
} as const

export const FONTS = {
  sans: "'Instrument Sans Variable', 'Instrument Sans', system-ui, -apple-system, sans-serif",
  display: "'Instrument Serif', Georgia, serif",
  mono: "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace",
} as const

export const FORMAT_KICKER: Record<PostFormat, string> = {
  'top5-trending': 'WEEKLY TRENDING',
  'hidden-gem': 'HIDDEN GEM',
  'new-app': 'OPEN-SOURCE APP',
  'category-leader': 'CATEGORY LEADER',
  'biggest-climbers': 'BIGGEST CLIMBERS',
  'weekly-recap': 'WEEKLY RECAP',
  'new-entries': 'NEW ENTRIES',
}

export const MILESTONE_TEXT: Record<Milestone, string> = {
  first_no1: 'FIRST TIME #1',
  stars_10k: '10K STARS',
  stars_50k: '50K STARS',
  stars_100k: '100K STARS',
  streak_7d_no1: '7-DAY #1 STREAK',
}

export const fmtNumber = (n: number) => Math.round(n).toLocaleString('en-US')

export function splitRepoName(fullName: string): { owner: string; repo: string } {
  const idx = fullName.indexOf('/')
  if (idx === -1) return { owner: '', repo: fullName }
  return { owner: fullName.slice(0, idx), repo: fullName.slice(idx + 1) }
}
