// Nightly open-interest snapshot per strike for SPY/QQQ/IWM (Phase 1, item 6;
// Phase 5 builds estimated GEX from it). Past values can't be backfilled, so
// this has to run every trading night.
//
// What Alpaca actually returns (checked 2026-12-05):
//  - /v2/options/contracts: open_interest + open_interest_date per contract.
//    OI lags: on Sat 12-05 the newest open_interest_date was Thu 12-03. ~35%
//    of contracts (mostly far strikes / new listings) have no OI at all.
//    No IV or greeks.
//  - /v1beta1/options/snapshots (indicative feed): IV, delta, gamma, last
//    quote per contract. Stored alongside so Phase 5 can compute gamma with
//    our own Black-Scholes or compare with Alpaca's.
import { supabase } from '../supabaseAdmin.js'
import { OI_SNAPSHOT } from './config.js'
import { alpacaGet, nyDate } from './marketData.js'

const tradingBase = () => process.env.ALPACA_API_BASE_URL || 'https://paper-api.alpaca.markets'
const dataBase = () => process.env.ALPACA_DATA_BASE_URL || 'https://data.alpaca.markets'

const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))

export interface OiSnapshotSummary {
  snapshotDate: string
  bySymbol: Record<string, { spot: number | null; contracts: number; withOi: number; withGamma: number; oiDates: string[] }>
  rowsWritten: number
}

export const takeOiSnapshot = async (now = new Date()): Promise<OiSnapshotSummary> => {
  const snapshotDate = nyDate(now.getTime())
  const expTo = addDays(snapshotDate, OI_SNAPSHOT.maxDte)
  const summary: OiSnapshotSummary = { snapshotDate, bySymbol: {}, rowsWritten: 0 }

  // IEX: the free plan refuses recent SIP data. Spot only centres the strike
  // band and is stored for reference, so IEX's last trade is close enough.
  const spots = await alpacaGet(`${dataBase()}/v2/stocks/snapshots`, { symbols: OI_SNAPSHOT.symbols.join(','), feed: 'iex' })

  for (const symbol of OI_SNAPSHOT.symbols) {
    const spot = num(spots?.[symbol]?.latestTrade?.p) ?? num(spots?.[symbol]?.dailyBar?.c)
    if (spot === null) throw new Error(`no underlying price for ${symbol}`)
    const lo = Math.floor(spot * (1 - OI_SNAPSHOT.strikeBandPct))
    const hi = Math.ceil(spot * (1 + OI_SNAPSHOT.strikeBandPct))

    const contracts: any[] = []
    let token: string | undefined
    do {
      const params: Record<string, string | number> = {
        underlying_symbols: symbol, status: 'active', expiration_date_gte: snapshotDate, expiration_date_lte: expTo,
        strike_price_gte: lo, strike_price_lte: hi, limit: 10000
      }
      if (token) params.page_token = token
      const data = await alpacaGet(`${tradingBase()}/v2/options/contracts`, params)
      contracts.push(...(data.option_contracts ?? []))
      token = data.next_page_token ?? undefined
    } while (token)

    const snaps: Record<string, any> = {}
    token = undefined
    do {
      const params: Record<string, string | number> = {
        feed: 'indicative', expiration_date_gte: snapshotDate, expiration_date_lte: expTo,
        strike_price_gte: lo, strike_price_lte: hi, limit: 1000
      }
      if (token) params.page_token = token
      const data = await alpacaGet(`${dataBase()}/v1beta1/options/snapshots/${symbol}`, params)
      Object.assign(snaps, data.snapshots ?? {})
      token = data.next_page_token ?? undefined
    } while (token)

    const rows = contracts.map(c => {
      const s = snaps[c.symbol]
      return {
        snapshot_date: snapshotDate,
        underlying: symbol,
        underlying_price: spot,
        option_symbol: c.symbol,
        expiration_date: c.expiration_date,
        strike: Number(c.strike_price),
        contract_type: c.type,
        open_interest: num(c.open_interest),
        open_interest_date: c.open_interest_date ?? null,
        close_price: num(c.close_price),
        close_price_date: c.close_price_date ?? null,
        implied_volatility: num(s?.impliedVolatility),
        delta: num(s?.greeks?.delta),
        gamma: num(s?.greeks?.gamma),
        bid: num(s?.latestQuote?.bp),
        ask: num(s?.latestQuote?.ap)
      }
    })

    for (let i = 0; i < rows.length; i += OI_SNAPSHOT.upsertBatch) {
      const { error } = await supabase.from('oi_snapshots').upsert(rows.slice(i, i + OI_SNAPSHOT.upsertBatch), { onConflict: 'snapshot_date,option_symbol' })
      if (error) throw error
    }
    summary.rowsWritten += rows.length
    summary.bySymbol[symbol] = {
      spot,
      contracts: rows.length,
      withOi: rows.filter(r => r.open_interest !== null).length,
      withGamma: rows.filter(r => r.gamma !== null).length,
      oiDates: [...new Set(rows.map(r => r.open_interest_date).filter(Boolean) as string[])].sort()
    }
  }
  return summary
}
