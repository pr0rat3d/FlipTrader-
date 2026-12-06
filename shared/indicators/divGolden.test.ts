// Run: npx tsx --test shared/indicators/*.test.ts
//
// Guardrail (Phase 2): live DIV's indicator inputs must not change, because DIV
// feeds execution. This pins analyzeCandles + library ATR/ADX/EMA outputs on a
// fixed seeded 5m-like series. If this fails, an indicator change would alter
// which DIV alerts fire - that needs explicit approval, not a new golden hash.
// (Verified 2026-12-05: 9,759 real 300-bar windows, old vs moved code, 0 diffs.)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'crypto'
import { analyzeCandles } from '../../server/indicators.js'
import { calculateATR, calculateADX, calculateEMA } from './core.js'
import { MACD_CURL_LOOKBACK_BARS, RSI_DIVERGENCE_LOOKBACK_BARS, HISTOGRAM_DECELERATION_BARS } from '../../server/signals/confluenceCommon.js'

const mulberry32 = (a: number) => () => {
  a |= 0; a = (a + 0x6d2b79f5) | 0
  let t = Math.imul(a ^ (a >>> 15), 1 | a)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

export const divFingerprint = (): string => {
  const rnd = mulberry32(20261205)
  const closes: number[] = [], highs: number[] = [], lows: number[] = []
  let p = 700
  for (let i = 0; i < 900; i++) {
    const o = p
    p += (rnd() - 0.5) * 1.6 + Math.sin(i / 40) * 0.25
    highs.push(Math.max(o, p) + rnd() * 0.4)
    lows.push(Math.min(o, p) - rnd() * 0.4)
    closes.push(p)
  }
  const h = createHash('sha256')
  for (let end = 300; end <= closes.length; end++) {
    const c = closes.slice(end - 300, end), hi = highs.slice(end - 300, end), lo = lows.slice(end - 300, end)
    h.update(JSON.stringify([
      analyzeCandles(c, MACD_CURL_LOOKBACK_BARS, RSI_DIVERGENCE_LOOKBACK_BARS, HISTOGRAM_DECELERATION_BARS),
      calculateATR(hi, lo, c, 14).at(-1),
      calculateADX(hi, lo, c, 14).at(-1),
      calculateEMA(c, 50)
    ]))
  }
  return h.digest('hex')
}

const GOLDEN = '4e987ab9c1ec21cb9a6ef76b898447ba5de9bde8c4474ac6c2ac692a0297ed4c'

test('live DIV indicator outputs are unchanged', () => {
  assert.equal(divFingerprint(), GOLDEN)
})
