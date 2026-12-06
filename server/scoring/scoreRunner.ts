// Glue between the pure scorer and the data: resolves the session, loads SIP
// bars (plus warm-up sessions for ATR), freezes ATR at the alert and scores.
// Used by the live cron (scan-day-trades), scripts/atrRescore.ts,
// scripts/ttfHumanLogsAtr.ts and scripts/importExternalAlerts.ts.
import { supabase } from '../supabaseAdmin.js'
import { SCORING } from './config.js'
import { atrAtAlert, scoreAlert, markSetupStarts, Direction, ScoreResult } from './atrScorer.js'
import { getSession, priorSessions, getSessionBars, nyDate } from './marketData.js'

export type ScoringStatus = 'scored' | 'no_session' | 'outside_session' | 'no_atr' | 'no_bars' | 'not_ready'

export interface AlertToScore {
  symbol: string
  direction: Direction
  entry: number
  alertMs: number
}

export interface Evaluation {
  status: ScoringStatus
  atr: number | null
  sessionCloseMs: number | null
  result: ScoreResult | null
}

export const evaluateAlert = async (a: AlertToScore, nowMs = Date.now()): Promise<Evaluation> => {
  const session = await getSession(nyDate(a.alertMs))
  if (!session) return { status: 'no_session', atr: null, sessionCloseMs: null, result: null }
  if (a.alertMs < session.openMs || a.alertMs >= session.closeMs) return { status: 'outside_session', atr: null, sessionCloseMs: session.closeMs, result: null }

  const scoreableAfter = Math.min(a.alertMs + SCORING.windowMin * 60_000, session.closeMs) + SCORING.sipDelayMin * 60_000
  if (nowMs < scoreableAfter) return { status: 'not_ready', atr: null, sessionCloseMs: session.closeMs, result: null }

  const bars = await getSessionBars(a.symbol, session)
  if (bars.length === 0) return { status: 'no_bars', atr: null, sessionCloseMs: session.closeMs, result: null }

  const warm = await priorSessions(session.date, SCORING.atrWarmupSessions)
  const warmBars = (await Promise.all(warm.map(s => getSessionBars(a.symbol, s)))).flat()
  const atr = atrAtAlert([...warmBars, ...bars], a.alertMs)
  if (atr === null || !(atr > 0)) return { status: 'no_atr', atr: null, sessionCloseMs: session.closeMs, result: null }

  const result = scoreAlert({ direction: a.direction, entry: a.entry, alertMs: a.alertMs, atr, sessionCloseMs: session.closeMs, bars })
  return { status: 'scored', atr, sessionCloseMs: session.closeMs, result }
}

const r4 = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10_000) / 10_000)

export const outcomeRow = (
  base: { source: string; source_id: string; alert_id: string | null; alert_type: string; is_setup_start: boolean },
  a: AlertToScore,
  ev: Evaluation
) => {
  const r = ev.result
  return {
    ...base,
    symbol: a.symbol,
    direction: a.direction,
    alert_time: new Date(a.alertMs).toISOString(),
    entry_price: a.entry,
    scoring_status: ev.status,
    atr_at_alert: ev.atr === null ? null : Math.round(ev.atr * 1e6) / 1e6,
    atr_timeframe: ev.atr === null ? null : `${SCORING.atrTimeframeMin}m`,
    tp1_price: r4(r?.tp1),
    tp2_price: r4(r?.tp2),
    tp3_price: r4(r?.tp3),
    stop_price: r4(r?.stop),
    window_end: r ? new Date(r.windowEndMs).toISOString() : null,
    session_close: ev.sessionCloseMs ? new Date(ev.sessionCloseMs).toISOString() : null,
    outcome: r?.outcome ?? null,
    no_result_reason: r?.noResultReason ?? null,
    max_tp_reached: r?.maxTpReached ?? null,
    time_to_outcome_sec: r?.timeToOutcomeSec ?? null,
    mfe_atr: r4(r?.mfeAtr),
    mae_atr: r4(r?.maeAtr),
    r_multiple_scaled: r4(r?.rScaled),
    r_multiple_flat: r4(r?.rFlat),
    same_bar_tie: r?.sameBarTie ?? false,
    bars_in_window: r?.barsInWindow ?? null,
    scorer_version: SCORING.scorerVersion,
    scored_at: new Date().toISOString()
  }
}

interface LegRow {
  id: string
  symbol: string
  entry_price: number
  entry_time: string
  day_trade_alert_id: string
  day_trade_alerts: { ttf_status: string; macd_curl: Direction | null; rsi_divergence: Direction | null } | null
}

const PAGE = 1000

const loadLegs = async (fromIso: string, toIso: string): Promise<LegRow[]> => {
  const out: LegRow[] = []
  for (let off = 0; ; off += PAGE) {
    const { data, error } = await supabase
      .from('profit_targets')
      .select('id, symbol, entry_price, entry_time, day_trade_alert_id, day_trade_alerts(ttf_status, macd_curl, rsi_divergence)')
      .gte('entry_time', fromIso)
      .lt('entry_time', toIso)
      .order('entry_time', { ascending: true })
      .order('id', { ascending: true })
      .range(off, off + PAGE - 1)
    if (error) throw error
    out.push(...(data as unknown as LegRow[]))
    if (!data || data.length < PAGE) break
  }
  return out
}

