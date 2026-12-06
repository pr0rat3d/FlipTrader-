// A5 shadow (Phase 2, 2026-12-05): DIV decided on CLOSED 5m bars.
//
// Live DIV (scan-confluence.ts) runs analyzeCandles on Twelve Data's 5m series
// including the still-forming last bar, so a divergence can appear and vanish
// inside one bar. This runs the identical detection (same lookbacks, same
// full-confluence suppression, same confidence modifiers) on the bars that have
// closed, and records what it would have alerted to shadow_alerts. Entry is the
// live price live DIV would use (the forming bar's latest close), so the only
// difference being measured is the decision timing.
//
// Never alerts, never inserts day_trade_alerts/profit_targets (which feed
// execution). Scored into atr_outcomes as source 'shadow:div_closed_bar'.
import { supabase } from '../supabaseAdmin.js'
import { analyzeCandles } from '../indicators.js'
import { calculateADX } from '../../shared/indicators/core.js'
import { getDailyLevels, calculateOpeningRange } from '../supportResistance.js'
import { detectCandlestickPattern } from '../candlestickPatterns.js'
import { applyConfidenceModifiers } from '../confidenceModifiers.js'
import { detectORBBreakout } from '../orb.js'
import { nyToMs } from '../scoring/marketData.js'
import { PerSymbolSignal, MACD_CURL_LOOKBACK_BARS, RSI_DIVERGENCE_LOOKBACK_BARS, HISTOGRAM_DECELERATION_BARS } from './confluenceCommon.js'
import { Candle } from '../twelvedata.js'

export const SHADOW_VARIANT_DIV_CLOSED = 'div_closed_bar'
const BAR_MS = 5 * 60_000

// Twelve Data datetimes are New York local ("YYYY-MM-DD HH:MM:SS").
const barStartMs = (c: Candle): number | null => {
  const m = c.datetime.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/)
  return m ? nyToMs(m[1], `${m[2]}:${m[3]}`) : null
}

export const closedCandles = (candles: Candle[], nowMs: number): { closed: Candle[]; droppedForming: boolean } => {
  const last = candles[candles.length - 1]
  const start = last ? barStartMs(last) : null
  const forming = start !== null && start + BAR_MS > nowMs
  return { closed: forming ? candles.slice(0, -1) : candles, droppedForming: forming }
}

export const recordDivClosedBarShadow = async (
  perSymbolSignals: PerSymbolSignal[],
  vixChangePct: number | null,
  liveDivFired: string | null
): Promise<{ fired: string[]; suppressedByFullConfluence: boolean } | { error: string }> => {
  try {
    const now = new Date()
    const closedSignals = perSymbolSignals.map(s => {
      const { closed, droppedForming } = closedCandles(s.candles, now.getTime())
      const sig = analyzeCandles(closed.map(c => c.close), MACD_CURL_LOOKBACK_BARS, RSI_DIVERGENCE_LOOKBACK_BARS, HISTOGRAM_DECELERATION_BARS)
      const adx = sig ? calculateADX(closed.map(c => c.high), closed.map(c => c.low), closed.map(c => c.close), 14) : []
      return { s, closed, droppedForming, sig, adx: adx[adx.length - 1]?.adx ?? null }
    }).filter(x => x.sig)

    // Same suppression as live: full confluence on these bars means no DIV.
    if (closedSignals.some(x => x.sig!.rsiDivergence && x.sig!.rsiDivergence === x.sig!.macdCurl)) {
      return { fired: [], suppressedByFullConfluence: true }
    }

    const fired: string[] = []
    for (const direction of ['bullish', 'bearish'] as const) {
      const divergent = closedSignals.filter(x => x.sig!.rsiDivergence === direction && x.sig!.histogramDeceleration === direction)
      if (divergent.length < 1) continue
      const rep = divergent.find(x => x.s.symbol === 'SPY') || divergent[0]

      const dailyLevels = await getDailyLevels(rep.s.symbol)
      const patternMatch = detectCandlestickPattern(rep.closed)
      const openingRange = calculateOpeningRange(rep.closed)
      const orbDirection = detectORBBreakout(rep.closed, openingRange?.orh ?? null, openingRange?.orl ?? null)
      const baseConfidence = divergent.length === 3 ? 0.80 : divergent.length === 2 ? 0.65 : 0.50
      const confidence = applyConfidenceModifiers(baseConfidence, {
        direction,
        dailyEma50: dailyLevels?.dailyEma50 ?? null,
        dailyEma200: dailyLevels?.dailyEma200 ?? null,
        candlestickDirection: patternMatch?.direction ?? null,
        orbBreakoutDirection: orbDirection,
        vixChangePct,
        now
      })

      const indices = divergent.map(x => x.s.symbol)
      const rows = divergent.map(x => ({
        variant: SHADOW_VARIANT_DIV_CLOSED,
        symbol: x.s.symbol,
        direction,
        alert_time: now.toISOString(),
        entry_price: x.s.entryPrice, // live price, same as live DIV's entry
        confidence,
        adx: rep.adx, // live DIV stores the representative's ADX too
        indices_triggered: indices,
        live_div_fired: liveDivFired === direction,
        details: {
          signalBarClose: x.closed[x.closed.length - 1]?.close ?? null,
          signalBarTime: x.closed[x.closed.length - 1]?.datetime ?? null,
          droppedFormingBar: x.droppedForming,
          legAdx: x.adx
        }
      }))
      const { error } = await supabase.from('shadow_alerts').insert(rows)
      if (error) throw error
      fired.push(direction)
    }
    return { fired, suppressedByFullConfluence: false }
  } catch (error) {
    console.error('DIV closed-bar shadow failed:', error instanceof Error ? error.message : String(error))
    return { error: error instanceof Error ? error.message : String(error) }
  }
}
