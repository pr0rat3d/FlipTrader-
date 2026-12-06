// TradingView-matching ATR and OHLC resampling, used by the ATR scorer and all
// new code. Not the same numbers as calculateATR in ./core.ts (the
// technicalindicators library skips the first bar's true range): that one
// stays as-is because live DIV stops depend on it. The two converge after a
// few dozen bars but differ on short series.

export interface OhlcBar {
  t: number // bar start, epoch ms
  o: number
  h: number
  l: number
  c: number
}

const MIN = 60_000

// Wilder ATR, same as TradingView ta.atr: TR of the first bar is high-low,
// RMA seeded with the simple mean of the first `period` TRs.
export const wilderAtr = (bars: Array<{ h: number; l: number; c: number }>, period: number): number | null => {
  if (bars.length < period) return null
  const tr = bars.map((b, i) => i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)))
  let atr = tr.slice(0, period).reduce((a, b) => a + b, 0) / period
  for (let i = period; i < tr.length; i++) atr = (atr * (period - 1) + tr[i]) / period
  return atr
}

// 1m regular-session bars -> N-minute bars on the clock grid (9:30 ET sits on
// every 5m grid since ET offsets are whole hours). Input must already be
// regular-session only and sorted.
export const resampleBars = (bars: OhlcBar[], minutes: number): OhlcBar[] => {
  const out: OhlcBar[] = []
  const span = minutes * MIN
  for (const b of bars) {
    const t = Math.floor(b.t / span) * span
    const last = out[out.length - 1]
    if (last && last.t === t) {
      last.h = Math.max(last.h, b.h)
      last.l = Math.min(last.l, b.l)
      last.c = b.c
    } else {
      out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c })
    }
  }
  return out
}