const loadScoredIds = async (source: string, fromIso: string, toIso: string): Promise<Set<string>> => {
  const ids = new Set<string>()
  for (let off = 0; ; off += PAGE) {
    const { data, error } = await supabase
      .from('atr_outcomes')
      .select('source_id')
      .eq('source', source)
      .gte('alert_time', fromIso)
      .lt('alert_time', toIso)
      .order('source_id', { ascending: true })
      .range(off, off + PAGE - 1)
    if (error) throw error
    for (const r of data ?? []) ids.add(r.source_id)
    if (!data || data.length < PAGE) break
  }
  return ids
}

export interface ScoreLegsSummary {
  considered: number
  written: number
  notReady: number
  byStatus: Record<string, number>
}

interface Candidate {
  id: string
  alertId: string | null
  alertType: string
  symbol: string
  direction: Direction | null
  entry: number
  t: number
}

// Scores candidates in [from, to) that have no atr_outcomes row yet for
// `source` (or all of them with rescore). `all` must also include the rows
// from setupGapMin before `from`, so setup chains are judged correctly.
const scoreCandidates = async (source: string, all: Candidate[], from: Date, to: Date, opts: { rescore?: boolean; log?: (s: string) => void }): Promise<ScoreLegsSummary> => {
  const log = opts.log ?? (() => {})
  const keyed = all.map(c => ({ c, key: `${c.alertType}|${c.symbol}|${c.direction}`, t: c.t }))
  const starts = markSetupStarts(keyed)
  const done = opts.rescore ? new Set<string>() : await loadScoredIds(source, from.toISOString(), to.toISOString())
  const todo = keyed.filter(k => k.t >= from.getTime() && !done.has(k.c.id) && k.c.direction)

  const summary: ScoreLegsSummary = { considered: todo.length, written: 0, notReady: 0, byStatus: {} }
  let batch: ReturnType<typeof outcomeRow>[] = []
  const flush = async () => {
    if (!batch.length) return
    const { error } = await supabase.from('atr_outcomes').upsert(batch, { onConflict: 'source,source_id' })
    if (error) throw error
    summary.written += batch.length
    batch = []
  }

  for (let i = 0; i < todo.length; i++) {
    const k = todo[i]
    const a: AlertToScore = { symbol: k.c.symbol, direction: k.c.direction!, entry: k.c.entry, alertMs: k.t }
    const ev = await evaluateAlert(a)
    summary.byStatus[ev.status] = (summary.byStatus[ev.status] ?? 0) + 1
    if (ev.status === 'not_ready') { summary.notReady++; continue }
    batch.push(outcomeRow({ source, source_id: k.c.id, alert_id: k.c.alertId, alert_type: k.c.alertType, is_setup_start: starts.get(k) ?? true }, a, ev))
    if (batch.length >= 500) await flush()
    if ((i + 1) % 2000 === 0) log(`  scored ${i + 1}/${todo.length}`)
  }
  await flush()
  return summary
}

// Day-trade alert legs (profit_targets) -> source 'day_trade_leg'.
export const scoreDayTradeLegs = async (from: Date, to: Date, opts: { rescore?: boolean; log?: (s: string) => void } = {}): Promise<ScoreLegsSummary> => {
  const lookbackFrom = new Date(from.getTime() - SCORING.setupGapMin * 60_000)
  const legs = await loadLegs(lookbackFrom.toISOString(), to.toISOString())
  const all: Candidate[] = legs.filter(l => l.day_trade_alerts).map(l => ({
    id: l.id,
    alertId: l.day_trade_alert_id,
    alertType: l.day_trade_alerts!.ttf_status,
    symbol: l.symbol,
    direction: (l.day_trade_alerts!.macd_curl ?? l.day_trade_alerts!.rsi_divergence) as Direction | null,
    entry: Number(l.entry_price),
    t: Date.parse(l.entry_time)
  }))
  return scoreCandidates('day_trade_leg', all, from, to, opts)
}

