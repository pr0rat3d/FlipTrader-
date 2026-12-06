// One-time S/R backfill (Phase 3): grade the last ~3 months, write levels,
// lines, tests and the engine state the nightly job continues from.
//   npx tsx --env-file=.env.local scripts/srBackfill.ts [--symbols SPY,QQQ] [--reset]
// --reset deletes that symbol's existing sr_* rows first (needed to rerun).
import { SR } from '../server/config.js'
import { supabase } from '../server/supabaseAdmin.js'
import { priorSessions, nyDate } from '../server/scoring/marketData.js'
import { loadSymbolData, runEngine } from '../server/srEngine/run.js'
import { saveEngine } from '../server/srEngine/store.js'
import { closedSessionsSince } from '../server/srEngine/nightly.js'
import { shiftDate } from '../server/srEngine/data.js'

const arg = (n: string) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined }
const symbols = (arg('--symbols')?.split(',') ?? [...SR.symbols]).map(s => s.trim().toUpperCase())
const reset = process.argv.includes('--reset')

const main = async () => {
  const closed = await closedSessionsSince(shiftDate(nyDate(Date.now()), -14))
  // --end / --grade-start: testing only (e.g. backfill to yesterday, then let
  // the nightly job add today).
  const end = arg('--end') ?? closed[closed.length - 1]?.date
  if (!end) throw new Error('no closed session in the last two weeks?')
  const window = await priorSessions(shiftDate(end, 1), SR.dailyWeeklyLookbackSessions)
  const gradeStart = arg('--grade-start') ?? window[0].date
  console.log(`Backfill ${symbols.join(',')}: grading ${gradeStart} .. ${end} (${window.length} sessions)`)

  for (const symbol of symbols) {
    if (reset) {
      for (const t of ['sr_tests', 'sr_trendlines', 'sr_levels', 'sr_engine_state']) {
        const { error } = await supabase.from(t).delete().eq('symbol', symbol)
        if (error) throw new Error(`${t} reset failed: ${error.message}`)
      }
    } else {
      const { data } = await supabase.from('sr_engine_state').select('last_session').eq('symbol', symbol).maybeSingle()
      if (data) { console.log(`${symbol}: already backfilled (last ${data.last_session}); use --reset to redo`); continue }
    }
    const t0 = Date.now()
    const data = await loadSymbolData(symbol, gradeStart, end)
    const engine = runEngine(data, gradeStart)
    const tests = engine.drainTests()
    await saveEngine(engine, tests, { allLines: true })
    const st = engine.state
    console.log(`${symbol}: ${st.levels.filter(l => l.kind === 'zone').length} zones, ${st.levels.filter(l => l.kind === 'whole_dollar').length} whole dollars, ${st.lines.length} lines, ${tests.length} tests, ${Date.now() - t0} ms`)
  }
}

main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
