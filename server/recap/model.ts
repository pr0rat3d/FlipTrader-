// Recap data model and pure helpers (no database access, so tests can import it).
import { HA_RSI } from '../config.js'

export interface AlertLine {
  group: 'day_trade' | 'ha_rsi' | 'king'
  signal: string // DIV (or a retired day-trade type), HA-RSI TTF, King node touch
  id: string // the scored row: profit_targets.id / ha_rsi_alerts.id / gex_king_touches.id
  alertId: string // day_trade_alerts.id for DIV, else = id
  timeMs: number
  symbol: string
  direction: 'bullish' | 'bearish' | null
  entry: number
  detail: string
  outcome: 'win' | 'loss' | 'no_result' | null // null = not scored
  scoringStatus: string | null
  maxTp: number | null
  rFlat: number | null
  rScaled: number | null
  tp1: number | null
  stop: number | null
}

export interface StatRow {
  label: string; source: string; alertType: string
  n: number; wins: number; losses: number; noResult: number; tp1: number; tp2: number; tp3: number; ties: number
  sumFlat: number; sumScaled: number
}

export interface IndexCard {
  symbol: string
  o: number; h: number; l: number; c: number
  prevClose: number | null
  changePct: number | null
  closes: number[] // 5m closes for the sparkline
  king: { strike: number; netGex: number; sign: number } | null
  kingTouched: boolean | null
  kingTouches: number
}

export interface LevelLine { price: number; holds: number; tests: number; breaks: number; fakeouts: number; strength: number | null; lastTest: string | null; flipped: string | null }

export interface Tomorrow {
  symbol: string
  close: number | null
  above: LevelLine[]
  below: LevelLine[]
  gex: { appliesTo: string; oiDate: string | null; top: Array<{ rank: number; strike: number; netGex: number; sign: number }> } | null
}

export interface RecapData {
  date: string
  // 'day' = the early recap (about 4:25 PM ET): the day's alerts and results,
  // without tomorrow's levels (the OI snapshot and S/R update run at night).
  // 'full' = everything, built after the nightly jobs.
  part?: 'day' | 'full'
  nextSession: string | null
  generatedAt: string
  indices: IndexCard[]
  alerts: AlertLine[]
  today: StatRow[]
  allTime: StatRow[]
  rings: Array<{ label: string; today: StatRow | null; allTime: StatRow | null }>
  tomorrow: Tomorrow[]
  counts: Record<string, { table: number; db: number }>
  scoring: Record<string, unknown>
}

// Readable signal names for atr_outcomes sources.
export const signalLabel = (source: string, alertType: string): string => {
  const up = alertType === 'HARSI_UP' ? ' upgrade' : ''
  if (source === 'day_trade_leg') return alertType === 'DIV' ? 'DIV (live)' : `${alertType} (retired)`
  if (source.startsWith('shadow:')) return `DIV shadow: ${source.slice(7)}`
  if (source.startsWith('ha_rsi:')) {
    const [, feed, mode, candles] = source.split(':')
    const main = mode === HA_RSI.alertVariant.mode && candles === HA_RSI.alertVariant.candles
    if (main) return `HA-RSI TTF${up} (${feed === 'iex' ? 'live, IEX' : 'official, SIP'})`
    return `HA-RSI shadow ${mode}/${candles === 'ha' ? 'HA' : 'regular'}${up} (${feed === 'iex' ? 'IEX' : 'SIP'})`
  }
  if (source.startsWith('gex_king:')) { const [, feed, play] = source.split(':'); return `King node touch, ${play} (${feed === 'iex' ? 'live, IEX' : 'official, SIP'})` }
  return `${source} ${alertType}`
}


// The "no alert left out" check: every category's table rows must equal an
// independent database count, and every gathered alert must be rendered.
export const checkCounts = (d: RecapData, renderedRows: number): string[] => {
  const bad: string[] = []
  for (const [k, v] of Object.entries(d.counts)) if (v.table !== v.db) bad.push(`${k}: recap ${v.table}, database ${v.db}`)
  if (renderedRows !== d.alerts.length) bad.push(`rendered rows ${renderedRows}, gathered ${d.alerts.length}`)
  return bad
}
