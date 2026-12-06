// Retired intraday alert types (Phase 2, 2026-12-05): TTTF/DTTF/STTF alert
// output, IV, ORB, PBC, REM. Moved verbatim out of api/cron/scan-confluence.ts;
// scan-confluence imports this file only when a flag in
// server/signals/config.ts is switched back on. Phase 1 scores: see
// report_out/atr_rescore.md.
import { supabase } from '../../server/supabaseAdmin.js'
import { sendToTopic } from '../../server/firebase-notify.js'
import { ALERTS_TOPIC } from '../../api/register-token.js'
import { calculateSessionVWAP } from '../../shared/indicators/vwap.js'
import { deriveMilestonePrices } from '../../server/alertOutcomes.js'
import { getSupportResistanceLevels, getDailyLevels, calculateOpeningRange } from '../../server/supportResistance.js'
import { detectIVSignal } from './signalDetection.js'
import { detectCandlestickPattern } from '../../server/candlestickPatterns.js'
import { applyConfidenceModifiers } from '../../server/confidenceModifiers.js'
import { detectORBBreakout, filterORBCandidates, isDailyTrendAligned, orbBaseConfidence, continuationTargetPrice } from '../../server/orb.js'
import { detectPullbackConfluence } from './pullbackConfluence.js'
import { detectRemoraSetup } from './remora.js'
import { SIGNALS } from '../../server/signals/config.js'
import { PerSymbolSignal, stopLossFor, NOTIFICATION_CONFIDENCE_THRESHOLD } from '../../server/signals/confluenceCommon.js'

const CONFLUENCE_INDICES = ['SPY', 'QQQ', 'IWM']

// PBC (Pullback Confluence, 2026-08-11): deliberately gated at the DB-insert
// level, not just the notification level like every other type - this
// signal is meant to be rare/high-quality by design (3-5/day target), so
// sub-threshold near-misses aren't logged live at all. Every insert already
// implies score >= this, so it always notifies too.
const PBC_MIN_SCORE = 75

// REM (Remora, 2026-08-11): same rare/high-quality-by-design gating as PBC -
// insert only when score >= this, not "log everything, notify above
// threshold" like the cross-index confluence types.
const REM_MIN_SCORE = 75

export interface RetiredContext {
  perSymbolSignals: PerSymbolSignal[]
  signalResults: PerSymbolSignal[]
  triggeredIndices: string[]
  fullConfluenceFired: boolean
  vixChangePct: number | null
}

