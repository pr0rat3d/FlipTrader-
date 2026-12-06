// One indicator module for server/, scripts/ and src/ (Phase 2, 2026-12-05).
//
//  core.ts            RSI, MACD, library ATR, ADX, CCI, EMA, RSI divergence,
//                     MACD curl, histogram deceleration (live DIV inputs;
//                     moved verbatim from src/lib/technicalIndicators.ts)
//  series.ts          index-aligned series (NaN warm-up): RSI, MACD line, EMA,
//                     ATR on regular candles; atrOnHeikinAshi (backtest only)
//  atrTradingView.ts  TradingView-matching Wilder ATR + OHLC resampling
//                     (scoring and all new code)
//  heikinAshi.ts      Heikin Ashi
//  vwap.ts            session VWAP
//  swingPoints.ts     fractal swing highs/lows
//  trendlines.ts      diagonal trendline engine (from the TTF backtest)
//
// Support/resistance stays in server/supportResistance.ts (it reads the DB);
// Phase 3 extends it on top of swingPoints.ts.
export * from './core.js'
export * from './series.js'
export * from './atrTradingView.js'
export * from './heikinAshi.js'
export * from './vwap.js'
export * from './swingPoints.js'
export * from './trendlines.js'
export * from './pineRsi.js'
export * from './divergence.js'
