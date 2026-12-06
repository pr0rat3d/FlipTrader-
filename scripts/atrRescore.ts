// Rescore every historical day-trade alert leg with the Phase 1 ATR scorer
// and print the table by signal.
//
//   npx tsx --env-file=.env.local scripts/atrRescore.ts                # score unscored legs, then report
//   npx tsx --env-file=.env.local scripts/atrRescore.ts --rescore      # rescore everything
//   npx tsx --env-file=.env.local scripts/atrRescore.ts --report-only
//   ... --since 2026-09-06 --until 2026-12-05 --out report_out/atr_rescore.md
//
// Reports count SETUPS (is_setup_start) by default; the all-rows table is
// printed too so the duplication is visible.
import { writeFileSync, mkdirSync } from 'fs'
import { dirname } from 'path'
import { supabase } from '../server/supabaseAdmin.js'
import { scoreDayTradeLegs } from '../server/scoring/scoreRunner.js'
import { groupStats, statsTable, ScoredRow } from '../server/scoring/report.js'
import { SCORING } from '../server/scoring/config.js'

const arg = (name: string) => {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const flag = (name: string) => process.argv.includes(name)

const since = new Date(arg('--since') ?? '2026-07-01')
const until = new Date(arg('--until') ?? new Date().toISOString())
const out = arg('--out') ?? 'report_out/atr_rescore.md'

const main = async () => {
  if (!flag('--report-only')) {
    console.log(`Scoring legs ${since.toISOString()} .. ${until.toISOString()}${flag('--rescore') ? ' (rescore all)' : ''}`)
    const s = await scoreDayTradeLegs(since, until, { rescore: flag('--rescore'), log: console.log })
    console.log(`considered ${s.considered}, written ${s.written}, not ready ${s.notReady}`, s.byStatus)
  }

  const rows: any[] = []
  for (let off = 0; ; off += 1000) {
    const { data, error } = await supabase
      .from('atr_outcomes')
      .select('alert_type, scoring_status, outcome, no_result_reason, max_tp_reached, r_multiple_flat, r_multiple_scaled, same_bar_tie, is_setup_start, alert_time')
      .eq('source', 'day_trade_leg')
      .gte('alert_time', since.toISOString())
      .lt('alert_time', until.toISOString())
      .order('id')
      .range(off, off + 999)
    if (error) throw error
    rows.push(...(data ?? []))
    if (!data || data.length < 1000) break
  }

  const statusCounts: Record<string, number> = {}
  for (const r of rows) statusCounts[`${r.alert_type}:${r.scoring_status}`] = (statusCounts[`${r.alert_type}:${r.scoring_status}`] ?? 0) + 1

  const toScored = (r: any): ScoredRow => ({
    group: r.alert_type,
    outcome: r.outcome,
    noResultReason: r.no_result_reason,
    maxTp: r.max_tp_reached ?? 0,
    rFlat: Number(r.r_multiple_flat),
    rScaled: Number(r.r_multiple_scaled),
    tie: r.same_bar_tie
  })
  const scored = rows.filter(r => r.scoring_status === 'scored')
  const setups = scored.filter(r => r.is_setup_start)
  const allSetups = setups.map(r => ({ ...toScored(r), group: 'ALL' }))

  const decided = setups.filter(r => r.outcome !== 'no_result').length
  const ties = setups.filter(r => r.same_bar_tie).length
  const decidedRows = scored.filter(r => r.outcome !== 'no_result').length
  const tiesRows = scored.filter(r => r.same_bar_tie).length

  const md = [
    `# ATR rescore (scorer v${SCORING.scorerVersion})`,
    '',
    `Window ${since.toISOString().slice(0, 10)} .. ${until.toISOString().slice(0, 10)}. Rules: ATR(${SCORING.atrPeriod}) ${SCORING.atrTimeframeMin}m regular candles from Alpaca SIP 1m bars, TP ${SCORING.tpAtr.join('/')}x ATR, stop ${SCORING.stopAtr}x ATR, ${SCORING.windowMin}-min window. Setup = first alert of a same type+symbol+direction chain with gaps <= ${SCORING.setupGapMin} min.`,
    '',
    '## By signal, setups (primary)',
    '',
    statsTable([...groupStats(setups.map(toScored)), ...groupStats(allSetups)]),
    '',
    '## By signal, all rows (duplicates included, for reference)',
    '',
    statsTable(groupStats(scored.map(toScored))),
    '',
    `Same-candle TP1+stop ties: setups ${ties}/${decided} decided (${decided ? (100 * ties / decided).toFixed(1) : '-'}%), all rows ${tiesRows}/${decidedRows} (${decidedRows ? (100 * tiesRows / decidedRows).toFixed(1) : '-'}%). Counted as losses.`,
    '',
    '## Scoring status (all rows)',
    '',
    ...Object.entries(statusCounts).sort().map(([k, v]) => `- ${k}: ${v}`)
  ].join('\n')

  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, md + '\n')
  console.log('\n' + md + `\n\nWritten to ${out}`)
}

main().catch(e => { console.error(e); process.exit(1) })