// Shadow variants (shadow_alerts) -> source 'shadow:<variant>', alert type
// '<variant>'. Never alerted or traded; scored exactly like live legs.
export const scoreShadowAlerts = async (from: Date, to: Date, opts: { rescore?: boolean; log?: (s: string) => void } = {}): Promise<ScoreLegsSummary> => {
  const lookbackFrom = new Date(from.getTime() - SCORING.setupGapMin * 60_000)
  const rows: any[] = []
  for (let off = 0; ; off += PAGE) {
    const { data, error } = await supabase
      .from('shadow_alerts')
      .select('id, variant, symbol, direction, entry_price, alert_time')
      .gte('alert_time', lookbackFrom.toISOString())
      .lt('alert_time', to.toISOString())
      .order('alert_time', { ascending: true })
      .order('id', { ascending: true })
      .range(off, off + PAGE - 1)
    if (error) throw error
    rows.push(...(data ?? []))
    if (!data || data.length < PAGE) break
  }
  const total: ScoreLegsSummary = { considered: 0, written: 0, notReady: 0, byStatus: {} }
  for (const variant of new Set(rows.map(r => r.variant as string))) {
    const all: Candidate[] = rows.filter(r => r.variant === variant).map(r => ({
      id: r.id, alertId: null, alertType: variant, symbol: r.symbol, direction: r.direction, entry: Number(r.entry_price), t: Date.parse(r.alert_time)
    }))
    const s = await scoreCandidates(`shadow:${variant}`, all, from, to, opts)
    total.considered += s.considered
    total.written += s.written
    total.notReady += s.notReady
    for (const [k, v] of Object.entries(s.byStatus)) total.byStatus[k] = (total.byStatus[k] ?? 0) + v
  }
  return total
}

// Phase 4 HA-RSI TTF alerts (ha_rsi_alerts) -> source
// 'ha_rsi:<feed>:<mode>:<candles>', alert type HARSI (entry) / HARSI_UP
// (upgrade). Every variant is scored, alerted or shadow.
export const scoreHaRsiAlerts = async (from: Date, to: Date, opts: { rescore?: boolean; log?: (s: string) => void } = {}): Promise<ScoreLegsSummary> => {
  const lookbackFrom = new Date(from.getTime() - SCORING.setupGapMin * 60_000)
  const rows: any[] = []
  for (let off = 0; ; off += PAGE) {
    const { data, error } = await supabase
      .from('ha_rsi_alerts')
      .select('id, kind, feed, mode, candles, symbol, direction, entry_price, alert_time')
      .gte('alert_time', lookbackFrom.toISOString())
      .lt('alert_time', to.toISOString())
      .order('alert_time', { ascending: true })
      .order('id', { ascending: true })
      .range(off, off + PAGE - 1)
    if (error) throw error
    rows.push(...(data ?? []))
    if (!data || data.length < PAGE) break
  }
  const total: ScoreLegsSummary = { considered: 0, written: 0, notReady: 0, byStatus: {} }
  const sources = new Set(rows.map(r => `ha_rsi:${r.feed}:${r.mode}:${r.candles}`))
  for (const source of sources) {
    const all: Candidate[] = rows.filter(r => `ha_rsi:${r.feed}:${r.mode}:${r.candles}` === source).map(r => ({
      id: r.id, alertId: null, alertType: r.kind === 'upgrade' ? 'HARSI_UP' : 'HARSI', symbol: r.symbol, direction: r.direction, entry: Number(r.entry_price), t: Date.parse(r.alert_time)
    }))
    const s = await scoreCandidates(source, all, from, to, opts)
    total.considered += s.considered
    total.written += s.written
    total.notReady += s.notReady
    for (const [k, v] of Object.entries(s.byStatus)) total.byStatus[k] = (total.byStatus[k] ?? 0) + v
  }
  return total
}

// Phase 5 king node touches -> sources 'gex_king:<feed>:fade' and
// 'gex_king:<feed>:break' (same touch scored both ways), alert_type GEXK.
export const scoreKingTouches = async (from: Date, to: Date, opts: { rescore?: boolean; log?: (s: string) => void } = {}): Promise<ScoreLegsSummary> => {
  const lookbackFrom = new Date(from.getTime() - SCORING.setupGapMin * 60_000)
  const rows: any[] = []
  for (let off = 0; ; off += PAGE) {
    const { data, error } = await supabase
      .from('gex_king_touches')
      .select('id, feed, underlying, entry_price, touch_time, fade_direction, break_direction')
      .gte('touch_time', lookbackFrom.toISOString())
      .lt('touch_time', to.toISOString())
      .order('touch_time', { ascending: true })
      .order('id', { ascending: true })
      .range(off, off + PAGE - 1)
    if (error) throw error
    rows.push(...(data ?? []))
    if (!data || data.length < PAGE) break
  }
  const total: ScoreLegsSummary = { considered: 0, written: 0, notReady: 0, byStatus: {} }
  for (const feed of new Set(rows.map(r => r.feed as string))) {
    for (const play of ['fade', 'break'] as const) {
      const all: Candidate[] = rows.filter(r => r.feed === feed).map(r => ({
        id: r.id, alertId: null, alertType: 'GEXK', symbol: r.underlying,
        direction: (play === 'fade' ? r.fade_direction : r.break_direction) as Direction, entry: Number(r.entry_price), t: Date.parse(r.touch_time)
      }))
      const s = await scoreCandidates(`gex_king:${feed}:${play}`, all, from, to, opts)
      total.considered += s.considered
      total.written += s.written
      total.notReady += s.notReady
      for (const [k, v] of Object.entries(s.byStatus)) total.byStatus[k] = (total.byStatus[k] ?? 0) + v
    }
  }
  return total
}
