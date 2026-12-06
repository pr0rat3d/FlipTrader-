// Report tables for scored outcomes. Every rate is printed with its counts.
import { FLAT_BREAKEVEN_WIN_RATE } from './config.js'

export interface ScoredRow {
  group: string
  outcome: 'win' | 'loss' | 'no_result'
  noResultReason: string | null
  maxTp: number
  rFlat: number
  rScaled: number
  tie: boolean
}

const pct = (k: number, n: number) => (n ? `${(100 * k / n).toFixed(1)}% (${k}/${n})` : `- (0/0)`)
const fx = (v: number, d = 3) => (Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(d) : '-')

export interface GroupStats {
  group: string
  n: number
  wins: number
  losses: number
  noResult: number
  noResultClose: number
  tp: [number, number, number]
  ties: number
  totalFlat: number
  totalScaled: number
  avgWinScaled: number
}

export const groupStats = (rows: ScoredRow[]): GroupStats[] => {
  const groups = new Map<string, ScoredRow[]>()
  for (const r of rows) groups.set(r.group, [...(groups.get(r.group) ?? []), r])
  return [...groups.entries()].map(([group, rs]) => {
    const wins = rs.filter(r => r.outcome === 'win')
    return {
      group,
      n: rs.length,
      wins: wins.length,
      losses: rs.filter(r => r.outcome === 'loss').length,
      noResult: rs.filter(r => r.outcome === 'no_result').length,
      noResultClose: rs.filter(r => r.noResultReason === 'session_close').length,
      tp: [1, 2, 3].map(k => rs.filter(r => r.maxTp >= k).length) as [number, number, number],
      ties: rs.filter(r => r.tie).length,
      totalFlat: rs.reduce((a, r) => a + r.rFlat, 0),
      totalScaled: rs.reduce((a, r) => a + r.rScaled, 0),
      avgWinScaled: wins.length ? wins.reduce((a, r) => a + r.rScaled, 0) / wins.length : NaN
    }
  }).sort((a, b) => b.n - a.n)
}

// Markdown table. Win % = wins / (wins + losses); no-result % and TP hit %
// are of all n. Breakeven (scaled) = 1 / (1 + average scaled R of wins),
// since a scaled loss is always -1R.
export const statsTable = (stats: GroupStats[], label = 'Signal'): string => {
  const head = `| ${label} | n | Win % (W/(W+L)) | TP1 hit | TP2 hit | TP3 hit | No result (of which past close) | Avg R flat | Avg R scaled | Total R flat | Total R scaled | Breakeven win % flat / scaled | Same-bar ties |`
  const sep = '|' + '---|'.repeat(13)
  const lines = stats.map(s => {
    const decided = s.wins + s.losses
    const beScaled = Number.isFinite(s.avgWinScaled) ? `${(100 / (1 + s.avgWinScaled)).toFixed(1)}%` : '-'
    return `| ${s.group} | ${s.n} | ${pct(s.wins, decided)} | ${pct(s.tp[0], s.n)} | ${pct(s.tp[1], s.n)} | ${pct(s.tp[2], s.n)} | ${pct(s.noResult, s.n)} (${s.noResultClose}) | ${fx(s.totalFlat / s.n)} | ${fx(s.totalScaled / s.n)} | ${fx(s.totalFlat, 1)} | ${fx(s.totalScaled, 1)} | ${(100 * FLAT_BREAKEVEN_WIN_RATE).toFixed(1)}% / ${beScaled} | ${pct(s.ties, decided)} |`
  })
  return [head, sep, ...lines].join('\n')
}
