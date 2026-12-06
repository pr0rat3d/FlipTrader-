// Suggested option for an HA-RSI alert (Phase 4): same-day expiry (else the
// nearest listed expiry), calls at the strike just below spot, puts just
// above. Read-only Alpaca data calls; nothing here places orders.
//   live:     /v2/options/contracts (strike, expiry, open interest) +
//             /v1beta1/options/snapshots feed=indicative (quote, IV, volume)
//   history:  /v1beta1/options/bars 1Min TRADE bars (no bid/ask) at the alert
// P&L at TP1/TP2/TP3/stop: Black-Scholes (server/optionsGreeks.ts bsPrice),
// IV held constant, move assumed to happen HA_RSI.option.simMinutes after
// the alert. optionR_k = (P(TP_k) - entry) / (entry - P(stop)).
import { HA_RSI } from '../config.js'
import { bsPrice, RISK_FREE_RATE, OptionType } from '../optionsGreeks.js'
import { alpacaGet, nyToMs } from '../scoring/marketData.js'
import { HaRsiEvent } from './detector.js'

const tradingBase = () => process.env.ALPACA_API_BASE_URL || 'https://paper-api.alpaca.markets'
const dataBase = () => process.env.ALPACA_DATA_BASE_URL || 'https://data.alpaca.markets'
const YEAR_MS = 365 * 24 * 3600 * 1000

export interface OptionPick {
  contract: string
  type: OptionType
  strike: number
  expiry: string
  bid: number | null
  ask: number | null
  mid: number | null
  quoteTime: string | null
  last: number | null
  entry: number | null // price used for the sim (mid live, trade close in history)
  priceSource: 'quote_mid' | 'trade_bar' | null
  iv: number | null
  ivSource: 'snapshot' | 'solved' | null
  volume: number | null
  openInterest: number | null
  openInterestDate: string | null
  spreadPct: number | null
  sim: { tp1: number; tp2: number; tp3: number; stop: number } | null
  optionR: [number, number, number] | null
  note?: string
}

export const occ = (root: string, day: string, type: OptionType, strike: number): string =>
  `${root}${day.slice(2, 4)}${day.slice(5, 7)}${day.slice(8, 10)}${type === 'call' ? 'C' : 'P'}${String(Math.round(strike * 1000)).padStart(8, '0')}`

// Strike just below spot (call) / just above (put), on a $1 grid.
export const pickStrike = (spot: number, type: OptionType): number =>
  type === 'call' ? (Number.isInteger(spot) ? spot - 1 : Math.floor(spot)) : (Number.isInteger(spot) ? spot + 1 : Math.ceil(spot))

// 0DTE-aware IV by bisection (optionsGreeks.impliedVolatility floors time at
// one day, which is wrong for same-day contracts).
export const solveIv = (price: number, spot: number, strike: number, T: number, type: OptionType): number | null => {
  const t = Math.max(T, HA_RSI.option.minYears)
  const f = (s: number) => bsPrice(spot, strike, t, RISK_FREE_RATE, s, type)
  let lo = 0.01, hi = 5
  if (!(price > f(lo)) || !(price < f(hi))) return null
  for (let i = 0; i < 80; i++) { const m = (lo + hi) / 2; if (f(m) < price) lo = m; else hi = m }
  return (lo + hi) / 2
}

export const simulate = (ev: HaRsiEvent, o: Pick<OptionPick, 'strike' | 'type' | 'expiry' | 'entry' | 'iv'>) => {
  if (!ev.tp || ev.stop === null || o.entry === null || o.iv === null) return { sim: null, optionR: null }
  const expiryMs = nyToMs(o.expiry, '16:00')
  const T = Math.max((expiryMs - ev.alertMs - HA_RSI.option.simMinutes * 60_000) / YEAR_MS, HA_RSI.option.minYears)
  const p = (s: number) => Math.round(bsPrice(s, o.strike, T, RISK_FREE_RATE, o.iv!, o.type) * 1000) / 1000
  const sim = { tp1: p(ev.tp[0]), tp2: p(ev.tp[1]), tp3: p(ev.tp[2]), stop: p(ev.stop) }
  const risk = o.entry - sim.stop
  const optionR = risk > 0 ? ([sim.tp1, sim.tp2, sim.tp3].map(x => Math.round(((x - o.entry!) / risk) * 1000) / 1000) as [number, number, number]) : null
  return { sim, optionR }
}

const empty = (contract: string, type: OptionType, strike: number, expiry: string, note: string): OptionPick => ({
  contract, type, strike, expiry, bid: null, ask: null, mid: null, quoteTime: null, last: null, entry: null, priceSource: null, iv: null, ivSource: null,
  volume: null, openInterest: null, openInterestDate: null, spreadPct: null, sim: null, optionR: null, note
})