// TTTF/DTTF/STTF alert insert + push (detection itself stays live: A2).
export const runFullConfluenceAlert = async ({ perSymbolSignals, signalResults, triggeredIndices, vixChangePct }: RetiredContext): Promise<string | null> => {
  if (signalResults.length > 0) {
    const ttfStatus = triggeredIndices.length === 3 ? 'TTTF' : triggeredIndices.length === 2 ? 'DTTF' : 'STTF'
    if (!SIGNALS[ttfStatus].enabled) return null
    // Same confidence scale the user's original spec proposed for full confluence -
    // scales with how many indices agree, same idea as IV's index-count scaling.
    const baseConfidence = ttfStatus === 'TTTF' ? 0.95 : ttfStatus === 'DTTF' ? 0.75 : 0.55
    const representative = signalResults[0]
    const entryTime = new Date()

    // Layer in daily-trend alignment, same-bar candlestick confluence, and
    // session-timing quality on top of the tier-based base confidence.
    const dailyLevels = await getDailyLevels(representative.symbol)
    const patternMatch = detectCandlestickPattern(representative.candles)
    const openingRange = calculateOpeningRange(representative.candles)
    const orbDirection = detectORBBreakout(representative.candles, openingRange?.orh ?? null, openingRange?.orl ?? null)
    const confidence = applyConfidenceModifiers(baseConfidence, {
      direction: representative.rsiDivergence as 'bullish' | 'bearish',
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
        symbol: triggeredIndices.join('/'),
        ttf_status: ttfStatus,
        rsi_divergence: representative.rsiDivergence,
        macd_curl: representative.macdCurl,
        indices_triggered: triggeredIndices,
        entry_price: representative.entryPrice,
        entry_time: entryTime,
        target_50ema: representative.target50EMA,
        confidence,
        stop_loss_price: stopLossFor(representative.rsiDivergence as 'bullish' | 'bearish', representative.entryPrice, representative.atr),
        orb_breakout_direction: orbDirection,
        timestamp: entryTime
      })
      .select()

    if (error) throw error

    if (data && data[0]) {
      // One profit_targets row per triggered symbol, each with its own real
      // entry/target/milestones - not a single blended row for the whole alert.
      await supabase.from('profit_targets').insert(
        signalResults.map(r => {
          const milestones = deriveMilestonePrices(r.entryPrice, r.target50EMA)
          return {
            day_trade_alert_id: data[0].id,
            symbol: r.symbol,
            entry_price: r.entryPrice,
            entry_time: entryTime,
            target_50ema_price: r.target50EMA,
            stop_loss_price: stopLossFor(r.rsiDivergence as 'bullish' | 'bearish', r.entryPrice, r.atr),
            milestone_10_price: milestones.milestone10,
            milestone_20_price: milestones.milestone20,
            milestone_30_price: milestones.milestone30
          }
        })
      )

      if (confidence >= NOTIFICATION_CONFIDENCE_THRESHOLD) {
        const legLines = signalResults
          .map(r => `${r.symbol} $${r.entryPrice.toFixed(2)} -> $${r.target50EMA.toFixed(2)}`)
          .join(', ')

        await sendToTopic(
          ALERTS_TOPIC,
          `${ttfStatus} Alert: ${triggeredIndices.join('/')}`,
          `${representative.rsiDivergence === 'bullish' ? 'Bullish' : 'Bearish'} reversal - ${legLines}`
        )
      }
      return ttfStatus
    }
  }
  return null
}

