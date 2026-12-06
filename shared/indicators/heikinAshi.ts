// Heikin Ashi candles. Display and signal input only: never use HA prices for
// fills, targets or stops, and never compute target/stop ATR on HA candles.

export interface HACandle { open: number; high: number; low: number; close: number }

// Standard Heikin Ashi, continuous across sessions (same as a chart with
// extended history loaded).
export const heikinAshi = (bars: Array<{ open: number; high: number; low: number; close: number }>): HACandle[] => {
  const out: HACandle[] = []
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]
    const close = (b.open + b.high + b.low + b.close) / 4
    const open = i === 0 ? (b.open + b.close) / 2 : (out[i - 1].open + out[i - 1].close) / 2
    out.push({ open, high: Math.max(b.high, open, close), low: Math.min(b.low, open, close), close })
  }
  return out
}
