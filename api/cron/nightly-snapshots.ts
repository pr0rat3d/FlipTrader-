import { VercelRequest, VercelResponse } from '@vercel/node'
import { verifyCronSecret } from '../../server/verifyCronSecret.js'
import { recordCronRun } from '../../server/cronHeartbeat.js'
import { takeOiSnapshot } from '../../server/scoring/oiSnapshot.js'
import { getSession, nyDate } from '../../server/scoring/marketData.js'
import { updateSrLevels } from '../../server/srEngine/nightly.js'
import { buildAndStoreProfiles } from '../../server/gex/store.js'
import { runRecap } from '../../server/recap/index.js'

// Nightly data collection that can't be backfilled (Phase 1, 2026-12-05).
// Jobs: the SPY/QQQ/IWM open-interest + IV/gamma snapshot, and (Phase 3) the
// S/R engine's incremental update for the session that just closed. Phase 6's recap
// email is meant to join this same function - the Vercel Hobby plan caps the
// project at 12 functions and this is the 11th.
//
// Schedule on cron-job.org once per trading night, e.g. 20:30 America/New_York
// (after the 20:00 extended-hours close). Skips non-trading days unless
// ?force=1. Re-running the same night just overwrites that night's rows.
export const config = {
  maxDuration: 60
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!verifyCronSecret(req, res)) return
  await recordCronRun(req)

  try {
    const today = nyDate(Date.now())
    // Phase 6: ?job=recap[&part=day|levels|full][&date=YYYY-MM-DD][&send=0]
    // builds, stores and emails the recap. part=day at about 16:25 ET (the
    // day's results); part=levels at about 21:00 ET, after the oi and levels
    // jobs (tomorrow's key levels; refreshes the app page). Default full.
    if (req.query.job === 'recap') {
      const date = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : today
      if (date === today && !(await getSession(today))) return res.status(200).json({ success: true, skipped: true, reason: `${today} is not a trading day` })
      try { return res.status(200).json({ success: true, recap: await runRecap(date, { send: req.query.send !== '0', part: req.query.part === 'day' || req.query.part === 'levels' ? req.query.part : 'full' }) }) } catch (e) {
        console.error('Recap failed:', e)
        return res.status(500).json({ success: false, recap: { error: e instanceof Error ? e.message : String(e) } })
      }
    }
    if (req.query.force !== '1' && !(await getSession(today))) {
      return res.status(200).json({ success: true, skipped: true, reason: `${today} is not a trading day` })
    }
    // ?job=oi|gex|levels runs one job (if the pair ever nears maxDuration, split
    // them into two cron-job.org jobs). Each job isolated.
    const job = typeof req.query.job === 'string' ? req.query.job : 'all'
    const result: Record<string, unknown> = {}
    let failed = false
    if (job === 'all' || job === 'oi') {
      try { result.oi = await takeOiSnapshot() } catch (e) { failed = true; result.oi = { error: String(e) }; console.error('OI snapshot failed:', e) }
    }
    // Phase 5: estimated GEX profile from the snapshot just taken (for the
    // next session, or for today if run before the open). ?job=gex rebuilds it
    // from the stored snapshot without fetching again.
    if (job === 'all' || job === 'oi' || job === 'gex') {
      if (result.oi && (result.oi as any).error) result.gex = { skipped: 'OI snapshot failed' }
      else try { result.gex = await buildAndStoreProfiles(today) } catch (e) { failed = true; result.gex = { error: String(e) }; console.error('GEX build failed:', e) }
    }
    if (job === 'all' || job === 'levels') {
      try { result.levels = await updateSrLevels() } catch (e) { failed = true; result.levels = { error: String(e) }; console.error('S/R update failed:', e) }
    }
    res.status(failed ? 500 : 200).json({ success: !failed, ...result })
  } catch (error) {
    console.error('Error in nightly-snapshots:', error)
    res.status(500).json({ success: false, error: String(error) })
  }
}