export const runIV = async ({ perSymbolSignals, fullConfluenceFired, vixChangePct }: RetiredContext): Promise<string | null> => {
  // IV (Intraday Reversal): earlier momentum-only signal - MACD curl + support/
  // resistance confluence, no RSI divergence required. Suppressed in a run where
  // full confluence just fired for the same move, since IV is meant to be the
  // EARLIER signal (an earlier cron run), not a concurrent duplicate of the full one.
  let ivFired: string | null = null

  if (!fullConfluenceFired) {
    for (const direction of ['bullish', 'bearish'] as const) {
      const directional = perSymbolSignals.filter(s => s.macdCurl === direction)
      if (directional.length < 2) continue

      const representative = directional.find(s => s.symbol === 'SPY') || directional[0]
      const levels = await getSupportResistanceLevels(representative.symbol, representative.candles)
      const ivResult = detectIVSignal(direction, representative.entryPrice, levels, directional.map(s => s.symbol), representative.candles)

      if (!ivResult) continue

      const ivIndices = directional.map(s => s.symbol)
      const entryTime = new Date()

      // Same three modifiers as the full-confluence path - daily trend, same-bar
      // candlestick confluence, and session-timing quality on top of IV's own
      // S/R-tier and index-count base confidence.
      const patternMatch = detectCandlestickPattern(representative.candles)
      const orbDirection = detectORBBreakout(representative.candles, levels.orh, levels.orl)
      const confidence = applyConfidenceModifiers(ivResult.confidence, {
        direction,
        dailyEma50: levels.dailyEma50,
        dailyEma200: levels.dailyEma200,
        candlestickDirection: patternMatch?.direction ?? null,
        orbBreakoutDirection: orbDirection,
        vixChangePct,
        now: entryTime
      })

      // IV's thesis is "reject off this level and continue," not reversion
      // to the 50 EMA (which the field name misleadingly suggests) - see
      // continuationTargetPrice's comment for why the raw 50 EMA broke
      // both stop-hit detection and (formerly) the shares-model's
      // scale-out orders, found live 2026-07-15 on 72 of that day's 99 IV
      // legs.
      const representativeStop = stopLossFor(direction, representative.entryPrice, representative.atr)

      const { data, error } = await supabase
        .from('day_trade_alerts')
        .insert({
          symbol: ivIndices.join('/'),
          ttf_status: 'IV',
          rsi_divergence: null,
          macd_curl: direction,
          indices_triggered: ivIndices,
          entry_price: representative.entryPrice,
          entry_time: entryTime,
          target_50ema: continuationTargetPrice(direction, representative.entryPrice, representativeStop),
          confluence_type: ivResult.confluenceType,
          confluence_level: ivResult.confluenceLevel,
          confidence,
          pdh: levels.pdh,
          pdl: levels.pdl,
          pdc: levels.pdc,
          orh: levels.orh,
          orl: levels.orl,
          gap_up: levels.gapUp,
          gap_down: levels.gapDown,
          stop_loss_price: representativeStop,
          orb_breakout_direction: orbDirection,
          timestamp: entryTime
        })
        .select()

      if (error) throw error

      if (data && data[0]) {
        await supabase.from('profit_targets').insert(
          directional.map(s => {
            const legStop = stopLossFor(direction, s.entryPrice, s.atr)
            const legTarget = continuationTargetPrice(direction, s.entryPrice, legStop)
            const milestones = deriveMilestonePrices(s.entryPrice, legTarget)
            return {
              day_trade_alert_id: data[0].id,
              symbol: s.symbol,
              entry_price: s.entryPrice,
              entry_time: entryTime,
              target_50ema_price: legTarget,
              stop_loss_price: legStop,
              milestone_10_price: milestones.milestone10,
              milestone_20_price: milestones.milestone20,
              milestone_30_price: milestones.milestone30
            }
          })
        )

        ivFired = direction

        if (confidence >= NOTIFICATION_CONFIDENCE_THRESHOLD) {
          await sendToTopic(
            ALERTS_TOPIC,
            `IV Alert: ${ivIndices.join('/')}`,
            `${direction === 'bullish' ? 'Bullish' : 'Bearish'} momentum - ${ivResult.confluenceType} at $${ivResult.confluenceLevel.toFixed(2)}`
          )
        }
      }
    }
  }
  return ivFired
}

