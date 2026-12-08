// Run: npx tsx --test server/haRsi/*.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { replayDay, DayInput } from './detector.js'
import { pineRsi, pineRsiState, rsiWithNext } from '../../shared/indicators/pineRsi.js'
import { RSI } from 'technicalindicators'

const MIN = 60_000
const mulberry32 = (a: number) => () => {
  a |= 0; a = (a + 0x6d2b79f5) | 0
  let t = Math.imul(a ^ (a >>> 15), 1 | a)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

// 3 warm-up sessions + 1 day of 1m bars (390/session), with trend episodes
// strong enough to push 1m/3m/5m RSI past 30/70 together.
const synth = (seed = 11): DayInput => {
  const rnd = mulberry32(seed)
  const bars = []
  let p = 600
  const day0 = Date.parse('2026-03-02T14:30:00Z')
  for (let d = 0; d < 4; d++) {
    for (let m = 0; m < 390; m++) {
      const drift = d === 3 ? (m > 40 && m < 95 ? -0.09 : m > 150 && m < 200 ? 0.1 : m > 260 && m < 300 ? -0.1 : 0) : 0
      const o = p
      p += drift + (rnd() - 0.5) * 0.12
      bars.push({ t: day0 + d * 86_400_000 + m * MIN, o, h: Math.max(o, p) + rnd() * 0.04, l: Math.min(o, p) - rnd() * 0.04, c: p })
    }
  }
  const openMs = day0 + 3 * 86_400_000
  return { symbol: 'TEST', feed: 'sip', date: '2026-03-05', openMs, closeMs: openMs + 390 * MIN, bars1m: bars, pmHigh: null, pmLow: null, srState: null }
}

test('pineRsi matches the technicalindicators RSI (Wilder) once warmed up', () => {
  const rnd = mulberry32(3)
  const src: number[] = []
  let p = 100
  for (let i = 0; i < 400; i++) { p += rnd() - 0.5; src.push(p) }
  const ours = pineRsi(src, 14)
  const lib = RSI.calculate({ values: src, period: 14 })
  // lib output starts at index 14; it rounds to 2 decimals.
  for (let i = 100; i < src.length; i++) assert.ok(Math.abs(ours[i] - lib[i - 14]) < 0.006, `i=${i} ${ours[i]} vs ${lib[i - 14]}`)
})

test('rsiWithNext(i, src[i+1]) == rsi[i+1]', () => {
  const rnd = mulberry32(5)
  const src: number[] = []
  let p = 50
  for (let i = 0; i < 200; i++) { p += rnd() - 0.5; src.push(p) }
  const s = pineRsiState(src, 14)
  for (let i = 20; i < 199; i++) assert.ok(Math.abs(rsiWithNext(s, src, i, src[i + 1]) - s.rsi[i + 1]) < 1e-9)
})

test('entries need all three timeframes past the threshold; debounce holds', () => {
  const inp = synth()
  const { events, states } = replayDay(inp)
  const entries = events.filter(e => e.kind === 'entry')
  assert.ok(entries.length >= 2, `expected episodes, got ${entries.length}`)
  for (const e of entries) {
    const r = e.candles === 'ha' ? e.rsi.ha : e.rsi.regular
    const ok = e.direction === 'bullish' ? [r.m1, r.m3, r.m5].every(x => x < 30) : [r.m1, r.m3, r.m5].every(x => x > 70)
    assert.ok(ok, `${e.key} rsi ${JSON.stringify(r)}`)
    assert.ok(e.alertMs > inp.openMs && e.alertMs < inp.closeMs)
  }
  // Per variant, entries and state changes alternate: enter -> clear -> enter.
  for (const v of ['closed:ha', 'closed5:ha', 'repaint:ha', 'closed:regular', 'repaint:regular']) {
    const seq = states.filter(s => `${s.mode}:${s.candles}` === v)
    for (let i = 1; i < seq.length; i++) assert.equal(seq[i].from, seq[i - 1].to, `${v} state chain broken at ${i}`)
    const vEntries = entries.filter(e => `${e.mode}:${e.candles}` === v)
    assert.equal(vEntries.length, seq.filter(s => s.to !== null).length, `${v}: one entry per entered state`)
  }
})

test('2 of 3 timeframes never fires', () => {
  const inp = synth()
  const { events } = replayDay(inp)
  const keys = new Set(events.map(e => e.alertMs))
  // Find minutes where closed-HA 1m RSI < 30 but not all three: none may carry an entry at that minute for closed:ha.
  for (const e of events.filter(x => x.mode === 'closed' && x.candles === 'ha')) {
    const r = e.rsi.ha
    assert.ok(e.direction === 'bullish' ? Math.max(r.m1, r.m3, r.m5) < 30 : Math.min(r.m1, r.m3, r.m5) > 70)
  }
  assert.ok(keys.size > 0)
})

test('a live replay cut at any minute = the prefix of the full-day replay', () => {
  const inp = synth()
  const full = replayDay(inp)
  for (const cut of [60, 97, 155, 203, 299]) {
    const until = inp.openMs + cut * MIN
    const part = replayDay({ ...inp, untilMs: until })
    assert.deepEqual(part.events.map(e => e.key), full.events.filter(e => e.alertMs <= until).map(e => e.key))
    assert.deepEqual(part.states.map(s => s.key), full.states.filter(s => s.t <= until).map(s => s.key))
  }
})

test('closed mode only uses closed bars: future 1m bars never change past events', () => {
  const inp = synth()
  const full = replayDay(inp)
  const cutIdx = inp.bars1m.findIndex(b => b.t >= inp.openMs + 120 * MIN)
  const truncated = replayDay({ ...inp, bars1m: inp.bars1m.slice(0, cutIdx) })
  const until = inp.bars1m[cutIdx - 1].t + MIN
  assert.deepEqual(truncated.events.map(e => [e.key, e.rsi, e.factors]), full.events.filter(e => e.alertMs <= until).map(e => [e.key, e.rsi, e.factors]))
})

test('GEX factor: entry within $1 of a top-5 node scores it, and the king lands in the context', () => {
  const inp = synth()
  const base = replayDay(inp).events.find(e => e.kind === 'entry')!
  assert.equal(base.factors.gex, false)
  assert.equal((base.context as any).kingNode, null)
  const near = Math.round(base.entry) + 0.5 // within $1
  const withGex = replayDay({ ...inp, gexTop: [{ rank: 1, strike: base.entry + 50, netGex: 9e8, sign: 1 }, { rank: 2, strike: near, netGex: -3e8, sign: -1 }] })
  const e = withGex.events.find(x => x.key === base.key)!
  assert.equal(e.factors.gex, Math.abs(near - base.entry) <= 1)
  assert.equal(e.factors.gex, true)
  assert.equal(e.koalaScore, base.koalaScore + 1)
  assert.equal((e.details as any).gex.strike, near)
  assert.equal((e.context as any).kingNode.strike, base.entry + 50)
})

test('push filter: only upgrades and high-confluence entries', async () => {
  const { pushEligible } = await import('./pushPolicy.js')
  assert.equal(pushEligible({ kind: 'entry', highConfluence: false }, true), false)
  assert.equal(pushEligible({ kind: 'entry', highConfluence: true }, true), true)
  assert.equal(pushEligible({ kind: 'upgrade', highConfluence: true }, true), true)
  assert.equal(pushEligible({ kind: 'entry', highConfluence: false }, false), true)
})

test('closed5 only fires on the 5-minute grid, and every closed5 entry happens while closed is in the same condition', () => {
  const inp = synth()
  const { events, states } = replayDay(inp)
  const c5 = events.filter(e => e.mode === 'closed5' && e.candles === 'ha')
  assert.ok(c5.length >= 1, 'expected closed5 events')
  for (const e of c5) assert.equal((e.alertMs - inp.openMs) % (5 * MIN), 0, `${e.key} off the 5m grid`)
  for (const s of states.filter(x => x.mode === 'closed5')) assert.equal((s.t - inp.openMs) % (5 * MIN), 0)
  // Same RSI as closed: at a closed5 entry minute, closed:ha is in the same condition.
  const closedStates = states.filter(s => s.mode === 'closed' && s.candles === 'ha').sort((a, b) => a.t - b.t)
  for (const e of c5.filter(x => x.kind === 'entry')) {
    const last = closedStates.filter(s => s.t <= e.alertMs).pop()
    assert.equal(last?.to, e.direction, `${e.key}: closed variant not in ${e.direction}`)
  }
})

test('high confluence follows HA_RSI.highConfluenceScore', async () => {
  const { HA_RSI } = await import('../config.js')
  const { events } = replayDay(synth())
  for (const e of events) assert.equal(e.highConfluence, e.koalaScore >= HA_RSI.highConfluenceScore, e.key)
})
