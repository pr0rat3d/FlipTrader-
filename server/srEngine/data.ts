// Market data for the S/R engine, from Alpaca (SIP; read-only).
//   Daily bars: /v2/stocks/{sym}/bars 1Day raw. Checked 2026-12-06 against
//   regular-session 5m aggregates: open/high/low match exactly; the close is
//   the official closing auction (what PDC should be).
//   5m bars: 5Min raw with extended hours, split into the regular session
//   (graded, swings) and premarket 04:00 -> open (premarket high/low).
import { alpacaGet, getSessions, nyToMs, Session } from '../scoring/marketData.js'
import { DayBar, Bar5, SessionData } from './engine.js'
import { SCORING } from '../config.js'

const dataBase = () => process.env.ALPACA_DATA_BASE_URL || 'https://data.alpaca.markets'

const fetchBars = async (symbol: string, timeframe: string, start: string, endIn: string) => {
  // Free plan: SIP data from the last 15 minutes is refused - cap the range.
  // A bare date end means midnight New York (Alpaca reads it in ET, not UTC),
  // so convert before capping; otherwise "tomorrow" slips past the cap and the
  // request is refused (found 2026-12-06).
  const cap = Date.now() - SCORING.sipDelayMin * 60_000
  const endMs = /^\d{4}-\d{2}-\d{2}$/.test(endIn) ? nyToMs(endIn, '00:00') : Date.parse(endIn)
  const end = new Date(Math.min(endMs, cap)).toISOString()
  const out: Array<{ t: string; o: number; h: number; l: number; c: number }> = []
  let pageToken: string | undefined
  do {
    const params: Record<string, string | number> = { timeframe, start, end, feed: 'sip', adjustment: 'raw', limit: 10000 }
    if (pageToken) params.page_token = pageToken
    const data = await alpacaGet(`${dataBase()}/v2/stocks/${symbol}/bars`, params)
    out.push(...(data.bars ?? []))
    pageToken = data.next_page_token ?? undefined
  } while (pageToken)
  return out
}

const shiftDate = (date: string, days: number) => new Date(Date.parse(`${date}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

// Daily bars for sessions in [start, end], with each session's real close time.
export const loadDailyBars = async (symbol: string, start: string, end: string): Promise<DayBar[]> => {
  const sessions = await getSessions(start, end)
  const byDate = new Map(sessions.map(s => [s.date, s]))
  const raw = await fetchBars(symbol, '1Day', start, shiftDate(end, 1))
  const out: DayBar[] = []
  for (const b of raw) {
    const date = b.t.slice(0, 10) // Alpaca daily bars are stamped at 00:00 New York (04:00/05:00Z)
    const s = byDate.get(date)
    if (s) out.push({ date, o: b.o, h: b.h, l: b.l, c: b.c, closeMs: s.closeMs })
  }
  return out
}

// Full session records for [start, end] (needs daily bars for those dates).
export const loadSessionData = async (symbol: string, start: string, end: string, daily: DayBar[]): Promise<SessionData[]> => {
  const sessions = await getSessions(start, end)
  if (!sessions.length) return []
  const raw = await fetchBars(symbol, '5Min', new Date(nyToMs(sessions[0].date, '04:00')).toISOString(), new Date(sessions[sessions.length - 1].closeMs).toISOString())
  const bars = raw.map(b => ({ t: Date.parse(b.t), o: b.o, h: b.h, l: b.l, c: b.c })).sort((a, b) => a.t - b.t)
  const dailyBy = new Map(daily.map(d => [d.date, d]))
  const out: SessionData[] = []
  let i = 0
  for (const s of sessions as Session[]) {
    const pmStart = nyToMs(s.date, '04:00')
    while (i < bars.length && bars[i].t < pmStart) i++
    const reg: Bar5[] = []
    let pmHigh: number | null = null, pmLow: number | null = null
    let j = i
    for (; j < bars.length && bars[j].t < s.closeMs; j++) {
      const b = bars[j]
      if (b.t < s.openMs) { pmHigh = Math.max(pmHigh ?? -Infinity, b.h); pmLow = Math.min(pmLow ?? Infinity, b.l) }
      else reg.push(b)
    }
    i = j
    const d = dailyBy.get(s.date)
    if (!d) throw new Error(`${symbol}: no daily bar for ${s.date}`)
    if (!reg.length) throw new Error(`${symbol}: no regular-session 5m bars for ${s.date}`)
    out.push({ date: s.date, openMs: s.openMs, closeMs: s.closeMs, bars5m: reg, pmHigh, pmLow, daily: d })
  }
  return out
}

export { shiftDate }
