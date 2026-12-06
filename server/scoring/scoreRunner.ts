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

// Scores every day-trade leg with entry_time in [from, to) that has no
// atr_outcomes row yet (or every leg, with rescore=true). Rows that aren't
// ready (window + SIP delay not over) are skipped and picked up next run.
export const scoreDayTradeLegs = async (from: Date, to: Date, opts: { rescore?: boolean; log?: (s: string) => void } = {}): Promise<ScoreLegsSummary> => {
  const log = opts.log ?? (() => {})
  const lookbackFrom = new Date(from.getTime() - SCORING.setupGapMin * 60_000)
  const legs = await loadLegs(lookbackFrom.toISOString(), to.toISOString())

  const keyed = legs.map(l => {
    const dir = (l.day_trade_alerts?.macd_curl ?? l.day_trade_alerts?.rsi_divergence) as Direction | null
    return { leg: l, dir, key: `${l.day_trade_alerts?.ttf_status}|${l.symbol}|${dir}`, t: Date.parse(l.entry_time) }
  })
  const starts = markSetupStarts(keyed)

  const done = opts.rescore ? new Set<string>() : await loadScoredIds('day_trade_leg', from.toISOString(), to.toISOString())
  const todo = keyed.filter(k => k.t >= from.getTime() && !done.has(k.leg.id) && k.dir && k.leg.day_trade_alerts)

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
    const a: AlertToScore = { symbol: k.leg.symbol, direction: k.dir!, entry: Number(k.leg.entry_price), alertMs: k.t }
    const ev = await evaluateAlert(a)
    summary.byStatus[ev.status] = (summary.byStatus[ev.status] ?? 0) + 1
    if (ev.status === 'not_ready') { summary.notReady++; continue }
    batch.push(outcomeRow({
      source: 'day_trade_leg',
      source_id: k.leg.id,
      alert_id: k.leg.day_trade_alert_id,
      alert_type: k.leg.day_trade_alerts!.ttf_status,
      is_setup_start: starts.get(k) ?? true
    }, a, ev))
    if (batch.length >= 500) await flush()
    if ((i + 1) % 2000 === 0) log(`  scored ${i + 1}/${todo.length}`)
  }
  await flush()
  return summary
}
