// Run: npx tsx --test server/srEngine/*.test.ts
// Guardrail for the nightly job: stopping after any session, saving the
// state as JSON and resuming must give exactly the same tests as one pass.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SrEngine, SessionData, DayBar } from './engine.js'

const mulberry32 = (a: number) => () => {
  a |= 0; a = (a + 0x6d2b79f5) | 0
  let t = Math.imul(a ^ (a >>> 15), 1 | a)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const synth = () => {
  const rnd = mulberry32(7)
  const day0 = Date.parse('2026-01-05T14:30:00Z')
  let p = 500
  const daily: DayBar[] = []
  const sessions: SessionData[] = []
  for (let d = 0; d < 120; d++) {
    const openMs = day0 + d * 86_400_000
    const date = new Date(openMs).toISOString().slice(0, 10)
    const bars = []
    for (let i = 0; i < 78; i++) {
      const o = p
      p += (rnd() - 0.5) * 1.2 + Math.sin((d * 78 + i) / 90) * 0.15
      bars.push({ t: openMs + i * 300_000, o, h: Math.max(o, p) + rnd() * 0.3, l: Math.min(o, p) - rnd() * 0.3, c: p })
    }
    const db: DayBar = { date, o: bars[0].o, h: Math.max(...bars.map(b => b.h)), l: Math.min(...bars.map(b => b.l)), c: p, closeMs: openMs + 390 * 60_000 }
    if (d < 40) daily.push(db)
    else sessions.push({ date, openMs, closeMs: db.closeMs, bars5m: bars, pmHigh: bars[0].o + 0.5, pmLow: bars[0].o - 0.5, daily: db })
  }
  return { daily, sessions }
}

const key = (t: any) => JSON.stringify([t.targetKey, t.timeframe, t.startT, t.outcome, t.resolvedT, t.reactionAtr, t.isFlipTest, t.testNumber, t.role])

test('JSON stop/resume after every session = one pass', () => {
  const { daily, sessions } = synth()
  const one = new SrEngine('TEST')
  one.seedDaily(daily)
  sessions.forEach((s, i) => one.processSession(s, { grade: i >= 10 }))
  const a = one.drainTests().map(key)

  let eng = new SrEngine('TEST')
  eng.seedDaily(daily)
  const b: string[] = []
  sessions.forEach((s, i) => {
    eng = new SrEngine('TEST', undefined, JSON.parse(JSON.stringify(eng.state)))
    eng.processSession(s, { grade: i >= 10 })
    b.push(...eng.drainTests().map(key))
  })
  assert.ok(a.length > 100, `expected a real number of tests, got ${a.length}`)
  assert.deepEqual(b, a)
})

test('levels never exist before their source was known', () => {
  const { daily, sessions } = synth()
  const e = new SrEngine('TEST')
  e.seedDaily(daily)
  sessions.forEach((s, i) => e.processSession(s, { grade: i >= 10 }))
  const created = new Map(e.state.levels.map(l => [l.key, l.createdAt]))
  for (const t of e.drainTests()) if (t.targetType === 'level') assert.ok(t.startT >= created.get(t.targetKey)!, t.targetKey)
  for (const ln of e.state.lines) assert.ok(ln.confirmedAt > ln.bT, ln.key)
})

test('processing the same session twice is refused', () => {
  const { daily, sessions } = synth()
  const e = new SrEngine('TEST')
  e.seedDaily(daily)
  e.processSession(sessions[0], { grade: true })
  assert.throws(() => e.processSession(sessions[0], { grade: true }))
})