// Live: real listed contract nearest the rule, indicative quote + IV.
export const liveOption = async (ev: HaRsiEvent, today: string): Promise<OptionPick | null> => {
  const type: OptionType = ev.direction === 'bullish' ? 'call' : 'put'
  const want = pickStrike(ev.entry, type)
  const lo = type === 'call' ? want - 3 : ev.entry
  const hi = type === 'call' ? ev.entry : want + 3
  const end = new Date(Date.parse(`${today}T12:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10)
  const res = await alpacaGet(`${tradingBase()}/v2/options/contracts`, {
    underlying_symbols: ev.symbol, type, expiration_date_gte: today, expiration_date_lte: end, strike_price_gte: lo, strike_price_lte: hi, limit: 100
  })
  const cs: any[] = (res.option_contracts ?? []).filter((c: any) => (type === 'call' ? Number(c.strike_price) < ev.entry : Number(c.strike_price) > ev.entry))
  if (!cs.length) return null
  const expiry = cs.map(c => c.expiration_date as string).sort()[0]
  const pool = cs.filter(c => c.expiration_date === expiry).sort((a, b) => Number(a.strike_price) - Number(b.strike_price))
  const c = type === 'call' ? pool[pool.length - 1] : pool[0]
  const strike = Number(c.strike_price)
  const out = empty(c.symbol, type, strike, expiry, '')
  delete out.note
  out.openInterest = c.open_interest != null ? Number(c.open_interest) : null
  out.openInterestDate = c.open_interest_date ?? null
  const snap = await alpacaGet(`${dataBase()}/v1beta1/options/snapshots`, { symbols: c.symbol, feed: 'indicative' })
  const s = snap.snapshots?.[c.symbol]
  if (s) {
    out.bid = s.latestQuote?.bp ?? null
    out.ask = s.latestQuote?.ap ?? null
    out.quoteTime = s.latestQuote?.t ?? null
    out.last = s.latestTrade?.p ?? null
    out.volume = s.dailyBar?.v ?? null
    if (out.bid != null && out.ask != null && out.ask > 0) { out.mid = Math.round(((out.bid + out.ask) / 2) * 1000) / 1000; out.spreadPct = Math.round(((out.ask - out.bid) / out.mid) * 10000) / 100 }
    out.entry = out.mid
    out.priceSource = out.mid != null ? 'quote_mid' : null
    if (Number.isFinite(s.impliedVolatility)) { out.iv = s.impliedVolatility; out.ivSource = 'snapshot' }
  }
  if (out.iv === null && out.entry !== null) {
    const T = (nyToMs(expiry, '16:00') - ev.alertMs) / YEAR_MS
    out.iv = solveIv(out.entry, ev.entry, strike, T, type)
    out.ivSource = out.iv !== null ? 'solved' : null
  }
  Object.assign(out, simulate(ev, out))
  return out
}

// History: same-day contract's 1m trade bar at the alert minute (no quotes).
const barCache = new Map<string, Array<{ t: number; c: number; v: number }>>()
export const historicalOption = async (ev: HaRsiEvent, day: string): Promise<OptionPick> => {
  const type: OptionType = ev.direction === 'bullish' ? 'call' : 'put'
  const strike = pickStrike(ev.entry, type)
  const contract = occ(ev.symbol, day, type, strike)
  let bars = barCache.get(contract)
  if (!bars) {
    const res = await alpacaGet(`${dataBase()}/v1beta1/options/bars`, { symbols: contract, timeframe: '1Min', start: `${day}T13:00:00Z`, end: `${day}T21:00:00Z`, limit: 10000 })
    bars = (res.bars?.[contract] ?? []).map((b: any) => ({ t: Date.parse(b.t), c: b.c, v: b.v }))
    barCache.set(contract, bars!)
  }
  // Last trade bar at or before the alert's minute, no older than 5 minutes.
  const bar = [...bars!].reverse().find(b => b.t <= ev.alertMs - 60_000 && b.t >= ev.alertMs - 6 * 60_000)
  if (!bar) return empty(contract, type, strike, day, bars!.length ? 'no trade within 5 min of the alert' : 'no same-day contract bars')
  const out = empty(contract, type, strike, day, '')
  delete out.note
  out.last = bar.c
  out.entry = bar.c
  out.priceSource = 'trade_bar'
  out.volume = bars!.filter(b => b.t < ev.alertMs).reduce((a, b) => a + (b.v ?? 0), 0)
  const T = (nyToMs(day, '16:00') - ev.alertMs) / YEAR_MS
  out.iv = solveIv(bar.c, ev.entry, strike, T, type)
  out.ivSource = out.iv !== null ? 'solved' : null
  Object.assign(out, simulate(ev, out))
  return out
}
