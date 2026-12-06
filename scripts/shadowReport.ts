// A4/A5 shadow comparison (Phase 2). Nothing here trades or alerts.
//   npx tsx --env-file=.env.local scripts/shadowReport.ts [--since 2026-12-08]
//
// A4: DIV trading only the FIRST alert of a setup vs every alert (live rule).
// A5: DIV decided on closed 5m bars (shadow_alerts) vs the forming bar (live).
// Each is shown for all alerts and for the subset that would pass DIV's
// execution gates in execute-alerts.ts (confidence >= 0.65, ADX < 30). Other
// gates (5-min staleness, entry cutoff, daily caps, loss limit, buying power)
// aren't modelled. n = legs; every rate shows its counts.
import { supabase } from '../server/supabaseAdmin.js'
import { groupStats, statsTable, ScoredRow } from '../server/scoring/report.js'

const arg = (n: string) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined }
const since = arg('--since') ?? '2026-07-01'
const DIV_MIN_CONFIDENCE = 0.65 // execution_settings.min_confidence fallback used for DIV
const DIV_ADX_TREND_GATE = 30 // execute-alerts.ts

const fetchAll = async (build: (from: number, to: number) => any): Promise<any[]> => {
  const out: any[] = []
  for (let off = 0; ; off += 1000) {
    const { data, error } = await build(off, off + 999)
    if (error) throw error
    out.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }
  return out
}

const main = async () => {
  const cols = 'source_id, alert_id, alert_type, outcome, no_result_reason, max_tp_reached, r_multiple_flat, r_multiple_scaled, same_bar_tie, is_setup_start'
  const live = await fetchAll((a, b) => supabase.from('atr_outcomes').select(cols).eq('source', 'day_trade_leg').eq('alert_type', 'DIV').eq('scoring_status', 'scored').gte('alert_time', since).order('id').range(a, b))
  const shadow = await fetchAll((a, b) => supabase.from('atr_outcomes').select(cols).eq('source', 'shadow:div_closed_bar').eq('scoring_status', 'scored').gte('alert_time', since).order('id').range(a, b))

  const alertIds = [...new Set(live.map(r => r.alert_id))]
  const gates = new Map<string, { confidence: number | null; adx: number | null }>()
  for (let i = 0; i < alertIds.length; i += 200) {
    const { data, error } = await supabase.from('day_trade_alerts').select('id, confidence, adx').in('id', alertIds.slice(i, i + 200))
    if (error) throw error
    for (const d of data ?? []) gates.set(d.id, { confidence: d.confidence, adx: d.adx })
  }
  const shadowIds = shadow.map(r => r.source_id)
  for (let i = 0; i < shadowIds.length; i += 200) {
    const { data, error } = await supabase.from('shadow_alerts').select('id, confidence, adx').in('id', shadowIds.slice(i, i + 200))
    if (error) throw error
    for (const d of data ?? []) gates.set(d.id, { confidence: d.confidence, adx: d.adx })
  }
  const passesGates = (g?: { confidence: number | null; adx: number | null }) =>
    !!g && (g.confidence ?? 0) >= DIV_MIN_CONFIDENCE && (g.adx === null || g.adx < DIV_ADX_TREND_GATE)

  const toRow = (r: any, group: string): ScoredRow => ({ group, outcome: r.outcome, noResultReason: r.no_result_reason, maxTp: r.max_tp_reached ?? 0, rFlat: Number(r.r_multiple_flat), rScaled: Number(r.r_multiple_scaled), tie: r.same_bar_tie })
  const rows: ScoredRow[] = []
  for (const r of live) {
    const exec = passesGates(gates.get(r.alert_id))
    rows.push(toRow(r, 'DIV live: every alert'))
    if (r.is_setup_start) rows.push(toRow(r, 'A4 DIV: first alert of setup'))
    else rows.push(toRow(r, 'DIV repeats (dropped by A4)'))
    if (exec) {
      rows.push(toRow(r, 'DIV live, passes gates'))
      if (r.is_setup_start) rows.push(toRow(r, 'A4, passes gates'))
    }
  }
  for (const r of shadow) {
    const exec = passesGates(gates.get(r.source_id))
    rows.push(toRow(r, 'A5 closed-bar: every alert'))
    if (r.is_setup_start) rows.push(toRow(r, 'A5 closed-bar: first of setup'))
    if (exec) rows.push(toRow(r, 'A5 closed-bar, passes gates'))
  }

  const order = ['DIV live: every alert', 'A4 DIV: first alert of setup', 'DIV repeats (dropped by A4)', 'DIV live, passes gates', 'A4, passes gates', 'A5 closed-bar: every alert', 'A5 closed-bar: first of setup', 'A5 closed-bar, passes gates']
  const stats = groupStats(rows).sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group))
  console.log(`# A4/A5 shadow comparison since ${since}\n`)
  console.log(statsTable(stats, 'Rule'))
  if (!shadow.length) console.log('\nA5: no closed-bar shadow alerts scored yet (collection started with the Phase 2 deploy).')
}

main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
