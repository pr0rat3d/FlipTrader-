// RSI exactly as TradingView's Pine rsi(src, len) computes it:
//   change = src - src[1] (na on the first bar)
//   up = rma(max(change, 0), len), down = rma(-min(change, 0), len)
//   rma seeds with the SMA of its first `len` values, then
//   rma = (prev * (len - 1) + x) / len  (Wilder smoothing)
//   rsi = down == 0 ? 100 : up == 0 ? 0 : 100 - 100 / (1 + up / down)
// Returns one value per input bar (NaN until seeded: index < len).
// Wilder smoothing forgets its start slowly ((len-1)/len per bar): with
// len 14, 100 bars of warm-up leave < 0.1% of the seed's influence.
export const pineRsi = (src: number[], len = 14): number[] => {
  const out = new Array<number>(src.length).fill(NaN)
  let up = 0, down = 0, n = 0
  for (let i = 1; i < src.length; i++) {
    const ch = src[i] - src[i - 1]
    const u = Math.max(ch, 0), d = Math.max(-ch, 0)
    n++
    if (n <= len) {
      up += u; down += d
      if (n < len) continue
      up /= len; down /= len
    } else {
      up = (up * (len - 1) + u) / len
      down = (down * (len - 1) + d) / len
    }
    out[i] = down === 0 ? 100 : up === 0 ? 0 : 100 - 100 / (1 + up / down)
  }
  return out
}

// Same computation, also returning Wilder's up/down averages after each bar so
// a caller can extend the series by one hypothetical bar (a still-forming
// higher-timeframe bar) without recomputing: see rsiWithNext.
export interface RsiState { rsi: number[]; up: number[]; down: number[] }
export const pineRsiState = (src: number[], len = 14): RsiState => {
  const rsi = new Array<number>(src.length).fill(NaN)
  const upA = new Array<number>(src.length).fill(NaN)
  const downA = new Array<number>(src.length).fill(NaN)
  let up = 0, down = 0, n = 0
  for (let i = 1; i < src.length; i++) {
    const ch = src[i] - src[i - 1]
    const u = Math.max(ch, 0), d = Math.max(-ch, 0)
    n++
    if (n <= len) {
      up += u; down += d
      if (n < len) continue
      up /= len; down /= len
    } else {
      up = (up * (len - 1) + u) / len
      down = (down * (len - 1) + d) / len
    }
    upA[i] = up; downA[i] = down
    rsi[i] = down === 0 ? 100 : up === 0 ? 0 : 100 - 100 / (1 + up / down)
  }
  return { rsi, up: upA, down: downA }
}

// RSI if one more bar with source value `next` followed bar `i`.
export const rsiWithNext = (s: RsiState, src: number[], i: number, next: number, len = 14): number => {
  if (!(i >= 0) || Number.isNaN(s.up[i])) return NaN
  const ch = next - src[i]
  const up = (s.up[i] * (len - 1) + Math.max(ch, 0)) / len
  const down = (s.down[i] * (len - 1) + Math.max(-ch, 0)) / len
  return down === 0 ? 100 : up === 0 ? 0 : 100 - 100 / (1 + up / down)
}
