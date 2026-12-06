import { VercelRequest, VercelResponse } from '@vercel/node'
import { supabase } from '../../server/supabaseAdmin.js'
import { getIntradayCandles } from '../../server/twelvedata.js'
import { analyzeCandles } from '../../server/indicators.js'
import { isMarketOpen } from '../../server/marketHours.js'
import { sendToTopic } from '../../server/firebase-notify.js'
import { ALERTS_TOPIC } from '../register-token.js'
import { verifyCronSecret } from '../../server/verifyCronSecret.js'
import { recordCronRun } from '../../server/cronHeartbeat.js'
import { recordSnapshot } from '../../server/snapshot.js'
import { calculateSessionVWAP } from '../../shared/indicators/vwap.js'
import { calculateATR, calculateADX } from '../../shared/indicators/core.js'
import { deriveMilestonePrices } from '../../server/alertOutcomes.js'
import { getDailyLevels, calculateOpeningRange } from '../../server/supportResistance.js'
import { detectCandlestickPattern } from '../../server/candlestickPatterns.js'
import { applyConfidenceModifiers, isPrimeTime } from '../../server/confidenceModifiers.js'
import { detectORBBreakout } from '../../server/orb.js'
import { getQuote } from '../../server/finnhub.js'
import { SIGNALS, SHADOW } from '../../server/signals/config.js'
import { PerSymbolSignal, stopLossFor, NOTIFICATION_CONFIDENCE_THRESHOLD, MACD_CURL_LOOKBACK_BARS, RSI_DIVERGENCE_LOOKBACK_BARS, HISTOGRAM_DECELERATION_BARS } from '../../server/signals/confluenceCommon.js'
import { recordDivClosedBarShadow } from '../../server/signals/divClosedBarShadow.js'

// VIXY (VIX-futures ETF proxy - see confidenceModifiers.ts) via Finnhub, not
// Twelve Data - a separate quota from the per-minute credit budget the three
// confluence indices already fully commit between them.
const VIX_PROXY_SYMBOL = 'VIXY'

// Split out from scan-day-trades.ts so the latency-sensitive TTTF/DTTF/STTF/IV
// detection can run on its own fast schedule (every 1 min - 3 credits/min, well
// under Twelve Data's free-tier 8 credits/min cap) without being tied to the
// slower cadence that's actually fine for followed-ticker snapshot history
// (still handled by scan-day-trades.ts, every 5 min). Since this runs every
// single minute, it's *always* concurrent with whatever else happens to fire in
// that minute - scan-day-trades.ts's followed batch (up to 5 credits) and
// scan-swings.ts's batch (5 credits, reduced from 6 for exactly this reason) are
// each sized so 3 (this) + 5 (either other job) never exceeds the 8/min cap,
// even in the worst case where both land in the same minute.
const CONFLUENCE_INDICES = ['SPY', 'QQQ', 'IWM']

// Twelve Data's free tier also caps TOTAL usage at 800 credits/day, separate from
// the 8/min cap above - running this every single market-open minute costs up to
// 390 min x 3 credits = 1,170/day, well over the daily cap on its own (discovered
// when the daily cap got hit mid-session and silently stopped all snapshot
// recording for the rest of the day, since a failed Twelve Data call just skips
// that symbol rather than throwing). Full 1-min cadence is kept ONLY during prime
// time (the first/last 45 min of the session - the highest-value, most-volume
// window) and throttled to every 3rd minute otherwise: (90 x 3) + (100 x 3) = 570
// credits/day, leaving real headroom for scan-day-trades.ts/scan-swings.ts.
const THROTTLE_INTERVAL_MIN = 3

