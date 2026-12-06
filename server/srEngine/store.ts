// DB persistence for the S/R engine (service role). Levels and lines are
// upserted with their current summaries; tests are append-only (upsert by key
// so a re-run is idempotent); the engine state is saved per symbol.
import { supabase } from '../supabaseAdmin.js'
import { SR } from '../config.js'
import { SrEngine, EngineState, TestRecord, strengthOf, Level } from './engine.js'

const BATCH = 500

const upsertAll = async (table: string, rows: object[], onConflict: string) => {
  for (let i = 0; i < rows.length; i += BATCH) {
    const { error } = await supabase.from(table).upsert(rows.slice(i, i + BATCH), { onConflict })
    if (error) throw new Error(`${table} upsert failed: ${error.message}`)
  }
}

const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString())

export const isActive = (l: Level, sessionDates: string[], cfg = SR): boolean => {
  const cutoffDate = sessionDates[Math.max(0, sessionDates.length - cfg.activeStaleSessions)]
  if (!cutoffDate) return true
  const cutoff = Date.parse(`${cutoffDate}T00:00:00Z`)
  return l.lastSourceAt >= cutoff || (l.lastTestAt ?? 0) >= cutoff
}

export const levelRow = (e: SrEngine, l: Level) => {
  const st = e.state
  const asOf = st.sessionIdx - 1
  const s5 = strengthOf(l.hist['5m'], asOf, e.cfg)
  const s1 = strengthOf(l.hist['1d'], asOf, e.cfg)
  return {
    level_key: l.key, symbol: st.symbol, kind: l.kind, price: l.price, zone_low: l.zoneLow, zone_high: l.zoneHigh,
    sources: l.sources, source_timeframes: l.sourceTfs, created_at: iso(l.createdAt), last_source_at: iso(l.lastSourceAt),
    datr_at_creation: l.datrAtCreation,
    tests_5m: s5.tests, holds_5m: s5.holds, breaks_5m: s5.breaks, fakeouts_5m: s5.fakeouts, graded_5m: l.testsSeen['5m'],
    tests_1d: s1.tests, holds_1d: s1.holds, breaks_1d: s1.breaks, fakeouts_1d: s1.fakeouts,
    strength: s5.strength, strength_raw: s5.strengthRaw, strength_1d: s1.strength,
    last_test_at: iso(l.lastTestAt), flipped_at: iso(Math.min(l.graders['5m'].flippedAt ?? Infinity, l.graders['1d'].flippedAt ?? Infinity) === Infinity ? null : Math.min(l.graders['5m'].flippedAt ?? Infinity, l.graders['1d'].flippedAt ?? Infinity)),
    active: isActive(l, st.sessionDates, e.cfg), last_session: st.lastDate, engine_version: e.cfg.engineVersion, updated_at: new Date().toISOString()
  }
}

export const testRow = (symbol: string, t: TestRecord, version: number) => ({
  test_key: `${t.targetKey}:${t.timeframe}:${t.startT}`, symbol, target_type: t.targetType, target_key: t.targetKey, target_kind: t.targetKind,
  timeframe: t.timeframe, session_date: t.sessionDate, test_start: iso(t.startT), resolved_at: iso(t.resolvedT), role: t.role, outcome: t.outcome,
  reaction_atr: Number(t.reactionAtr.toFixed(4)), level_price: t.levelAtStart, atr_used: t.atr, is_flip_test: t.isFlipTest, test_number: t.testNumber, engine_version: version
})

// Persist everything the engine knows plus the tests it emitted. `lineKeysTouched`
// limits the line upsert to lines that are new or changed in this run (all
// lines on a backfill).
export const saveEngine = async (e: SrEngine, tests: TestRecord[], opts: { allLines: boolean; sinceMs?: number }) => {
  const st = e.state
  await upsertAll('sr_levels', st.levels.map(l => levelRow(e, l)), 'level_key')
  const lines = opts.allLines ? st.lines : st.lines.filter(l => l.retiredAt === null || (opts.sinceMs != null && (l.retiredAt >= opts.sinceMs || l.confirmedAt >= opts.sinceMs)))
  await upsertAll('sr_trendlines', lines.map(l => {
    const s = strengthOf(l.hist, st.sessionIdx - 1, e.cfg)
    return {
      line_key: l.key, symbol: st.symbol, kind: l.kind, role: l.role, a_time: iso(l.aT), a_price: l.aPrice, a_bar: l.aG, b_time: iso(l.bT), b_price: l.bPrice, b_bar: l.bG,
      touches: l.touches, confirmed_at: iso(l.confirmedAt), retired_at: iso(l.retiredAt), tests: s.tests, holds: s.holds, breaks: s.breaks, fakeouts: s.fakeouts,
      engine_version: e.cfg.engineVersion, updated_at: new Date().toISOString()
    }
  }), 'line_key')
  await upsertAll('sr_tests', tests.map(t => testRow(st.symbol, t, e.cfg.engineVersion)), 'test_key')
  // Retired lines with no test in progress are done; drop them from state.
  const pruned: EngineState = { ...st, lines: st.lines.filter(l => l.retiredAt === null || l.grader.open !== null) }
  const { error } = await supabase.from('sr_engine_state').upsert({ symbol: st.symbol, last_session: st.lastDate, engine_version: e.cfg.engineVersion, state: pruned, updated_at: new Date().toISOString() }, { onConflict: 'symbol' })
  if (error) throw new Error(`sr_engine_state save failed: ${error.message}`)
}

export const loadEngineState = async (symbol: string): Promise<EngineState | null> => {
  const { data, error } = await supabase.from('sr_engine_state').select('state, engine_version').eq('symbol', symbol).maybeSingle()
  if (error) throw new Error(`sr_engine_state load failed: ${error.message}`)
  if (!data) return null
  if (data.engine_version !== SR.engineVersion) throw new Error(`${symbol}: stored S/R state is engine v${data.engine_version}, code is v${SR.engineVersion} - rerun scripts/srBackfill.ts`)
  return data.state as EngineState
}
