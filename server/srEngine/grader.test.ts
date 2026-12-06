// Run: npx tsx --test server/srEngine/*.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { gradeStep, endSeries, newGraderState, GradeBar, GradedTest } from './grader.js'

const P = { reversalAtr: 0.5, holdBars: 3, windowBars: 12 }
// Level 100, band 0.1, break 0.1, ATR 1.
const CTX = { level: 100, band: 0.1, brk: 0.1, atr: 1 }

const run = (ohlc: Array<[number, number, number, number]>, params = P) => {
  const s = newGraderState()
  const out: GradedTest[] = []
  ohlc.forEach(([o, h, l, c], i) => out.push(...gradeStep(s, { t: i, o, h, l, c, session: 0 } as GradeBar, CTX, params)))
  out.push(...endSeries(s, ohlc.length))
  return { out, s }
}

test('support held: touch then 0.5 ATR bounce off the extreme', () => {
  const { out } = run([
    [101, 101.2, 100.8, 101], // arms (close > band away)
    [101, 101, 100.05, 100.2], // test starts (prev close above -> support), extreme 100.05
    [100.2, 100.4, 100.1, 100.3], // high 100.4: 0.35 off extreme
    [100.3, 100.7, 100.3, 100.6] // high 100.7: 0.65 >= 0.5 -> held
  ])
  assert.equal(out.length, 1)
  assert.equal(out[0].role, 'support')
  assert.equal(out[0].outcome, 'held')
  assert.equal(out[0].resolvedT, 3)
  assert.ok(Math.abs(out[0].reactionAtr - 0.65) < 1e-9)
})

test('the extreme bar\'s own high never counts as the reversal', () => {
  const { out } = run([
    [101, 101, 100.8, 101],
    [100.5, 100.9, 99.95, 100.0] // low 99.95 and high 100.9 in one bar, close 100.0: not a reversal yet
  ])
  assert.equal(out[0].outcome, 'unresolved')
})

test('broke: break close then 2 more closes beyond', () => {
  const { out, s } = run([
    [101, 101, 100.8, 101],
    [100.9, 100.9, 99.7, 99.8], // close 99.8 < 100 - 0.1 -> break close
    [99.8, 99.95, 99.5, 99.6],
    [99.6, 99.9, 99.4, 99.5] // 3rd close beyond -> broke
  ])
  assert.equal(out[0].outcome, 'broke')
  assert.equal(out[0].resolvedT, 3)
  assert.ok(Math.abs(out[0].reactionAtr - 0.6) < 1e-9) // deepest 99.4
  assert.equal(s.lastBrokeRole, 'support')
})

test('fakeout: break close then reclaim within 3 bars', () => {
  const { out } = run([
    [101, 101, 100.8, 101],
    [100.9, 100.9, 99.7, 99.8],
    [99.8, 100.3, 99.75, 100.2] // closes back above 100
  ])
  assert.equal(out[0].outcome, 'fakeout')
})

test('flip: after a support break, the first retest from below is a resistance flip test', () => {
  const { out, s } = run([
    [101, 101, 100.8, 101],
    [100.9, 100.9, 99.7, 99.8],
    [99.8, 99.9, 99.5, 99.6],
    [99.6, 99.7, 99.4, 99.5], // broke
    [99.5, 99.6, 99.2, 99.3], // leaves band -> re-arms
    [99.3, 99.95, 99.3, 99.6], // retest from below (prev close 99.3 < 100) -> resistance
    [99.6, 99.6, 99.3, 99.4],
    [99.4, 99.4, 99.2, 99.3] // drops 0.75 off the 99.95 extreme -> held as resistance
  ])
  assert.equal(out.length, 2)
  assert.equal(out[1].role, 'resistance')
  assert.equal(out[1].isFlipTest, true)
  assert.equal(out[1].outcome, 'held')
  assert.equal(s.flippedAt, 5)
})

test('a new level starts disarmed: no test until price has left the band', () => {
  const { out } = run([
    [100, 100.05, 99.95, 100], // inside band, disarmed
    [100, 100.05, 99.95, 100.02]
  ])
  assert.equal(out.length, 0)
})

test('unresolved at window end; holdBars and reversal are parameters', () => {
  const flat: Array<[number, number, number, number]> = [[101, 101, 100.8, 101]]
  for (let i = 0; i < 12; i++) flat.push([100.05, 100.2, 100.0, 100.1])
  assert.equal(run(flat).out[0].outcome, 'unresolved')
  const bounce: Array<[number, number, number, number]> = [[101, 101, 100.8, 101], [101, 101, 100.05, 100.2], [100.2, 100.45, 100.2, 100.4]]
  assert.equal(run(bounce, { ...P, reversalAtr: 0.3 }).out[0].outcome, 'held')
  assert.equal(run(bounce, { ...P, reversalAtr: 0.5 }).out[0].outcome, 'unresolved')
})
