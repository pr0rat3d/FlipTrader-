// Estimated GEX profile per strike (Phase 5). Pure: rows in, profile out.
//
// ESTIMATED: dealer positioning is not public. This assumes the convention in
// GEX.convention (default: dealers long calls, short puts, the one GEX sites
// use) and applies it to every contract's open interest.
//
//   gamma_i      = Black-Scholes gamma (server/optionsGreeks.ts bsGamma) at
//                  spot, T = profile reference time -> expiry 16:00 ET
//   GEX_i ($/1%) = gamma_i x OI_i x 100 x spot^2 x 0.01
//   net(strike)  = sum(call GEX) - sum(put GEX)  across expirations <= 30 DTE
//                  (sign flipped under the other convention)
//
// King node = the strike with the largest |net| within GEX.kingDistancePct of
// spot; top N = the N largest |net| in the same band.
import { GEX } from '../config.js'
import { bsGamma, bsPrice, RISK_FREE_RATE } from '../optionsGreeks.js'

export interface OiRow {
  option_symbol: string
  expiration_date: string
  strike: number
  contract_type: 'call' | 'put'
  open_interest: number | null
  open_interest_date: string | null
  close_price: number | null
  implied_volatility: number | null
  gamma: number | null // Alpaca's indicative gamma (comparison only)
  bid: number | null
  ask: number | null
}

export interface StrikeGex {
  strike: number
  callGex: number
  putGex: number
  netGex: number
  callOi: number
  putOi: number
  netGexAlpaca: number // same formula with Alpaca's gamma, where it has one (sanity check)
}

export interface GexNode { rank: number; strike: number; netGex: number; sign: 1 | -1 }

export interface GexProfile {
  spot: number
  refMs: number
  oiDate: string | null // newest open_interest_date used
  totalNetGex: number
  strikes: StrikeGex[]
  king: GexNode | null
  top: GexNode[]
  kingAlpaca: number | null // king strike when Alpaca's gamma is used instead (sanity check)
  stats: { contracts: number; used: number; noOi: number; expired: number; noIv: number; ivSolved: number; oiDates: Record<string, number> }
}

const YEAR_MS = 365 * 86_400_000

// Expiry instant: 16:00 New York on the expiration date. EST/EDT resolved by
// formatting; avoids pulling the market calendar into a pure module.
export const expiryMs = (date: string): number => {
  const guess = Date.parse(`${date}T21:00:00Z`) // 16:00 EST
  const hh = Number(new Date(guess).toLocaleString('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false }))
  return guess - (hh - 16) * 3_600_000
}

// IV from a price by bisection, unfloored T (optionsGreeks.impliedVolatility
// floors T at one day, which misprices 0DTE).
const solveIv = (price: number, spot: number, strike: number, T: number, type: 'call' | 'put'): number | null => {
  let lo = 0.01, hi = 5
  const f = (s: number) => bsPrice(spot, strike, T, RISK_FREE_RATE, s, type)
  if (!(price > f(lo)) || !(price < f(hi))) return null
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (f(m) < price) lo = m; else hi = m }
  return (lo + hi) / 2
}

export const buildProfile = (rows: OiRow[], spot: number, refMs: number, cfg = GEX): GexProfile => {
  const sign = cfg.convention === 'dealer_long_calls_short_puts' ? 1 : -1
  const k = cfg.contractMultiplier * spot * spot * 0.01
  const by = new Map<number, StrikeGex>()
  const stats: GexProfile['stats'] = { contracts: rows.length, used: 0, noOi: 0, expired: 0, noIv: 0, ivSolved: 0, oiDates: {} }
  for (const r of rows) {
    const exp = expiryMs(r.expiration_date)
    if (exp <= refMs) { stats.expired++; continue }
    const oi = r.open_interest
    if (oi === null || !(oi > 0)) { stats.noOi++; continue }
    const T = Math.max((exp - refMs) / YEAR_MS, cfg.minTYears)
    let iv = r.implied_volatility !== null && r.implied_volatility > 0 ? r.implied_volatility : null
    if (iv === null) {
      const mid = r.bid !== null && r.ask !== null && r.bid > 0 && r.ask >= r.bid ? (r.bid + r.ask) / 2 : null
      iv = (mid !== null ? solveIv(mid, spot, r.strike, T, r.contract_type) : null) ?? (r.close_price !== null ? solveIv(r.close_price, spot, r.strike, T, r.contract_type) : null)
      if (iv !== null) stats.ivSolved++
    }
    if (iv === null) { stats.noIv++; continue }
    stats.used++
    if (r.open_interest_date) stats.oiDates[r.open_interest_date] = (stats.oiDates[r.open_interest_date] ?? 0) + 1
    const g = bsGamma(spot, r.strike, T, RISK_FREE_RATE, iv)
    const gex = g * oi * k
    const gexA = r.gamma !== null ? r.gamma * oi * k : 0
    const s = by.get(r.strike) ?? { strike: r.strike, callGex: 0, putGex: 0, netGex: 0, callOi: 0, putOi: 0, netGexAlpaca: 0 }
    if (r.contract_type === 'call') { s.callGex += gex; s.callOi += oi; s.netGexAlpaca += sign * gexA } else { s.putGex += gex; s.putOi += oi; s.netGexAlpaca -= sign * gexA }
    s.netGex = sign * (s.callGex - s.putGex)
    by.set(r.strike, s)
  }
  const strikes = [...by.values()].sort((a, b) => a.strike - b.strike)
  const band = strikes.filter(s => Math.abs(s.strike - spot) <= cfg.kingDistancePct * spot)
  const ranked = [...band].sort((a, b) => Math.abs(b.netGex) - Math.abs(a.netGex) || a.strike - b.strike)
  const top: GexNode[] = ranked.slice(0, cfg.topN).filter(s => s.netGex !== 0).map((s, i) => ({ rank: i + 1, strike: s.strike, netGex: s.netGex, sign: s.netGex > 0 ? 1 : -1 }))
  const rankedA = [...band].sort((a, b) => Math.abs(b.netGexAlpaca) - Math.abs(a.netGexAlpaca))
  const dates = Object.keys(stats.oiDates).sort()
  return {
    spot, refMs, oiDate: dates.length ? dates[dates.length - 1] : null,
    totalNetGex: strikes.reduce((a, s) => a + s.netGex, 0),
    strikes, king: top[0] ?? null, top,
    kingAlpaca: rankedA[0] && rankedA[0].netGexAlpaca !== 0 ? rankedA[0].strike : null,
    stats
  }
}

// Top-N node nearest to a price within maxDist (HA-RSI GEX factor, S/R overlay).
export const nodeNear = (top: GexNode[], price: number, maxDist: number): GexNode | null => {
  let best: GexNode | null = null
  for (const n of top) { const d = Math.abs(n.strike - price); if (d <= maxDist && (!best || d < Math.abs(best.strike - price))) best = n }
  return best
}
