// Run: npx tsx --test server/gex/*.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildProfile, expiryMs, nodeNear, OiRow } from './profile.js'
import { replayKingTouches } from './kingTouch.js'
import { bsGamma, greeksAt, RISK_FREE_RATE } from '../optionsGreeks.js'
import { GEX } from '../config.js'

const MIN = 60_000
const row = (strike: number, type: 'call' | 'put', oi: number | null, exp = '2026-12-18', iv: number | null = 0.2): OiRow => ({
  option_symbol: `SPY${exp}${type[0]}${strike}`, expiration_date: exp, strike, contract_type: type, open_interest: oi,
  open_interest_date: '2026-12-03', close_price: null, implied_volatility: iv, gamma: null, bid: null, ask: null
})
const REF = Date.parse('2026-12-07T14:30:00Z') // Mon 09:30 ET

test('bsGamma equals greeksAt gamma when T is over the one-day floor', () => {
  const T = 10 / 365
  assert.ok(Math.abs(bsGamma(700, 705, T, RISK_FREE_RATE, 0.18) - greeksAt(700, 705, T, RISK_FREE_RATE, 0.18, 'call').gamma) < 1e-12)
})

test('expiry is 16:00 New York in both EST and EDT', () => {
  assert.equal(new Date(expiryMs('2026-12-18')).toISOString(), '2026-12-18T21:00:00.000Z')
  assert.equal(new Date(expiryMs('2026-07-17')).toISOString(), '2026-07-17T20:00:00.000Z')
})

test('net GEX = call - put, king = largest |net| near spot, expired and no-OI skipped', () => {
  const rows = [
    row(700, 'call', 1000), row(700, 'put', 100), // call heavy -> positive
    row(705, 'put', 5000), // put heavy -> negative, the biggest
    row(710, 'call', 10),
    row(800, 'call', 1e6), // far from spot: excluded from king/top (3% band)
    row(700, 'call', 1e6, '2026-12-04'), // expired before the session
    row(705, 'call', null) // no OI
  ]
  const p = buildProfile(rows, 702, REF)
  assert.equal(p.stats.expired, 1)
  assert.equal(p.stats.noOi, 1)
  const s700 = p.strikes.find(s => s.strike === 700)!
  assert.ok(s700.netGex > 0 && Math.abs(s700.netGex - (s700.callGex - s700.putGex)) < 1e-6)
  assert.equal(p.king?.strike, 705)
  assert.equal(p.king?.sign, -1)
  assert.deepEqual(p.top.map(t => t.strike), [705, 700, 710])
  // The other convention flips every sign, same king.
  const q = buildProfile(rows, 702, REF, { ...GEX, convention: 'dealer_short_calls_long_puts' })
  assert.equal(q.king?.strike, 705)
  assert.equal(q.king?.sign, 1)
})

test('missing IV is solved from the bid/ask mid; no price at all is skipped', () => {
  const r1 = { ...row(700, 'call', 100, '2026-12-18', null), bid: 9, ask: 10 }
  const r2 = row(701, 'call', 100, '2026-12-18', null)
  const p = buildProfile([r1, r2], 702, REF)
  assert.equal(p.stats.ivSolved, 1)
  assert.equal(p.stats.noIv, 1)
})

test('nodeNear picks the closest top node within the distance', () => {
  const top = [{ rank: 1, strike: 700, netGex: -5, sign: -1 as const }, { rank: 2, strike: 702, netGex: 3, sign: 1 as const }]
  assert.equal(nodeNear(top, 701.8, 1)?.strike, 702)
  assert.equal(nodeNear(top, 704, 1), null)
})

// 1m bars: 3 warm-up sessions flat-ish, then a day that walks up through K,
// leaves, and comes back down onto K.
const mkBars = (path: number[], openMs: number) => path.map((c, i) => ({ t: openMs + i * MIN, o: i ? path[i - 1] : c, h: Math.max(c, i ? path[i - 1] : c) + 0.02, l: Math.min(c, i ? path[i - 1] : c) - 0.02, c }))

test('king touches: approach side, fade/break by sign, re-arm only after moving away', () => {
  const warmOpen = Date.parse('2026-12-04T14:30:00Z')
  const warm = mkBars(Array.from({ length: 390 }, (_, i) => 698 + Math.sin(i / 7)), warmOpen)
  const open = REF
  const day = [699, 699.4, 699.8, 700.1, 700.2, 700.1, 700.05, 700.3, 701, 701.5, 702, 701.6, 701, 700.4, 700.0, 699.6]
  const bars = [...warm, ...mkBars(day, open)]
  const king = { rank: 1, strike: 700, netGex: 5e8, sign: 1 as const }
  const t = replayKingTouches({ symbol: 'SPY', feed: 'sip', date: '2026-12-07', openMs: open, closeMs: open + 390 * MIN, bars1m: bars, king })
  assert.equal(t.length, 2)
  assert.equal(t[0].approach, 'from_below')
  assert.equal(t[0].expected, 'fade')
  assert.equal(t[0].expectedDir, 'bearish')
  assert.equal(t[0].alertMs, open + 4 * MIN) // bar 3 (699.8 -> 700.1) closes at +4m
  assert.equal(t[1].approach, 'from_above')
  assert.equal(t[1].expectedDir, 'bullish')
  // Negative GEX: same touches, play the break.
  const n = replayKingTouches({ symbol: 'SPY', feed: 'sip', date: '2026-12-07', openMs: open, closeMs: open + 390 * MIN, bars1m: bars, king: { ...king, sign: -1, netGex: -5e8 } })
  assert.equal(n[0].expectedDir, 'bullish')
  // untilMs: nothing after it.
  const u = replayKingTouches({ symbol: 'SPY', feed: 'sip', date: '2026-12-07', openMs: open, closeMs: open + 390 * MIN, bars1m: bars, king, untilMs: open + 4 * MIN })
  assert.equal(u.length, 1)
})

test('king touches: a gap across K counts, approach from the previous close', () => {
  const open = REF
  const bars = [{ t: open - 2 * MIN, o: 699, h: 699.1, l: 698.9, c: 699 }, { t: open - MIN, o: 699, h: 699.1, l: 698.9, c: 699 },
    { t: open, o: 701, h: 701.2, l: 700.8, c: 701 }]
  const t = replayKingTouches({ symbol: 'SPY', feed: 'sip', date: '2026-12-07', openMs: open, closeMs: open + 390 * MIN, bars1m: bars, king: { rank: 1, strike: 700, netGex: 1, sign: 1 } })
  assert.equal(t.length, 1)
  assert.equal(t[0].approach, 'from_below')
})
