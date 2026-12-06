import { Candle } from '../twelvedata.js'

// Pieces shared by scan-confluence.ts (live DIV) and the archived retired
// signal runners (archive/server/retiredConfluenceSignals.ts). Moved out of
// scan-confluence.ts unchanged (Phase 2).

// Stop-loss = entry price minus (bullish) or plus (bearish) 1.5x ATR - a common
// day-trading default, not load-bearing anywhere downstream, easy to tune.
export const ATR_STOP_MULTIPLIER = 1.5

// Below this, an alert still gets recorded (and tracked in Performance) but doesn't
// push a notification - filters out the single weakest tier from each signal family
// (STF's 0.55, and IV's weakest 2-index gap-fill case at 0.585) while still notifying
// on everything else. Adjust freely; nothing downstream depends on this exact value.
export const NOTIFICATION_CONFIDENCE_THRESHOLD = 0.6

export interface PerSymbolSignal {
  symbol: string
  rsiDivergence: string | null
  macdCurl: string | null
  histogramDeceleration: string | null
  entryPrice: number
  target50EMA: number
  atr: number | null
  // Trend STRENGTH (not direction) - see execute-alerts.ts's
  // DIV_ADX_TREND_GATE for why this is computed here (2026-07-23).
  adx: number | null
  candles: Candle[]
}

export const stopLossFor = (direction: 'bullish' | 'bearish', entryPrice: number, atr: number | null): number | null => {
  if (atr === null) return null
  return direction === 'bullish' ? entryPrice - ATR_STOP_MULTIPLIER * atr : entryPrice + ATR_STOP_MULTIPLIER * atr
}

// How far back a MACD cross can be and still "back" a fresh breakout/
// continuation - a fixed, continuously-rolling window (NOT reset at each
// session's calendar-day boundary, which was tried first and found to miss
// crosses from late in the prior session - see analyzeCandles/git history,
// 2026-07-15). 30 bars on 5-min candles = ~2.5 trading hours; long enough to
// catch a cross from earlier today or late yesterday, short enough that a
// genuinely multi-day-stale cross still doesn't count as "recent."
export const MACD_CURL_LOOKBACK_BARS = 30

// How far back an RSI divergence can be and still count, mirroring
// MACD_CURL_LOOKBACK_BARS above but deliberately much smaller - a
// divergence is a specific price-extreme EVENT (a bar where price hit a
// new high/low that RSI didn't confirm), not a durable state like "MACD is
// still on the bullish side of its signal line." By the time several bars
// have passed, price has usually already moved on and invalidated the
// setup the divergence pointed at. 5 bars on 5-min candles = ~25 min -
// comfortably covers the ~12-minute divergence-to-MACD-cross gap found
// live 2026-07-15 (SPY: divergence at 2:36pm ET, cross at 2:48pm) with
// some margin, without going stale.
export const RSI_DIVERGENCE_LOOKBACK_BARS = 5

// How many consecutive shrinking-toward-zero histogram bars
// detectHistogramDeceleration requires before calling it a real turn
// rather than single-bar noise. 3 bars = ~15 min of sustained deceleration.
export const HISTOGRAM_DECELERATION_BARS = 3
