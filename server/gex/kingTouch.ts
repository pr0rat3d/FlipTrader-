// King node touch detection (Phase 5). Pure replay over one session's closed
// 1m bars; live (IEX, every minute) and the nightly official record (SIP) both
// call it.
//
// Touch: a closed 1m bar whose low <= K <= high, or that gaps across K (the
// previous close on one side, this bar entirely on the other). The approach
// side is where the previous close sat. A touch re-arms only after a 1m close
// at least GEX.touch.rearmAtr5m x 5m ATR away from K.
//
// Each touch is scored two ways by the Phase 1 scorer, because the sign only
// suggests a reaction:
//   fade  = trade the reversal (approached from below -> short, above -> long)
//   break = trade the continuation (the opposite direction)
// The "expected" play is fade when net GEX > 0 (pin/hold) and break when < 0.
import { GEX, SCORING } from '../config.js'
import { atrAtAlert } from '../scoring/atrScorer.js'
import { OhlcBar } from '../../shared/indicators/atrTradingView.js'
import { GexNode } from './profile.js'

export type Feed = 'iex' | 'sip'
export type Dir = 'bullish' | 'bearish'

export interface KingTouch {
  key: string
  symbol: string
  feed: Feed
  date: string
  alertMs: number // touch bar close
  king: GexNode
  approach: 'from_below' | 'from_above'
  entry: number
  atr5m: number | null
  fadeDir: Dir
  breakDir: Dir
  expected: 'fade' | 'break'
  expectedDir: Dir
  tp: [number, number, number] | null // for the expected direction
  stop: number | null
}

const MIN = 60_000
const r2 = (x: number) => Math.round(x * 100) / 100

export const replayKingTouches = (inp: {
  symbol: string; feed: Feed; date: string; openMs: number; closeMs: number
  bars1m: OhlcBar[] // warm-up sessions + this day, regular session only, sorted
  king: GexNode | null
  untilMs?: number
}, cfg = GEX): KingTouch[] => {
  const out: KingTouch[] = []
  const K = inp.king?.strike
  if (K === undefined || !inp.king) return out
  const until = inp.untilMs ?? Infinity
  const start = inp.bars1m.findIndex(b => b.t >= inp.openMs)
  if (start < 0) return out
  let armed = true
  let rearmDist = 0
  for (let i = start; i < inp.bars1m.length; i++) {
    const b = inp.bars1m[i]
    const T = b.t + MIN
    if (b.t >= inp.closeMs || T > until) break
    const prevC = i > 0 ? inp.bars1m[i - 1].c : b.o
    if (!armed) {
      if (Math.abs(b.c - K) >= rearmDist) armed = true
      continue
    }
    const inRange = b.l <= K && K <= b.h
    const gapped = (prevC < K && b.l > K) || (prevC > K && b.h < K)
    if (!inRange && !gapped) continue
    const ref: number = prevC !== K ? prevC : b.o
    if (ref === K) continue // started exactly on the node: no approach side
    const approach = ref < K ? 'from_below' : 'from_above'
    const fadeDir: Dir = approach === 'from_below' ? 'bearish' : 'bullish'
    const breakDir: Dir = fadeDir === 'bullish' ? 'bearish' : 'bullish'
    const expected = inp.king.sign > 0 ? 'fade' : 'break'
    const expectedDir = expected === 'fade' ? fadeDir : breakDir
    const atr = atrAtAlert(inp.bars1m.slice(0, i + 1), T, SCORING)
    const s = expectedDir === 'bullish' ? 1 : -1
    out.push({
      key: `${inp.symbol}|${inp.feed}|${inp.date}|${K}|${T}`,
      symbol: inp.symbol, feed: inp.feed, date: inp.date, alertMs: T, king: inp.king, approach,
      entry: b.c, atr5m: atr, fadeDir, breakDir, expected, expectedDir,
      tp: atr ? (SCORING.tpAtr.map(k => r2(b.c + s * k * atr)) as [number, number, number]) : null,
      stop: atr ? r2(b.c - s * SCORING.stopAtr * atr) : null
    })
    armed = false
    rearmDist = (atr ?? 0) * cfg.touch.rearmAtr5m
    // Re-arm check starts on the next bar.
  }
  return out
}
