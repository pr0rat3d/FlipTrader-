// Fractal swing points: bar p is a swing low when its value is STRICTLY below
// the k bars on each side (swing high: strictly above). A swing at p is only
// known once bar p + k has closed - callers must not use it earlier.

// `value(i)` returns the series value to test (e.g. low for swing lows, or
// -high to find swing highs with the same code).
export const isStrictPivot = (value: (i: number) => number, p: number, k: number): boolean => {
  const v = value(p)
  for (let j = p - k; j <= p + k; j++) if (j !== p && !(v < value(j))) return false
  return true
}

export interface SwingPoint {
  index: number
  price: number
  kind: 'high' | 'low'
}

// All confirmed swing highs and lows in `bars` (the last k bars can't be
// confirmed yet and are never returned).
export const findSwingPoints = (bars: Array<{ high: number; low: number }>, k = 3): SwingPoint[] => {
  const out: SwingPoint[] = []
  for (let p = k; p + k < bars.length; p++) {
    if (isStrictPivot(i => bars[i].low, p, k)) out.push({ index: p, price: bars[p].low, kind: 'low' })
    if (isStrictPivot(i => -bars[i].high, p, k)) out.push({ index: p, price: bars[p].high, kind: 'high' })
  }
  return out
}