export const shouldRunThisMinute = (now: Date): boolean => isPrimeTime(now) || now.getMinutes() % THROTTLE_INTERVAL_MIN === 0

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!verifyCronSecret(req, res)) return
  await recordCronRun(req)

  try {
    if (!isMarketOpen()) {
      return res.status(200).json({ success: true, skipped: true, reason: 'market closed' })
    }

    if (!shouldRunThisMinute(new Date())) {
      return res.status(200).json({ success: true, skipped: true, reason: 'throttled (off-cadence minute outside prime time)' })
    }

    // Fetched once per run (not per signal type/direction) and reused everywhere
    // below - a null here (quote fetch failed) just means the VIX modifier sits
    // out this run, same as a null daily-trend EMA already does elsewhere.
    const vixQuote = await getQuote(VIX_PROXY_SYMBOL)
    const vixChangePct: number | null = vixQuote?.dp ?? null

    // One entry per scanned symbol regardless of whether the full signal condition is
    // met - analyzeCandles always computes rsiDivergence/macdCurl/entryPrice/
    // target50EMA, and IV detection needs the MACD-curl-only symbols too.
    const perSymbolSignals: PerSymbolSignal[] = []

    for (const symbol of CONFLUENCE_INDICES) {
      const candles = await getIntradayCandles(symbol)
      if (!candles) continue

      const closes = candles.map(c => c.close)
      const vwap = calculateSessionVWAP(candles)
      await recordSnapshot(symbol, 'day_trade', candles, { vwap })

      // A MACD cross within the last ~2.5 trading hours still backs a
      // breakout/continuation that plays out later - see analyzeCandles for
      // why a bare latest-bar-only check misses exactly this (SPY,
      // 2026-07-14: crossed bullish at the open, broke the opening range 17
      // min later with MACD never having given back the signal line - zero
      // alerts fired all session because the cross and the breakout bar
      // differed). A calendar-day session boundary was tried first and
      // found to still miss this: IWM's cross on 2026-07-15 turned out to
      // have happened 3:40pm ET the PRIOR day (only 20 bars back), which a
      // "since today's open" reset can never see regardless of how far into
      // the current session it gets. A fixed trailing-bar count that rolls
      // forward continuously (no reset) catches both cases.
      const signal = analyzeCandles(closes, MACD_CURL_LOOKBACK_BARS, RSI_DIVERGENCE_LOOKBACK_BARS, HISTOGRAM_DECELERATION_BARS)

      if (signal) {
        const atrValues = calculateATR(candles.map(c => c.high), candles.map(c => c.low), closes, 14)
        const adxValues = calculateADX(candles.map(c => c.high), candles.map(c => c.low), closes, 14)
        perSymbolSignals.push({
          symbol,
          rsiDivergence: signal.rsiDivergence,
          macdCurl: signal.macdCurl,
          histogramDeceleration: signal.histogramDeceleration,
          entryPrice: signal.entryPrice,
          target50EMA: signal.target50EMA,
          atr: atrValues[atrValues.length - 1] ?? null,
          adx: adxValues[adxValues.length - 1]?.adx ?? null,
          candles
        })
      }
    }

    // Full confluence (TTTF/DTTF/STTF): RSI divergence + MACD curl agreeing.
    const signalResults = perSymbolSignals.filter(s => s.rsiDivergence && s.rsiDivergence === s.macdCurl)
    const triggeredIndices = signalResults.map(r => r.symbol)
    // A2 (Phase 2): TTTF/DTTF/STTF alerts are retired, but their detection
    // still runs - DIV below is suppressed on any run where full confluence
    // fires, and removing that would change which DIV alerts reach execution.
    const fullConfluenceFired = signalResults.length > 0

    const anyTtfAlertEnabled = SIGNALS.TTTF.enabled || SIGNALS.DTTF.enabled || SIGNALS.STTF.enabled
    const anyRetiredEnabled = anyTtfAlertEnabled || SIGNALS.IV.enabled || SIGNALS.ORB.enabled || SIGNALS.PBC.enabled || SIGNALS.REM.enabled
    const retired = anyRetiredEnabled ? await import('../../archive/server/retiredConfluenceSignals.js') : null
    const retiredCtx = { perSymbolSignals, signalResults, triggeredIndices, fullConfluenceFired, vixChangePct }
    const ttfFired = retired && anyTtfAlertEnabled && fullConfluenceFired ? await retired.runFullConfluenceAlert(retiredCtx) : null

    // DIV (Divergence, pre-confirmation): RSI divergence (now with the same
    // trailing-lookback grace MACD's curl already has) confirmed by histogram
    // DECELERATION rather than a confirmed MACD cross - catches a reversal at
    // the moment the divergence itself appears, instead of waiting the extra
    // several bars a real crossover can take to arrive (see
    // RSI_DIVERGENCE_LOOKBACK_BARS above for the live case this was built
    // for). Deliberately a SEPARATE, lower-confidence tier rather than folded
    // into TTTF/DTTF/STTF's own confidence - a real crossover is still
    // stronger evidence than deceleration alone, and "TTTF fired" should keep
    // meaning "a crossover actually happened," not "probably about to."
    // Reversal thesis like full confluence (not a continuation play like
    // IV/ORB), so it targets the raw 50 EMA the same way full confluence
    // does, not continuationTargetPrice. Not suppressed by IV/ORB firing in
    // the same run (or vice versa) - each tests independent conditions - but
    // still suppressed by full confluence itself, since a real crossover
    // already happening supersedes a "crossover coming soon" read on the
    // same move.
    let divFired: string | null = null

    if (!fullConfluenceFired) {
      for (const direction of ['bullish', 'bearish'] as const) {
        const divergent = perSymbolSignals.filter(s => s.rsiDivergence === direction && s.histogramDeceleration === direction)
        if (divergent.length < 1) continue

        const representative = divergent.find(s => s.symbol === 'SPY') || divergent[0]
        const divIndices = divergent.map(s => s.symbol)
        const entryTime = new Date()

        const dailyLevels = await getDailyLevels(representative.symbol)
        const patternMatch = detectCandlestickPattern(representative.candles)
        const openingRange = calculateOpeningRange(representative.candles)
        const orbDirection = detectORBBreakout(representative.candles, openingRange?.orh ?? null, openingRange?.orl ?? null)
        // Scales with index-count agreement same as every other tier here,
        // but pinned BELOW the matching full-confluence tier at every count
        // (0.80/0.65/0.50 vs TTTF/DTTF/STTF's 0.95/0.75/0.55) - less
        // confirmed evidence should never outscore more confirmed evidence
        // for the same index count.
        const baseConfidence = divIndices.length === 3 ? 0.80 : divIndices.length === 2 ? 0.65 : 0.50
        const confidence = applyConfidenceModifiers(baseConfidence, {
          direction,
          dailyEma50: dailyLevels?.dailyEma50 ?? null,
          dailyEma200: dailyLevels?.dailyEma200 ?? null,
          candlestickDirection: patternMatch?.direction ?? null,
          orbBreakoutDirection: orbDirection,
          vixChangePct,
          now: entryTime
        })

        const { data, error } = await supabase
          .from('day_trade_alerts')
          .insert({
            symbol: divIndices.join('/'),
            ttf_status: 'DIV',
            rsi_divergence: direction,
            macd_curl: direction,
            indices_triggered: divIndices,
            entry_price: representative.entryPrice,
            entry_time: entryTime,
            target_50ema: representative.target50EMA,
            confidence,
            stop_loss_price: stopLossFor(direction, representative.entryPrice, representative.atr),
            orb_breakout_direction: orbDirection,
            adx: representative.adx,
            timestamp: entryTime
          })
          .select()

        if (error) throw error

        if (data && data[0]) {
          await supabase.from('profit_targets').insert(
            divergent.map(s => {
              const milestones = deriveMilestonePrices(s.entryPrice, s.target50EMA)
              return {
                day_trade_alert_id: data[0].id,
                symbol: s.symbol,
                entry_price: s.entryPrice,
                entry_time: entryTime,
                target_50ema_price: s.target50EMA,
                stop_loss_price: stopLossFor(direction, s.entryPrice, s.atr),
                milestone_10_price: milestones.milestone10,
                milestone_20_price: milestones.milestone20,
                milestone_30_price: milestones.milestone30
              }
            })
          )

          divFired = direction

          if (confidence >= NOTIFICATION_CONFIDENCE_THRESHOLD) {
            await sendToTopic(
              ALERTS_TOPIC,
              `DIV Alert: ${divIndices.join('/')}`,
              `${direction === 'bullish' ? 'Bullish' : 'Bearish'} divergence, MACD turning but not yet crossed - ${representative.symbol} $${representative.entryPrice.toFixed(2)}`
            )
          }
        }
      }
    }

    // A5 shadow (Phase 2): the same DIV decision on CLOSED 5m bars only. Logged
    // to shadow_alerts and scored; never alerted, never traded. Runs after live
    // DIV and can't throw into it.
    const divClosedShadow = SHADOW.divClosedBar ? await recordDivClosedBarShadow(perSymbolSignals, vixChangePct, divFired) : null

    const ivFired = retired && SIGNALS.IV.enabled ? await retired.runIV(retiredCtx) : null
    const orbFired = retired && SIGNALS.ORB.enabled ? await retired.runORB(retiredCtx) : null
    const pbcFired = retired && SIGNALS.PBC.enabled ? await retired.runPBC(retiredCtx) : []
    const remFired = retired && SIGNALS.REM.enabled ? await retired.runREM(retiredCtx) : []

    res.status(200).json({ success: true, indicesTriggered: triggeredIndices, ttfFired, divFired, divClosedShadow, ivFired, orbFired, pbcFired, remFired })
  } catch (error) {
    console.error('Error in scan-confluence:', error)
    res.status(500).json({ error: String(error) })
  }
}
