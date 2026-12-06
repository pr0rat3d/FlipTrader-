// Run: npx tsx --test server/scoring/*.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scoreAlert, atrAtAlert, markSetupStarts, wilderAtr, Bar1m } from './atrScorer.js'

// 2026-12-03 (EST, UTC-5): 9:30 ET = 14:30Z, 16:00 ET = 21:00Z.
const et = (hhmm: string, sec = 0) => {
  const [h, m] = hhmm.split(':').map(Number)
  return Date.UTC(2026, 11, 3, h + 5, m, sec)
}
const CLOSE = et('16:00')
const bar = (hhmm: string, o: number, h: number, l: number, c: number): Bar1m => ({ t: et(hhmm), o, h, l, c })
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`)

test('one candle touching TP1 and the stop counts as a loss and is flagged', () => {
  const r = scoreAlert({
    direction: 'bullish', entry: 100, atr: 1, alertMs: et('10:00', 30), sessionCloseMs: CLOSE,
    bars: [
      bar('10:00', 100, 102, 97, 100), // the bar the alert fired inside: ignored
      bar('10:01', 100, 100.6, 98.9, 99.5) // TP1 (100.5) and stop (99.0) both touched
    ]
  })
  assert.equal(r.outcome, 'loss')
  assert.equal(r.sameBarTie, true)
  assert.equal(r.maxTpReached, 0)
  assert.equal(r.rFlat, -1)
  assert.equal(r.rScaled, -1)
  assert.equal(r.timeToOutcomeSec, 90) // end of the 10:01 bar
})

test('neither level hit before the close = no result, reason session_close, marked to market', () => {
  const r = scoreAlert({
    direction: 'bullish', entry: 100, atr: 2, alertMs: et('15:50'), sessionCloseMs: CLOSE,
    bars: [bar('15:50', 100, 100.3, 99.8, 100.1), bar('15:59', 100.1, 100.4, 99.9, 100.2)]
  })
  assert.equal(r.outcome, 'no_result')
  assert.equal(r.noResultReason, 'session_close')
  near(r.rFlat, 0.1) // (100.2 - 100) / 2
  near(r.rScaled, 0.1)
  assert.equal(r.maxTpReached, 0)
})

test('neither hit with the 30 minutes ending before the close = no result, reason window_end', () => {
  const r = scoreAlert({
    direction: 'bullish', entry: 100, atr: 2, alertMs: et('11:00'), sessionCloseMs: CLOSE,
    bars: [bar('11:00', 100, 100.2, 99.9, 100), bar('11:29', 100, 100.2, 99.9, 99.9), bar('11:30', 100, 110, 90, 100)]
  })
  assert.equal(r.outcome, 'no_result')
  assert.equal(r.noResultReason, 'window_end')
  assert.equal(r.barsInWindow, 2) // 11:30 is outside the window
})

test('bearish alert: levels flip below/above entry, scaled thirds with breakeven stop', () => {
  const r = scoreAlert({
    direction: 'bearish', entry: 100, atr: 2, alertMs: et('10:00'), sessionCloseMs: CLOSE,
    bars: [
      bar('10:00', 100, 100.5, 98.9, 99.2), // TP1 99 touched, stop 102 not
      bar('10:01', 99.2, 99.5, 97.9, 98.2), // TP2 98 touched, never back to entry
      bar('10:02', 98.2, 100.2, 98, 100.1), // back above entry: breakeven stop
      bar('10:03', 100.1, 100.2, 96.5, 97) // TP3 after breakeven: doesn't count for scaled
    ]
  })
  near(r.tp1, 99)
  near(r.tp2, 98)
  near(r.tp3, 97)
  near(r.stop, 102)
  assert.equal(r.outcome, 'win')
  assert.equal(r.maxTpReached, 3) // original stop (102) never touched in the window
  near(r.rFlat, 0.5)
  near(r.rScaled, (0.5 + 1.0) / 3)
  near(r.mfeAtr!, 1.75) // 100 - 96.5 = 3.5 = 1.75 ATR
  near(r.maeAtr!, 0.25) // worst high 100.5 (first bar) = 0.5 = 0.25 ATR
})

test('alert at 3:45 PM: window cut at 4:00, a hit before the close still counts', () => {
  const bars = [
    bar('15:46', 100, 100.2, 99.9, 100),
    bar('15:58', 100, 100.6, 99.95, 100.5), // TP1 100.5 touched
    bar('16:00', 100.5, 100.5, 95, 95) // after the close: ignored
  ]
  const r = scoreAlert({ direction: 'bullish', entry: 100, atr: 1, alertMs: et('15:45'), sessionCloseMs: CLOSE, bars })
  assert.equal(r.outcome, 'win')
  assert.equal(r.timeToOutcomeSec, 14 * 60)
  assert.equal(r.barsInWindow, 2)
  near(r.rScaled, 0.5 / 3 + (2 / 3) * 0.5) // TP1 third + two thirds marked at 100.5

  const miss = scoreAlert({ direction: 'bullish', entry: 100, atr: 1, alertMs: et('15:45'), sessionCloseMs: CLOSE, bars: bars.slice(0, 1) })
  assert.equal(miss.outcome, 'no_result')
  assert.equal(miss.noResultReason, 'session_close')
})

test('scaled: all three TPs = +1.0R; a later bar touching a TP and breakeven counts as breakeven', () => {
  const all = scoreAlert({
    direction: 'bullish', entry: 100, atr: 1, alertMs: et('10:00'), sessionCloseMs: CLOSE,
    bars: [bar('10:00', 100, 101.6, 99.5, 101.5)]
  })
  assert.equal(all.maxTpReached, 3)
  near(all.rScaled, 1.0)

  const tieAfter = scoreAlert({
    direction: 'bullish', entry: 100, atr: 1, alertMs: et('10:00'), sessionCloseMs: CLOSE,
    bars: [bar('10:00', 100, 100.6, 99.8, 100.5), bar('10:01', 100.5, 101.6, 99.9, 101)]
  })
  near(tieAfter.rScaled, 0.5 / 3)
})

test('ATR uses only 5m bars closed before the alert (regular candles)', () => {
  const bars: Bar1m[] = []
  for (let i = 0; i < 120; i++) {
    const t = et('09:30') + i * 60_000
    bars.push({ t, o: 100, h: 100.5, l: 99.5, c: 100 })
  }
  const alertMs = et('11:31', 10) // the 11:30 5m bar is still forming
  const base = atrAtAlert(bars, alertMs)
  assert.ok(base !== null)
  near(base!, 1)
  const withSpike = bars.map(b => (b.t === et('11:30') ? { ...b, h: 150, l: 50 } : b))
  near(atrAtAlert(withSpike, alertMs)!, 1) // forming bar ignored
  assert.equal(wilderAtr([{ h: 1, l: 0, c: 0.5 }], 14), null)
})

test('setup chains: repeats within the gap belong to one setup', () => {
  const m = 60_000
  const rows = [
    { key: 'DIV|SPY|bullish', t: 0 },
    { key: 'DIV|SPY|bullish', t: 3 * m },
    { key: 'DIV|SPY|bullish', t: 17 * m }, // 14 min after the previous row: same setup
    { key: 'DIV|SPY|bullish', t: 40 * m }, // new setup
    { key: 'DIV|QQQ|bullish', t: 3 * m } // different key
  ]
  const s = markSetupStarts(rows)
  assert.deepEqual(rows.map(r => s.get(r)), [true, false, false, true, true])
})