export const runORB = async ({ perSymbolSignals, fullConfluenceFired, vixChangePct }: RetiredContext): Promise<string | null> => {
  // ORB (Opening Range Breakout): standalone continuation strategy, hard-gated
  // on daily trend alignment - "especially on supertrend days" made concrete as
  // a requirement to fire, not just a soft confidence modifier. Same suppression
  // as IV (skipped if full confluence already fired this run for the same move).
  // IV and ORB are independent of each other - both can fire in the same run,
  // since they test near-mutually-exclusive conditions (IV wants price NEAR a
  // level, ORB wants price already CLOSED beyond the opening range).
  let orbFired: string | null = null

  if (!fullConfluenceFired) {
    for (const direction of ['bullish', 'bearish'] as const) {
      const qualifyingSymbols = filterORBCandidates(perSymbolSignals, direction)
      if (qualifyingSymbols.length < 1) continue

      const candidates = perSymbolSignals.filter(s => qualifyingSymbols.includes(s.symbol))
      const representative = candidates.find(s => s.symbol === 'SPY') || candidates[0]
      const dailyLevels = await getDailyLevels(representative.symbol)

      if (!isDailyTrendAligned(direction, dailyLevels?.dailyEma50 ?? null, dailyLevels?.dailyEma200 ?? null)) continue

      const openingRange = calculateOpeningRange(representative.candles)
      const entryTime = new Date()

      // Trend and ORB-direction are deliberately NOT passed here - trend
      // alignment is already a hard requirement to reach this point, and
      // re-applying the ORB modifier to the ORB signal itself would just be
      // circular multiplication by a constant, not real information. VIX IS
      // passed - unlike those two, it isn't derived from ORB's own detection
      // logic, so it's real independent information here too.
      const patternMatch = detectCandlestickPattern(representative.candles)
      const confidence = applyConfidenceModifiers(orbBaseConfidence(qualifyingSymbols.length), {
        direction,
        dailyEma50: null,
        dailyEma200: null,
        candlestickDirection: patternMatch?.direction ?? null,
        orbBreakoutDirection: null,
        vixChangePct,
        now: entryTime
      })

      const representativeStop = stopLossFor(direction, representative.entryPrice, representative.atr)

      const { data, error } = await supabase
        .from('day_trade_alerts')
        .insert({
          symbol: qualifyingSymbols.join('/'),
          ttf_status: 'ORB',
          rsi_divergence: null,
          macd_curl: direction,
          indices_triggered: qualifyingSymbols,
          entry_price: representative.entryPrice,
          entry_time: entryTime,
          target_50ema: continuationTargetPrice(direction, representative.entryPrice, representativeStop),
          confidence,
          orh: openingRange?.orh ?? null,
          orl: openingRange?.orl ?? null,
          stop_loss_price: representativeStop,
          orb_breakout_direction: direction,
          timestamp: entryTime
        })
        .select()

      if (error) throw error

      if (data && data[0]) {
        await supabase.from('profit_targets').insert(
          candidates.map(s => {
            const legStop = stopLossFor(direction, s.entryPrice, s.atr)
            const legTarget = continuationTargetPrice(direction, s.entryPrice, legStop)
            const milestones = deriveMilestonePrices(s.entryPrice, legTarget)
            return {
              day_trade_alert_id: data[0].id,
              symbol: s.symbol,
              entry_price: s.entryPrice,
              entry_time: entryTime,
              target_50ema_price: legTarget,
              stop_loss_price: legStop,
              milestone_10_price: milestones.milestone10,
              milestone_20_price: milestones.milestone20,
              milestone_30_price: milestones.milestone30
            }
          })
        )

        orbFired = direction

        if (confidence >= NOTIFICATION_CONFIDENCE_THRESHOLD) {
          await sendToTopic(
            ALERTS_TOPIC,
            `ORB Alert: ${qualifyingSymbols.join('/')}`,
            `${direction === 'bullish' ? 'Bullish' : 'Bearish'} breakout continuation beyond the opening range`
          )
        }
      }
    }
  }
  return orbFired
}

