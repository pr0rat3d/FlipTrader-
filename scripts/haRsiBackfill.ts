// HA-RSI TTF history (Phase 4): replay past sessions on SIP 1m bars through the
// same detector as live, with the S/R engine stepped day by day so each day
// sees only the levels that existed then. Writes ha_rsi_alerts (source
// 'backfill') + state log, then scores everything with the Phase 1 scorer.
//   npx tsx --env-file=.env.local scripts/haRsiBackfill.ts [--from 2026-05-01] [--sr-from 2026-04-01] [--reset] [--variants closed5:ha,...]
// --variants replays only those variants (e.g. a new shadow variant); rows
// already stored are kept (inserts ignore existing alert keys).
import { SR, HA_RSI } from '../server/config.js'
import { supabase } from '../server/supabaseAdmin.js'
import { nyDate } from '../server/scoring/marketData.js'
import { loadSymbolData } from '../server/srEngine/run.js'
import { SrEngine } from '../server/srEngine/engine.js'
import { closedSessionsSince } from '../server/srEngine/nightly.js'
import { shiftDate } from '../server/srEngine/data.js'
import { recordHaRsiDay } from '../server/haRsi/official.js'
import { scoreHaRsiAlerts } from '../server/scoring/scoreRunner.js'

const arg = (n: string) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined }
const from = arg('--from') ?? '2026-05-01'
const srFrom = arg('--sr-from') ?? '2026-04-01'
const only = arg('--variants')
if (only) {
  const keep = new Set(only.split(','))
  HA_RSI.variants = HA_RSI.variants.filter(v => keep.has(`${v.mode}:${v.candles}`))
  if (!HA_RSI.variants.length) throw new Error(`--variants ${only}: no such variant`)
  console.log('variants:', HA_RSI.variants.map(v => `${v.mode}:${v.candles}`).join(', '))
}

const main = async () => {
  const closed = await closedSessionsSince(shiftDate(nyDate(Date.now()), -14))
  const end = closed[closed.length - 1].date
  if (process.argv.includes('--reset')) {
    // Server-side delete (a client select would stop at 1,000 rows).
    const { error } = await supabase.rpc('ha_rsi_reset_backfill')
    if (error) throw new Error(`reset failed: ${error.message} (apply migration 034)`)
  }
  console.log(`HA-RSI backfill ${from} .. ${end} (S/R graded from ${srFrom})`)
  for (const symbol of SR.symbols) {
    const t0 = Date.now()
    const data = await loadSymbolData(symbol, srFrom, end)
    const engine = new SrEngine(symbol)
    engine.seedDaily(data.dailyBefore)
    let events = 0
    for (const sd of data.sessions) {
      if (sd.date >= from) {
        const r = await recordHaRsiDay(symbol, sd, sd.date >= srFrom ? engine.state : null, 'backfill')
        events += (r as { events?: number }).events ?? 0
      }
      engine.processSession(sd, { grade: sd.date >= srFrom })
    }
    console.log(`${symbol}: ${events} events, ${((Date.now() - t0) / 1000).toFixed(0)} s`)
  }
  const s = await scoreHaRsiAlerts(new Date(`${from}T00:00:00Z`), new Date(), { log: console.log })
  console.log('scored', JSON.stringify(s))
}
main().catch(e => { console.error(e instanceof Error ? e.stack : e); process.exit(1) })
