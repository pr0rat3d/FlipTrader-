import { RSI, MACD, EMA, ATR } from 'technicalindicators'
import type { HACandle } from './heikinAshi.js'

// technicalindicators returns arrays shorter than the input (warm-up
// dropped from the front); pad with NaN so index i lines up with bar i.
export const alignEnd = (values: number[], length: number): number[] =>
  [...new Array(Math.max(0, length - values.length)).fill(NaN), ...values]

export const rsiSeries = (closes: number[], period: number): number[] =>
  alignEnd(RSI.calculate({ values: closes, period }), closes.length)

export const macdLineSeries = (closes: number[]): number[] =>
  alignEnd(MACD.calculate({ values: closes, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, SimpleMAOscillator: false, SimpleMASignal: false })
    .map(m => m.MACD ?? NaN), closes.length)

export const emaSeries = (closes: number[], period: number): number[] =>
  alignEnd(EMA.calculate({ values: closes, period }), closes.length)

// ATR series on REGULAR candles (technicalindicators' Wilder ATR, which drops
// the first bar - the same numbers as calculateATR in ./core.ts).
export const atrSeries = (bars: Array<{ high: number; low: number; close: number }>, period: number): number[] =>
  alignEnd(ATR.calculate({ high: bars.map(c => c.high), low: bars.map(c => c.low), close: bars.map(c => c.close), period }), bars.length)

// ATR on Heikin Ashi candles. TTF BACKTEST ONLY (trendline touch tolerance and
// line-stop offset, as originally specced). Not for targets or stops anywhere:
// the ground rule is ATR from regular candles. Named so it can't be picked up
// by accident.
export const atrOnHeikinAshi = (ha: HACandle[], period: number): number[] => atrSeries(ha, period)
