import { VercelRequest, VercelResponse } from '@vercel/node'
import { verifyCronSecret } from '../../server/verifyCronSecret.js'
import { recordCronRun } from '../../server/cronHeartbeat.js'
import { scoreDayTradeLegs, scoreShadowAlerts, scoreHaRsiAlerts, scoreKingTouches } from '../../server/scoring/scoreRunner.js'
import { SCORING } from '../../server/scoring/config.js'

// Phase 2 (2026-12-05): this endpoint now only runs the Phase 1 ATR outcome
// scorer. Its old job - snapshots of followed day-trade tickers - is retired
// (the day-trade watchlist was empty, so it fetched nothing; the code is in
// git history at 52c0980). The name stays so the cron-job.org job (every 5
// min) and cron_health() keep working unchanged.
//
// Read-only towards trading: it reads profit_targets/day_trade_alerts/
// shadow_alerts/ha_rsi_alerts and Alpaca market data, and writes only
// atr_outcomes. Runs
// around the clock: windows ending at the close only become scoreable ~16
// min later (SIP delay), after the bell.
export const config = {
  maxDuration: 60
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e))

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!verifyCronSecret(req, res)) return
  await recordCronRun(req)

  const now = new Date()
  const from = new Date(now.getTime() - SCORING.liveLookbackDays * 86_400_000)
  const result: Record<string, unknown> = {}

  // Each scorer isolated: one failing never stops the other.
  try {
    const s = await scoreDayTradeLegs(from, now)
    result.legs = { written: s.written, notReady: s.notReady }
  } catch (error) {
    console.error('ATR scoring (legs) failed:', errMsg(error))
    result.legs = { error: errMsg(error) }
  }
  try {
    const s = await scoreShadowAlerts(from, now)
    result.shadow = { written: s.written, notReady: s.notReady }
  } catch (error) {
    console.error('ATR scoring (shadow) failed:', errMsg(error))
    result.shadow = { error: errMsg(error) }
  }

  try {
    const s = await scoreHaRsiAlerts(from, now)
    result.haRsi = { written: s.written, notReady: s.notReady }
  } catch (error) {
    console.error('ATR scoring (HA-RSI) failed:', errMsg(error))
    result.haRsi = { error: errMsg(error) }
  }

  try {
    const s = await scoreKingTouches(from, now)
    result.gexKing = { written: s.written, notReady: s.notReady }
  } catch (error) {
    console.error('ATR scoring (GEX king touches) failed:', errMsg(error))
    result.gexKing = { error: errMsg(error) }
  }

  const failed = Object.values(result).some(r => (r as { error?: string }).error)
  res.status(failed ? 500 : 200).json({ success: !failed, atrScoring: result })
}
