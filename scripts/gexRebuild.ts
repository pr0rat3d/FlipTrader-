// Rebuild estimated GEX profiles from stored oi_snapshots (Phase 5).
//   npx tsx --env-file=.env.local scripts/gexRebuild.ts --date 2026-12-05 [--at 2026-12-05T21:00:00Z]
// --date: the snapshot_date to rebuild from (default: every snapshot date).
// --at: when the snapshot counts as taken (decides which session the profile
//       is for: same day if before its open, else the next). Default: the
//       snapshot date's 20:30 ET, the nightly job's time.
import { supabase } from '../server/supabaseAdmin.js'
import { nyToMs } from '../server/scoring/marketData.js'
import { buildAndStoreProfiles } from '../server/gex/store.js'

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined }

const main = async () => {
  let dates: string[]
  const d = arg('--date')
  if (d) dates = [d]
  else {
    const { data, error } = await supabase.rpc('oi_snapshot_dates')
    if (error) {
      // No helper RPC: scan distinct dates the slow way (small table count).
      const seen = new Set<string>()
      for (let off = 0; ; off += 1000) {
        const r = await supabase.from('oi_snapshots').select('snapshot_date').eq('underlying', 'SPY').order('snapshot_date').range(off, off + 999)
        if (r.error) throw r.error
        for (const x of r.data ?? []) seen.add(x.snapshot_date)
        if (!r.data || r.data.length < 1000) break
      }
      dates = [...seen].sort()
    } else dates = (data as string[]).sort()
  }
  for (const date of dates) {
    const at = arg('--at') ? Date.parse(arg('--at')!) : nyToMs(date, '20:30')
    const r = await buildAndStoreProfiles(date, at)
    console.log(date, JSON.stringify(r))
  }
}
main().catch(e => { console.error(e); process.exit(1) })
