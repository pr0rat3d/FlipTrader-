import { VercelRequest, VercelResponse } from '@vercel/node'
import { verifyCronSecret } from '../../server/verifyCronSecret.js'
import { recordCronRun } from '../../server/cronHeartbeat.js'
import { takeOiSnapshot } from '../../server/scoring/oiSnapshot.js'
import { getSession, nyDate } from '../../server/scoring/marketData.js'
import { updateSrLevels } from '../../server/srEngine/nightly.js'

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
    if (req.query.force !== '1' && !(await getSession(today))) {
      return res.status(200).json({ success: true, skipped: true, reason: `${today} is not a trading day` })
    }
    // ?job=oi|levels runs one job (if the pair ever nears maxDuration, split
    // them into two cron-job.org jobs). Each job isolated.
    const job = typeof req.query.job === 'string' ? req.query.job : 'all'
    const result: Record<string, unknown> = {}
    let failed = false
    if (job === 'all' || job === 'oi') {
      try { result.oi = await takeOiSnapshot() } catch (e) { failed = true; result.oi = { error: String(e) }; console.error('OI snapshot failed:', e) }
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
