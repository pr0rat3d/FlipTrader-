// King node touch recording (Phase 5), shared by the live job (IEX, every
// minute, inside scan-ha-rsi) and the nightly official replay (SIP).
import { GEX } from '../config.js'
import { OhlcBar } from '../../shared/indicators/atrTradingView.js'
import { replayKingTouches, Feed, KingTouch } from './kingTouch.js'
import { loadProfile, touchRow, insertTouches, existingTouchKeys } from './store.js'
import { supabase } from '../supabaseAdmin.js'

const MIN = 60_000

// Last king touch push for this ticker (any direction), or null.
const lastKingPushMs = async (symbol: string): Promise<number | null> => {
  const { data, error } = await supabase.from('gex_king_touches').select('pushed_at')
    .eq('underlying', symbol).not('pushed_at', 'is', null).order('pushed_at', { ascending: false }).limit(1)
  if (error) throw error
  return data?.[0]?.pushed_at ? Date.parse(data[0].pushed_at) : null
}
const ctTime = (ms: number) => new Date(ms).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' })

export const touchPushText = (t: KingTouch) => ({
  title: `King node touch (est. GEX): ${t.symbol} ${t.king.strike}`,
  body: `${t.king.sign > 0 ? 'positive GEX (pin/hold) -> fade' : 'negative GEX (accelerant) -> break'} · ${t.expectedDir === 'bullish' ? 'LONG' : 'SHORT'} $${t.entry.toFixed(2)}` +
    (t.tp && t.stop !== null ? ` · TP1 ${t.tp[0].toFixed(2)} stop ${t.stop.toFixed(2)}` : '') + ` · ${ctTime(t.alertMs)} CT`
})

export const recordKingTouches = async (inp: {
  symbol: string; feed: Feed; date: string; openMs: number; closeMs: number; bars1m: OhlcBar[]
  untilMs?: number; source: 'live' | 'official'; dryRun?: boolean
  push?: (title: string, body: string) => Promise<void>
}) => {
  const profile = await loadProfile(inp.symbol, inp.date)
  if (!profile?.king) return { skipped: 'no GEX profile for this session' }
  const touches = replayKingTouches({ ...inp, king: profile.king })
  const have = await existingTouchKeys(touches.map(t => t.key))
  const fresh = touches.filter(t => !have.has(t.key))
  const rows = []
  let pushed = 0
  let lastPush: number | null | undefined // loaded once, only if needed
  for (const t of fresh) {
    let pushedAt: string | null = null
    const recent = inp.untilMs !== undefined && t.alertMs >= inp.untilMs - 3 * MIN
    let send = inp.source === 'live' && GEX.pushKingTouches && recent && !!inp.push
    if (send && GEX.kingPushCooldownMin > 0) {
      if (lastPush === undefined) lastPush = inp.dryRun ? null : await lastKingPushMs(inp.symbol)
      if (lastPush !== null && t.alertMs - lastPush < GEX.kingPushCooldownMin * MIN) send = false
    }
    if (send && inp.push) {
      const { title, body } = touchPushText(t)
      if (inp.dryRun) console.log(`[dry run] push: ${title} | ${body}`)
      else { await inp.push(title, body); pushedAt = new Date().toISOString() }
      lastPush = Date.now()
      pushed++
    }
    rows.push(touchRow(t, inp.source, pushedAt))
  }
  if (!inp.dryRun) await insertTouches(rows)
  return { king: profile.king.strike, sign: profile.king.sign, touches: touches.length, new: fresh.length, pushed }
}
