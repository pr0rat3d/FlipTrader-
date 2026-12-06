// Pivot-based RSI divergence (Phase 4, HA-RSI TTF). Swing points are N-bar
// fractals (./swingPoints.ts); only swings confirmed by `lastIdx` count.
//   bullish: the two most recent swing LOWS within the lookback make a lower
//            low in price while RSI makes a higher low.
//   bearish: the two most recent swing HIGHS make a higher high in price while
//            RSI makes a lower high.
// Live DIV (server/indicators.ts -> core.ts detectRSIDivergence) uses a
// different, older close-based rule and is deliberately NOT routed through
// this: DIV feeds execution and its inputs are pinned by divGolden.test.ts.
import { isStrictPivot } from './swingPoints.js'

export interface DivSwing { idx: number; t: number; price: number; rsi: number }
export interface DivergenceResult { found: boolean; a: DivSwing | null; b: DivSwing | null }

export const pivotDivergence = (
  bars: Array<{ t: number; h: number; l: number }>,
  rsi: number[],
  lastIdx: number,
  direction: 'bullish' | 'bearish',
  swingN = 3,
  lookbackBars = 30
): DivergenceResult => {
  const first = Math.max(swingN, lastIdx - lookbackBars + 1)
  const val = direction === 'bullish' ? (i: number) => bars[i].l : (i: number) => -bars[i].h
  const swings: number[] = []
  for (let p = first; p + swingN <= lastIdx; p++) if (isStrictPivot(val, p, swingN)) swings.push(p)
  if (swings.length < 2) return { found: false, a: null, b: null }
  const pa = swings[swings.length - 2], pb = swings[swings.length - 1]
  const mk = (i: number): DivSwing => ({ idx: i, t: bars[i].t, price: direction === 'bullish' ? bars[i].l : bars[i].h, rsi: rsi[i] })
  const a = mk(pa), b = mk(pb)
  if (Number.isNaN(a.rsi) || Number.isNaN(b.rsi)) return { found: false, a, b }
  const found = direction === 'bullish' ? b.price < a.price && b.rsi > a.rsi : b.price > a.price && b.rsi < a.rsi
  return { found, a, b }
}
