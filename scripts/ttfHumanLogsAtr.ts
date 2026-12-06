// Score the Discord TTF trade logs with the Phase 1 ATR scorer (in memory,
// nothing written to the DB).
//   npx tsx --env-file=.env.local scripts/ttfHumanLogsAtr.ts [file]
// Default file: backtest_in/ttf_human_logs.csv, falling back to the
// .sample.csv placeholder. Format: see server/backtest/ttf/humanLogs.ts.
import { existsSync } from 'fs'
import { loadHumanLogs } from '../server/backtest/ttf/humanLogs.js'
import { evaluateAlert } from '../server/scoring/scoreRunner.js'
import { groupStats, statsTable, ScoredRow } from '../server/scoring/report.js'
import { markSetupStarts } from '../server/scoring/atrScorer.js'

const file = process.argv[2] ?? (existsSync('backtest_in/ttf_human_logs.csv') ? 'backtest_in/ttf_human_logs.csv' : 'backtest_in/ttf_human_logs.sample.csv')

const main = async () => {
  const trades = loadHumanLogs(file)
  console.log(`${file}: ${trades.length} trades${file.includes('sample') ? '  (PLACEHOLDER SAMPLE - not the real Discord logs)' : ''}\n`)

  const starts = markSetupStarts(trades.map(t => ({ t: t.t, key: `${t.symbol}|${t.direction}`, trade: t })))
  const scored: ScoredRow[] = []
  const skipped: Record<string, number> = {}
  let agree = 0
  let comparable = 0

  console.log('| Time (NY) | Symbol | Dir | Entry | ATR | Outcome | Max TP | R flat | R scaled | Logged result |')
  console.log('|---|---|---|---|---|---|---|---|---|---|')
  for (const [row, isStart] of starts) {
    const t = row.trade
    const ev = await evaluateAlert({ symbol: t.symbol, direction: t.direction, entry: t.entry, alertMs: t.t })
    const when = new Date(t.t).toLocaleString('en-US', { timeZone: 'America/New_York', hour12: false })
    if (ev.status !== 'scored' || !ev.result) {
      skipped[ev.status] = (skipped[ev.status] ?? 0) + 1
      console.log(`| ${when} | ${t.symbol} | ${t.direction} | ${t.entry} | - | ${ev.status} | - | - | - | ${t.result} |`)
      continue
    }
    const r = ev.result
    console.log(`| ${when} | ${t.symbol} | ${t.direction} | ${t.entry} | ${ev.atr!.toFixed(3)} | ${r.outcome}${r.sameBarTie ? ' (tie)' : ''} | ${r.maxTpReached} | ${r.rFlat.toFixed(2)} | ${r.rScaled.toFixed(2)} | ${t.result} |`)
    const logged = t.result.trim().toLowerCase()
    if ((logged === 'win' || logged === 'loss') && r.outcome !== 'no_result') {
      comparable++
      if (logged === r.outcome) agree++
    }
    if (isStart) scored.push({ group: `human TTF (${t.symbol})`, outcome: r.outcome, noResultReason: r.noResultReason, maxTp: r.maxTpReached, rFlat: r.rFlat, rScaled: r.rScaled, tie: r.sameBarTie })
  }

  console.log('\n' + statsTable([...groupStats(scored), ...groupStats(scored.map(s => ({ ...s, group: 'human TTF (all)' })))], 'Source'))
  console.log(`\nLogged win/loss vs ATR outcome agreement: ${agree}/${comparable}`)
  if (Object.keys(skipped).length) console.log('Not scored:', skipped)
}

main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
