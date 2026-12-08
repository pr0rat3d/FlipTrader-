// Run: npx tsx --test server/recap/*.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderRecap, alertsCsv, renderLevelsEmail } from './html.js'
import { checkCounts, RecapData, AlertLine, signalLabel } from './model.js'

const line = (i: number, over: Partial<AlertLine> = {}): AlertLine => ({
  group: 'day_trade', signal: 'DIV', id: `leg-${i}`, alertId: `a-${i}`, timeMs: Date.parse('2026-12-04T15:00:00Z') + i * 60_000, symbol: 'SPY',
  direction: 'bullish', entry: 700 + i, detail: 'note, with "quotes"', outcome: 'win', scoringStatus: 'scored', maxTp: 2, rFlat: 0.5, rScaled: 0.5, tp1: 700.5 + i, stop: 699 + i, ...over
})

const data = (alerts: AlertLine[], counts?: RecapData['counts']): RecapData => ({
  date: '2026-12-04', nextSession: '2026-12-07', generatedAt: '2026-12-05T02:00:00Z',
  indices: [{ symbol: 'SPY', o: 700, h: 705, l: 698, c: 703, prevClose: 701, changePct: 0.285, closes: [700, 702, 701, 703], king: { strike: 702, netGex: -1e9, sign: -1 }, kingTouched: true, kingTouches: 2 }],
  alerts, today: [], allTime: [], rings: [{ label: 'DIV (live)', today: null, allTime: null }],
  tomorrow: [{ symbol: 'SPY', close: 703, above: [], below: [], gex: null }],
  counts: counts ?? { divAlerts: { table: alerts.length, db: alerts.length }, divLegs: { table: alerts.length, db: alerts.length }, haRsi: { table: 0, db: 0 }, kingTouches: { table: 0, db: 0 } },
  scoring: {}
})

test('every gathered alert is rendered as a row, in both outputs', () => {
  const d = data([line(1), line(2, { outcome: null, scoringStatus: null }), line(3, { group: 'ha_rsi', signal: 'HA-RSI TTF', direction: 'bearish' })])
  for (const mode of ['email', 'app'] as const) {
    const r = renderRecap(d, mode)
    assert.equal(r.alertRows, 3)
    assert.deepEqual(checkCounts(d, r.alertRows), [])
  }
})

test('a database count that differs from the table fails the check', () => {
  const d = data([line(1)], { divAlerts: { table: 1, db: 2 }, divLegs: { table: 1, db: 1 }, haRsi: { table: 0, db: 0 }, kingTouches: { table: 0, db: 0 } })
  const bad = checkCounts(d, renderRecap(d, 'email').alertRows)
  assert.equal(bad.length, 1)
  assert.match(bad[0], /divAlerts: recap 1, database 2/)
  assert.equal(checkCounts(data([line(1)]), 0).length, 1) // a dropped rendered row is caught too
})

test('email uses cid: images, the app embeds them; images are PNGs with no SVG', () => {
  const d = data([])
  const e = renderRecap(d, 'email'), a = renderRecap(d, 'app')
  assert.ok(e.images.length >= 2)
  for (const i of e.images) assert.equal(i.png.subarray(1, 4).toString(), 'PNG')
  assert.match(e.html, /src="cid:spark-spy"/)
  assert.ok(!/<svg/i.test(e.html) && !/<svg/i.test(a.html))
  assert.match(a.html, /src="data:image\/png;base64,/)
  assert.match(e.html, /No alerts fired today/)
})

test('times are Central and the CSV quotes and rounds', () => {
  const d = data([line(0)])
  assert.match(renderRecap(d, 'app').html, />9:00 AM</) // 15:00Z = 9:00 AM CST
  const csv = alertsCsv(d).trim().split('\n')
  assert.equal(csv.length, 2)
  assert.match(csv[1], /^9:00 AM,DIV,SPY,long,700,700\.50,699\.00,win,2,0\.5,0\.5,"note, with ""quotes""",leg-0$/)
})

test('signal labels', () => {
  assert.equal(signalLabel('day_trade_leg', 'DIV'), 'DIV (live)')
  assert.equal(signalLabel('day_trade_leg', 'IV'), 'IV (retired)')
  assert.equal(signalLabel('ha_rsi:sip:closed:ha', 'HARSI'), 'HA-RSI TTF (official, SIP)')
  assert.equal(signalLabel('ha_rsi:iex:closed:ha', 'HARSI_UP'), 'HA-RSI TTF upgrade (live, IEX)')
  assert.equal(signalLabel('gex_king:iex:fade', 'GEXK'), 'King node touch, fade (live, IEX)')
})

test('early (day) recap says levels come later; the evening email carries only the levels', () => {
  const full = data([line(1)])
  full.tomorrow = [{ symbol: 'SPY', close: 703, above: [{ price: 705.5, holds: 4, tests: 5, breaks: 1, fakeouts: 0, strength: 0.7, lastTest: null, flipped: null }], below: [], gex: null }]
  const day = { ...full, part: 'day' as const, tomorrow: [] }
  const e = renderRecap(day, 'email')
  assert.match(e.html, /come in the evening email/)
  assert.equal(e.alertRows, 1)
  const lv = renderLevelsEmail(full)
  assert.match(lv, /705\.50 · held 4 of 5/)
  assert.ok(!/data-alert-row/.test(lv))
})
