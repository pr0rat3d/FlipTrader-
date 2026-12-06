import { VercelRequest, VercelResponse } from '@vercel/node'
import { verifyCronSecret } from '../../server/verifyCronSecret.js'
import { recordCronRun } from '../../server/cronHeartbeat.js'
import { runHaRsiLive } from '../../server/haRsi/live.js'

// Phase 4 (2026-12-06): HA-RSI TTF live job (copy of the Koala TTF bot).
// Schedule on cron-job.org EVERY MINUTE, Mon-Fri 09:30-16:05 America/New_York
// (the job skips holidays and anything outside the session itself). Pushes
// only the alert variant (closed bars, Heikin Ashi); never touches execution.
// Each run replays the day so far, so a late or missed run catches up.
export const config = {
  maxDuration: 60
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!verifyCronSecret(req, res)) return
  await recordCronRun(req)
  try {
    const result = await runHaRsiLive()
    const failed = Object.values(result).some(r => typeof r === 'object' && r !== null && 'error' in r)
    res.status(failed ? 500 : 200).json({ success: !failed, ...result })
  } catch (error) {
    console.error('Error in scan-ha-rsi:', error)
    res.status(500).json({ success: false, error: String(error) })
  }
}
