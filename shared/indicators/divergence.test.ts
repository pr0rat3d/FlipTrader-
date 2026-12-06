// Run: npx tsx --test shared/indicators/divergence.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pivotDivergence } from './divergence.js'

// Two swing lows (N=3): price 99 then 98 (lower low), RSI 25 then 28 (higher low).
const mk = (lows: number[]) => lows.map((l, i) => ({ t: i * 300_000, h: l + 1, l }))
const lows = [101, 100.5, 100, 99, 100, 100.5, 101, 101.2, 100.6, 99.5, 98, 99.2, 100, 100.4, 100.8]
const rsiLows = [40, 35, 30, 25, 32, 38, 45, 46, 40, 33, 28, 34, 40, 44, 47]

test('bullish divergence: lower low in price, higher low in RSI', () => {
  const r = pivotDivergence(mk(lows), rsiLows, lows.length - 1, 'bullish', 3, 30)
  assert.equal(r.found, true)
  assert.equal(r.a?.price, 99)
  assert.equal(r.b?.price, 98)
  assert.ok(r.b!.rsi > r.a!.rsi)
})

test('no divergence when RSI also makes a lower low', () => {
  const rsi = rsiLows.map((v, i) => (i === 10 ? 20 : v))
  assert.equal(pivotDivergence(mk(lows), rsi, lows.length - 1, 'bullish', 3, 30).found, false)
})

test('swing must be confirmed by N bars after it (no lookahead)', () => {
  // Evaluated at index 12: the second low (idx 10) has only 2 bars after it.
  assert.equal(pivotDivergence(mk(lows), rsiLows, 12, 'bullish', 3, 30).found, false)
  assert.equal(pivotDivergence(mk(lows), rsiLows, 13, 'bullish', 3, 30).found, true)
})

test('bearish divergence mirrors: higher high, lower RSI high', () => {
  const bars = lows.map((l, i) => ({ t: i * 300_000, h: 200 - l, l: 199 - l }))
  const rsi = rsiLows.map(v => 100 - v)
  const r = pivotDivergence(bars, rsi, lows.length - 1, 'bearish', 3, 30)
  assert.equal(r.found, true)
  assert.ok(r.b!.price > r.a!.price && r.b!.rsi < r.a!.rsi)
})
