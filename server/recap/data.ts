// Everything the nightly recap shows, for one session (Phase 6). Read-only
// except that it first scores the day's alerts (the Phase 1 scorer only runs
// during the session otherwise, and the official replays land at night).
import { supabase } from '../supabaseAdmin.js'
import { RECAP, SR, HA_RSI } from '../config.js'
import { getSession, getSessions, getSessionBars, nyToMs } from '../scoring/marketData.js'
import { scoreDayTradeLegs, scoreShadowAlerts, scoreHaRsiAlerts, scoreKingTouches } from '../scoring/scoreRunner.js'
import { resampleBars } from '../../shared/indicators/atrTradingView.js'
import { loadDailyBars, shiftDate } from '../srEngine/data.js'

const CHUNK = 150
const PAGE = 1000
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v))

const inChunks = async <T>(ids: string[], q: (chunk: string[]) => PromiseLike<{ data: T[] | null; error: any }>): Promise<T[]> => {
  const out: T[] = []
  for (let i = 0; i < ids.length; i += CHUNK) {
    const { data, error } = await q(ids.slice(i, i + CHUNK))
    if (error) throw new Error(error.message)
    out.push(...(data ?? []))
  }
  return out
}

const pageAll = async (build: () => any): Promise<any[]> => {
  const out: any[] = []
  for (let off = 0; ; off += PAGE) {
    const { data, error } = await build().range(off, off + PAGE - 1)
    if (error) throw new Error(error.message)
    out.push(...(data ?? []))
    if (!data || data.length < PAGE) break
  }
  return out
}

export type { AlertLine, StatRow, IndexCard, LevelLine, Tomorrow, RecapData } from './model.js'
export { signalLabel } from './model.js'
import { AlertLine, StatRow, IndexCard, RecapData, Tomorrow, LevelLine, signalLabel } from './model.js'

// The three signals that get hit-rate rings.
const RING_SIGNALS = [
  { label: 'DIV (live)', source: 'day_trade_leg', alertType: 'DIV' },
  { label: 'HA-RSI TTF (live, IEX)', source: `ha_rsi:iex:${HA_RSI.alertVariant.mode}:${HA_RSI.alertVariant.candles}`, alertType: 'HARSI' },
  { label: 'HA-RSI TTF (official, SIP)', source: `ha_rsi:sip:${HA_RSI.alertVariant.mode}:${HA_RSI.alertVariant.candles}`, alertType: 'HARSI' }
]

const scoreboard = async (fromMs: number, toMs: number): Promise<StatRow[]> => {
  const { data, error } = await supabase.rpc('atr_scoreboard_range', { p_from: new Date(fromMs).toISOString(), p_to: new Date(toMs).toISOString(), p_setups_only: false })
  if (error) throw new Error(`atr_scoreboard_range: ${error.message}`)
  return ((data ?? []) as any[]).map(r => ({
    label: signalLabel(r.source, r.alert_type), source: r.source, alertType: r.alert_type,
    n: Number(r.n), wins: Number(r.wins), losses: Number(r.losses), noResult: Number(r.no_result),
    tp1: Number(r.tp1), tp2: Number(r.tp2), tp3: Number(r.tp3), ties: Number(r.ties), sumFlat: Number(r.sum_r_flat), sumScaled: Number(r.sum_r_scaled)
  })).sort((a, b) => a.label.localeCompare(b.label))
}

const outcomesFor = async (ids: string[]) =>
  inChunks<any>(ids, c => supabase.from('atr_outcomes').select('source, source_id, scoring_status, outcome, max_tp_reached, r_multiple_flat, r_multiple_scaled, tp1_price, stop_price').in('source_id', c))

const countOf = async (table: string, filter: (q: any) => any): Promise<number> => {
  const { count, error } = await filter(supabase.from(table).select('id', { count: 'exact', head: true }))
  if (error) throw new Error(`${table} count: ${error.message}`)
  return count ?? 0
}