export const runPBC = async ({ perSymbolSignals }: RetiredContext): Promise<string[]> => {
  // PBC (Pullback Confluence): alert-only, single-symbol structural setup -
  // unlike TTTF/DIV/IV/ORB's cross-index confluence thesis, each symbol's
  // pullback is its own independent setup, so each qualifying symbol gets
  // its own alert row rather than being batched into a joint SPY/QQQ-style
  // alert. Never suppressed by full confluence or the other types firing
  // this run (independent condition, same as DIV/IV/ORB's mutual
  // independence). Permanently excluded from real trading via
  // DISABLED_SIGNAL_TYPES in execute-alerts.ts - by design, not "until
  // validated."
  const pbcFired: string[] = []

  for (const symbol of CONFLUENCE_INDICES) {
    const symbolSignal = perSymbolSignals.find(s => s.symbol === symbol)
    if (!symbolSignal) continue

    const dailyLevels = await getDailyLevels(symbol)
    const pbcVwap = calculateSessionVWAP(symbolSignal.candles)

    for (const direction of ['bullish', 'bearish'] as const) {
      const pbc = detectPullbackConfluence(symbolSignal.candles, direction, dailyLevels?.dailyEma50 ?? null, dailyLevels?.dailyEma200 ?? null, pbcVwap)
      if (!pbc || pbc.score < PBC_MIN_SCORE) continue

      const entryTime = new Date()
      const confidence = pbc.score / 100
      const milestones = deriveMilestonePrices(pbc.entryPrice, pbc.target)

      const { data, error } = await supabase
        .from('day_trade_alerts')
        .insert({
          symbol,
          ttf_status: 'PBC',
          rsi_divergence: null,
          macd_curl: direction,
          indices_triggered: [symbol],
          entry_price: pbc.entryPrice,
          entry_time: entryTime,
          target_50ema: pbc.target,
          stop_loss_price: pbc.stopLoss,
          confidence,
          timestamp: entryTime
        })
        .select()

      if (error) throw error

      if (data && data[0]) {
        await supabase.from('profit_targets').insert({
          day_trade_alert_id: data[0].id,
          symbol,
          entry_price: pbc.entryPrice,
          entry_time: entryTime,
          target_50ema_price: pbc.target,
          stop_loss_price: pbc.stopLoss,
          milestone_10_price: milestones.milestone10,
          milestone_20_price: milestones.milestone20,
          milestone_30_price: milestones.milestone30
        })

        pbcFired.push(symbol)

        await sendToTopic(
          ALERTS_TOPIC,
          `Pullback Confluence: ${symbol}`,
          `${direction === 'bullish' ? 'Bullish' : 'Bearish'} pullback bounce, score ${pbc.score}/100 - entry $${pbc.entryPrice.toFixed(2)}, stop $${pbc.stopLoss.toFixed(2)}`
        )
      }
    }
  }
  return pbcFired
}

export const runREM = async ({ perSymbolSignals }: RetiredContext): Promise<string[]> => {
  // REM (Remora): alert-only, single-symbol contrarian false-breakout/
  // bounce setup - same independence/permanent-DISABLED_SIGNAL_TYPES
  // posture as PBC above, see that block's comment for the reasoning.
  const remFired: string[] = []

  for (const symbol of CONFLUENCE_INDICES) {
    const symbolSignal = perSymbolSignals.find(s => s.symbol === symbol)
    if (!symbolSignal) continue

    const remVwap = calculateSessionVWAP(symbolSignal.candles)

    for (const direction of ['bullish', 'bearish'] as const) {
      const rem = detectRemoraSetup(symbolSignal.candles, direction, remVwap)
      if (!rem || rem.score < REM_MIN_SCORE) continue

      const entryTime = new Date()
      const confidence = rem.score / 100
      const milestones = deriveMilestonePrices(rem.entryPrice, rem.target)

      const { data, error } = await supabase
        .from('day_trade_alerts')
        .insert({
          symbol,
          ttf_status: 'REM',
          rsi_divergence: null,
          macd_curl: direction,
          indices_triggered: [symbol],
          entry_price: rem.entryPrice,
          entry_time: entryTime,
          target_50ema: rem.target,
          stop_loss_price: rem.stopLoss,
          confidence,
          timestamp: entryTime
        })
        .select()

      if (error) throw error

      if (data && data[0]) {
        await supabase.from('profit_targets').insert({
          day_trade_alert_id: data[0].id,
          symbol,
          entry_price: rem.entryPrice,
          entry_time: entryTime,
          target_50ema_price: rem.target,
          stop_loss_price: rem.stopLoss,
          milestone_10_price: milestones.milestone10,
          milestone_20_price: milestones.milestone20,
          milestone_30_price: milestones.milestone30
        })

        remFired.push(symbol)

        await sendToTopic(
          ALERTS_TOPIC,
          `Remora Entry: ${symbol}`,
          `${direction === 'bullish' ? 'Bullish' : 'Bearish'} false-breakout bounce off $${rem.resistanceLevel.toFixed(2)}, score ${rem.score}/100 - entry $${rem.entryPrice.toFixed(2)}, stop $${rem.stopLoss.toFixed(2)}`
        )
      }
    }
  }
  return remFired
}