export const gatherRecap = async (date: string, opts: { score?: boolean; part?: 'day' | 'full' } = {}): Promise<RecapData> => {
  const part = opts.part ?? 'full'
  const session = await getSession(date)
  if (!session) throw new Error(`${date} is not a trading day`)
  const dayFrom = nyToMs(date, '00:00')
  const dayTo = nyToMs(shiftDate(date, 1), '00:00')
  const fromIso = new Date(dayFrom).toISOString(), toIso = new Date(dayTo).toISOString()

  // 1. Score everything from the day that is not scored yet.
  const scoring: Record<string, unknown> = {}
  if (opts.score !== false) {
    const runs: Array<[string, (f: Date, t: Date) => Promise<any>]> = [['div', scoreDayTradeLegs], ['shadow', scoreShadowAlerts], ['haRsi', scoreHaRsiAlerts], ['gexKing', scoreKingTouches]]
    for (const [k, fn] of runs) {
      try { const s = await fn(new Date(dayFrom), new Date(dayTo)); scoring[k] = { written: s.written, notReady: s.notReady } } catch (e) { scoring[k] = { error: e instanceof Error ? e.message : String(e) } }
    }
  }

  // 2. Every alert fired that day: DIV (each leg under its alert), HA-RSI live
  //    alert variant, live king node touches.
  const alerts: AlertLine[] = []
  const divAlerts = await pageAll(() => supabase.from('day_trade_alerts').select('id, symbol, ttf_status, confluence_type, rsi_divergence, macd_curl, entry_price, created_at')
    .gte('created_at', fromIso).lt('created_at', toIso).order('created_at').order('id'))
  const legs = await inChunks<any>(divAlerts.map(a => a.id), c => supabase.from('profit_targets').select('id, day_trade_alert_id, symbol, entry_price, entry_time').in('day_trade_alert_id', c))
  const legOut = new Map((await outcomesFor(legs.map(l => l.id))).filter(o => o.source === 'day_trade_leg').map(o => [o.source_id, o]))
  for (const a of divAlerts) {
    const dir = (a.macd_curl ?? a.rsi_divergence ?? null) as AlertLine['direction']
    const mine = legs.filter(l => l.day_trade_alert_id === a.id)
    const base = { group: 'day_trade' as const, signal: a.ttf_status ?? 'day trade', alertId: a.id, timeMs: Date.parse(a.created_at), direction: dir, detail: a.confluence_type ?? '' }
    if (!mine.length) alerts.push({ ...base, id: a.id, symbol: a.symbol, entry: Number(a.entry_price), detail: `${base.detail} · no tracked leg`, outcome: null, scoringStatus: 'no leg', maxTp: null, rFlat: null, rScaled: null, tp1: null, stop: null })
    for (const l of mine) {
      const o = legOut.get(l.id)
      alerts.push({ ...base, id: l.id, symbol: l.symbol, entry: Number(l.entry_price), outcome: o?.outcome ?? null, scoringStatus: o?.scoring_status ?? null,
        maxTp: num(o?.max_tp_reached), rFlat: num(o?.r_multiple_flat), rScaled: num(o?.r_multiple_scaled), tp1: num(o?.tp1_price), stop: num(o?.stop_price) })
    }
  }
  const haFilter = (q: any) => q.eq('source', 'live').eq('is_alert_variant', true).gte('alert_time', fromIso).lt('alert_time', toIso)
  const ha = await pageAll(() => haFilter(supabase.from('ha_rsi_alerts').select('id, kind, symbol, direction, entry_price, alert_time, koala_score, high_confluence, tp1, stop')).order('alert_time').order('id'))
  const haOut = new Map((await outcomesFor(ha.map(a => a.id))).map(o => [o.source_id, o]))
  for (const a of ha) {
    const o = haOut.get(a.id)
    alerts.push({ group: 'ha_rsi', signal: 'HA-RSI TTF', id: a.id, alertId: a.id, timeMs: Date.parse(a.alert_time), symbol: a.symbol, direction: a.direction, entry: Number(a.entry_price),
      detail: `${a.kind === 'upgrade' ? 'upgrade · ' : ''}confluence ${a.koala_score}/5${a.high_confluence ? ' HIGH' : ''}`,
      outcome: o?.outcome ?? null, scoringStatus: o?.scoring_status ?? null, maxTp: num(o?.max_tp_reached), rFlat: num(o?.r_multiple_flat), rScaled: num(o?.r_multiple_scaled), tp1: num(a.tp1), stop: num(a.stop) })
  }
  const kFilter = (q: any) => q.eq('source', 'live').gte('touch_time', fromIso).lt('touch_time', toIso)
  const kt = await pageAll(() => kFilter(supabase.from('gex_king_touches').select('id, underlying, feed, touch_time, king_strike, king_sign, approach, expected, expected_direction, entry_price, tp1, stop')).order('touch_time').order('id'))
  const kOut = await outcomesFor(kt.map(t => t.id))
  for (const t of kt) {
    const o = kOut.find(x => x.source_id === t.id && x.source === `gex_king:${t.feed}:${t.expected}`)
    alerts.push({ group: 'king', signal: 'King node touch', id: t.id, alertId: t.id, timeMs: Date.parse(t.touch_time), symbol: t.underlying, direction: t.expected_direction, entry: Number(t.entry_price),
      detail: `${Number(t.king_strike)} (est. ${t.king_sign > 0 ? '+' : '−'}GEX) from ${t.approach === 'from_below' ? 'below' : 'above'} · ${t.expected}`,
      outcome: o?.outcome ?? null, scoringStatus: o?.scoring_status ?? null, maxTp: num(o?.max_tp_reached), rFlat: num(o?.r_multiple_flat), rScaled: num(o?.r_multiple_scaled), tp1: num(t.tp1), stop: num(t.stop) })
  }
  alerts.sort((a, b) => a.timeMs - b.timeMs || a.group.localeCompare(b.group) || a.symbol.localeCompare(b.symbol))

  // Independent database counts for the "no alert left out" check.
  const counts: RecapData['counts'] = {
    divAlerts: { table: new Set(alerts.filter(a => a.group === 'day_trade').map(a => a.alertId)).size, db: await countOf('day_trade_alerts', q => q.gte('created_at', fromIso).lt('created_at', toIso)) },
    divLegs: { table: alerts.filter(a => a.group === 'day_trade' && a.scoringStatus !== 'no leg').length, db: divAlerts.length ? (await inChunks<any>(divAlerts.map(a => a.id), c => supabase.from('profit_targets').select('id').in('day_trade_alert_id', c))).length : 0 },
    haRsi: { table: alerts.filter(a => a.group === 'ha_rsi').length, db: await countOf('ha_rsi_alerts', haFilter) },
    kingTouches: { table: alerts.filter(a => a.group === 'king').length, db: await countOf('gex_king_touches', kFilter) }
  }

  // 3. Scoreboards: today and all time (up to the end of this day).
  const today = await scoreboard(dayFrom, dayTo)
  const allTime = await scoreboard(nyToMs(RECAP.allTimeFrom, '00:00'), dayTo)
  const pick = (rows: StatRow[], s: { source: string; alertType: string }) => rows.find(r => r.source === s.source && r.alertType === s.alertType) ?? null
  const rings = RING_SIGNALS.map(s => ({ label: s.label, today: pick(today, s), allTime: pick(allTime, s) }))

  // 4. Index cards.
  const next = (await getSessions(shiftDate(date, 1), shiftDate(date, 10)))[0] ?? null
  const indices: IndexCard[] = []
  const tomorrow: Tomorrow[] = []
  for (const symbol of RECAP.symbols) {
    const daily = await loadDailyBars(symbol, shiftDate(date, -10), date)
    const d = daily.find(x => x.date === date)
    const prev = daily.filter(x => x.date < date).pop() ?? null
    const bars = await getSessionBars(symbol, session)
    const closes = resampleBars(bars.filter(b => b.t >= session.openMs && b.t < session.closeMs), RECAP.sparklineMinutes).map(b => b.c)
    const { data: prof } = await supabase.from('gex_profiles').select('king_strike, king_net_gex').eq('underlying', symbol).eq('applies_to', date).maybeSingle()
    const king = prof?.king_strike != null ? { strike: Number(prof.king_strike), netGex: Number(prof.king_net_gex), sign: Number(prof.king_net_gex) > 0 ? 1 : -1 } : null
    const o = d?.o ?? bars[0]?.o ?? NaN, h = d?.h ?? Math.max(...bars.map(b => b.h)), l = d?.l ?? Math.min(...bars.map(b => b.l)), c = d?.c ?? bars[bars.length - 1]?.c ?? NaN
    indices.push({
      symbol, o, h, l, c, prevClose: prev?.c ?? null, changePct: prev ? (100 * (c - prev.c)) / prev.c : null, closes, king,
      kingTouched: king ? l <= king.strike && king.strike <= h : null,
      kingTouches: kt.filter(t => t.underlying === symbol).length
    })

    // 5. Key levels for the next session: nearest high-strength zones + GEX.
    // Not in the early recap: tonight's S/R update and OI snapshot haven't run.
    if (part === 'day') continue
    const lv = await pageAll(() => supabase.from('sr_levels').select('price, holds_5m, tests_5m, breaks_5m, fakeouts_5m, strength, last_test_at, flipped_at')
      .eq('symbol', symbol).eq('active', true).eq('kind', 'zone').gte('tests_5m', SR.highStrengthMinTests).gte('strength', SR.highStrength).order('price'))
    const toLine = (r: any): LevelLine => ({ price: Number(r.price), holds: r.holds_5m, tests: r.tests_5m, breaks: r.breaks_5m, fakeouts: r.fakeouts_5m, strength: num(r.strength), lastTest: r.last_test_at, flipped: r.flipped_at })
    const lines = lv.map(toLine)
    let gex: Tomorrow['gex'] = null
    if (next) {
      const { data: g } = await supabase.from('gex_profiles').select('applies_to, oi_date, top_nodes').eq('underlying', symbol).eq('applies_to', next.date).maybeSingle()
      if (g) gex = { appliesTo: g.applies_to, oiDate: g.oi_date, top: g.top_nodes ?? [] }
    }
    tomorrow.push({
      symbol, close: Number.isFinite(c) ? c : null,
      above: lines.filter(x => x.price > c).slice(0, RECAP.levelsPerSide),
      below: lines.filter(x => x.price <= c).slice(-RECAP.levelsPerSide).reverse(),
      gex
    })
  }

  return { date, part, nextSession: next?.date ?? null, generatedAt: new Date().toISOString(), indices, alerts, today, allTime, rings, tomorrow, counts, scoring }
}
