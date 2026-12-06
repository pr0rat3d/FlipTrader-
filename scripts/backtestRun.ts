// Signal-level backtest: replays historical SPY/QQQ/IWM 5-min bars through
// the EXACT same detection code the live bot uses (analyzeCandles,
// detectIVSignal, ORB, DIV, applyConfidenceModifiers), walking forward bar-
// by-bar so nothing sees future data, and scores each fired signal against
// the underlying's own target/stop the same way profit_targets already
// does live (applyPriceSample/checkExpiry, reused unchanged).
//
// Phase 1 (signal-level, `legs`) answers "does this entry/exit logic have a
// directional edge on the underlying" - ungated, every fired signal gets
// its own row regardless of whether the real bot would ever have traded it.
//
// Phase 2 (2026-07-16, `executedPositions`) replays the REAL entry gates
// from execute-alerts.ts (min_confidence, IV's 30-min gate, same-symbol
// dedup, the momentum-reset gate with ORB's high-confidence exemption, the
// opposing-signal close-all, the force-close cutoff) against a single
// shared, evolving simulated account - not independent per-signal capital.
// This is what answers "how many trades would the real gated system
// actually have taken, and what would it have made." Option premium P&L
// is a Black-Scholes MODEL, not real historical options data (unaffordable
// without the $99/mo Alpaca Algo Trader Plus plan - see
// server/backtest/blackScholes.ts's header). Read Phase 2 numbers as "does
// this look directionally profitable, and roughly how many trades," not
// "this is the exact dollar amount the bot would have made" - real
// execution/slippage/liquidity effects aren't captured by either phase.
//
// UPDATE 2026-10-27: --real-options replaces the model with REAL historical
// 0DTE option trade prices (server/backtest/realOptionPremiums.ts) - free on
// this account's plan after all. The model badly overpriced morning 0DTE
// premiums (e.g. $6.93 modeled vs $2.60 real for an ATM QQQ call at 09:40),
// so prefer --real-options for any dollar figure.
//
// One live gate this backtest can't meaningfully replay: the 5-minute
// staleness cutoff on unclaimed profit_targets legs. That gate exists
// because live execution polls asynchronously, so a signal can sit
// unclaimed in a backlog for a while before something frees it up to
// execute. This backtest acts on every signal the instant it fires (no
// polling delay), so there's no backlog for a leg to go stale in - the
// gate has nothing to do here by construction, not because it was skipped.
//
// Deliberately evaluates EVERY 5-min bar, unlike live's scan-confluence.ts
// (which throttles to every 3rd minute outside prime time purely to stay
// under Twelve Data's credit budget - a data-cost compromise, not part of
// the strategy's actual logic). More signal density here means better
// statistics for the same historical window.
//
// Usage: npm run backtest -- --days 90
//        npm run backtest -- --start 2026-04-01 --end 2026-07-15

// NOTE: env vars (.env.local) must already be loaded into process.env
// BEFORE this module is imported - see scripts/backtest.ts, the thin
// bootstrap entry point. ES module imports are hoisted and execute before
// this file's own top-level code runs, so loading env vars here (after the
// imports below) would be too late for supabaseAdmin.ts's top-level
// credential check (imported transitively via server/supportResistance.ts).
import { mkdirSync, writeFileSync } from 'fs'
import { Candle } from '../server/twelvedata.js'
import { fetchIntradayHistory, fetchDailyHistory } from '../server/backtest/fetchHistory.js'
import { dailyLevelsAsOf, openingRangeFor, supportResistanceLevelsAsOf, sessionVWAPFor } from '../server/backtest/replayHelpers.js'
import { analyzeCandles } from '../server/indicators.js'
import { calculateATR, calculateMACD, calculateRSI, calculateADX } from '../shared/indicators/core.js'
import { detectIVSignal } from '../archive/server/signalDetection.js'
import { scoreEmaBreakout, EmaBreakoutResult } from '../archive/server/emaBreakout.js'
import { detectPullbackConfluence } from '../archive/server/pullbackConfluence.js'
import { detectRemoraSetup } from '../archive/server/remora.js'
import { detectCciReset } from '../archive/server/cciReset.js'
import { detectCandlestickPattern } from '../server/candlestickPatterns.js'
import { applyConfidenceModifiers } from '../server/confidenceModifiers.js'
import { detectORBBreakout, filterORBCandidates, isDailyTrendAligned, isIntradayVwapAligned, orbBaseConfidence, continuationTargetPrice } from '../server/orb.js'
import { deriveMilestonePrices, applyPriceSample, checkExpiry, ProfitTargetRow } from '../server/alertOutcomes.js'
import { nyDateKey } from '../server/marketHours.js'
import { openPosition, checkPositionAtBar, priceEntry, closeOpposing, closePositionAt, SimPosition, SimulatedFill, useRealPremiums } from '../server/backtest/optionPnlSimulator.js'
import { RealPremiumSource } from '../server/backtest/realOptionPremiums.js'
import {
  MARKET_OPEN_MINUTES_ET, IV_ELIGIBLE_AFTER_MINUTES, FORCE_CLOSE_HOUR_ET, FORCE_CLOSE_MINUTE_ET, TierSpec,
  RUNNER_TIER_NUMBER, RUNNER_TARGET_PCT, RISK_PCT_MULTIPLIER_BY_TYPE, DEFAULT_RISK_PCT_MULTIPLIER
} from '../server/execution/optionPositionSizing.js'
import { nyMinutesSinceMidnight } from '../server/rvol.js'

const SYMBOLS = ['SPY', 'QQQ', 'IWM'] as const
type Symbol = typeof SYMBOLS[number]

const MACD_CURL_LOOKBACK_BARS = 30
const RSI_DIVERGENCE_LOOKBACK_BARS = 5
const HISTOGRAM_DECELERATION_BARS = 3
const ATR_STOP_MULTIPLIER = 1.5
const ROLLING_WINDOW_BARS = 300 // matches live's getIntradayCandles(symbol, 300) default
const VOL_WINDOW_BARS = 30 // trailing bars used for the realized-vol proxy at entry

// Multi-timeframe RSI confirmation (2026-07-23, opt-in via --mtf-rsi-
// modifier) - see confidenceModifiers.ts's header comment for why. Resamples
// the SAME 5-min bars already being fetched (no extra data cost, live or
// backtest) into synthetic ~1hr buckets, one close per 12 bars, rather than
// fetching a real higher-timeframe series.
const HTF_BAR_SIZE_BARS = 12
const HTF_RSI_PERIOD = 14

// RSI as of `uptoIndex` (inclusive) on a resampled higher timeframe - no
// lookahead, only ever reads candles[0..uptoIndex]. The still-forming
// current bucket's latest 5-min close is appended as its live reading
// (mirrors TradingView's request.security repainting on the current bar
// rather than waiting for it to close - the email's indicator does the
// same). Returns null until there's enough resampled history for a real
// RSI reading.
const higherTimeframeRsiAt = (candles: Candle[], uptoIndex: number): number | null => {
  const completedBuckets = Math.floor((uptoIndex + 1) / HTF_BAR_SIZE_BARS)
  const htfCloses: number[] = []
  for (let b = 0; b < completedBuckets; b++) {
    htfCloses.push(candles[b * HTF_BAR_SIZE_BARS + HTF_BAR_SIZE_BARS - 1].close)
  }
  const remainder = (uptoIndex + 1) % HTF_BAR_SIZE_BARS
  if (remainder > 0) htfCloses.push(candles[uptoIndex].close)
  if (htfCloses.length <= HTF_RSI_PERIOD) return null
  const rsiSeries = calculateRSI(htfCloses, HTF_RSI_PERIOD)
  return rsiSeries.length > 0 ? rsiSeries[rsiSeries.length - 1] : null
}

// ADXC prototype (2026-07-24, opt-in via --adxc-min-adx) - "puts and chill"
// idea from the 07-23 incident: instead of just gating DIV's reversal calls
// off on a trend day, actually trade the trend itself. NOT wired into
// server/indicators.ts or any live cron - this is backtest-only until/unless
// it shows a real edge, same discipline ORB was held to (a continuation idea
// that "felt obviously right" after one dramatic day was tested twice and
// rejected both times - see project memory - so this needs the same real
// backtest scrutiny, not a pass just because today made it feel intuitive).
//
// Two loosening attempts were tried and REVERTED - both made results worse,
// not better, and each progressively so:
//   1. Histogram same-side + ADX-non-declining (instead of strict 3-bar
//      growth): entries went 2-19 -> 10-26, P&L went from +$285/+$665 down
//      to a range spanning -$334 to +$344 - bigger sample, but net effect
//      roughly breakeven, no longer a clear edge.
//   2. Fresh-extreme proximity tolerance (0.2%, then a 4-bar recency check
//      instead of the exact-tick requirement): entries flooded to 74-98,
//      P&L went sharply negative (-$2,716 to -$4,142), wiping the
//      simulated account near $0 and choking DTTF/DIV via the shared
//      capital pool (a new insufficient_buying_power skip reason appeared).
// Reverted back to the original strict version below - the escalating
// damage from each loosening is itself evidence the strict conditions were
// doing real, necessary filtering work, not just adding friction. Rare-and-
// clean beats frequent-and-bad. Still only a handful of entries per 90 days
// (n=2-19) - promising, not validated; needs more live/backtest data before
// this is remotely ready to consider shipping.
const HISTOGRAM_EXPANSION_BARS = 3
const detectHistogramExpansion = (macdData: { histogram?: number }[], bars: number): 'bullish' | 'bearish' | null => {
  if (macdData.length < bars) return null
  const recent = macdData.slice(-bars).map(m => m.histogram)
  if (recent.some(h => h === undefined)) return null
  const values = recent as number[]
  if (values.every(v => v > 0) && values.every((v, i) => i === 0 || v > values[i - 1])) return 'bullish'
  if (values.every(v => v < 0) && values.every((v, i) => i === 0 || v < values[i - 1])) return 'bearish'
  return null
}

// Fresh session extreme, same direction as the move - confirms this is an
// ACTIVE continuation (price still pushing to new ground), not a stalled
// trend that ADX just hasn't caught up to yet.
const isFreshSessionExtreme = (direction: 'bullish' | 'bearish', price: number, sessionCandles: Candle[]): boolean => {
  if (sessionCandles.length === 0) return false
  return direction === 'bullish'
    ? price >= Math.max(...sessionCandles.map(c => c.high))
    : price <= Math.min(...sessionCandles.map(c => c.low))
}

// Entry-gate constants mirroring execute-alerts.ts's current live values
// (2026-07-16) - kept here rather than imported, since execute-alerts.ts is
// a Vercel API handler, not a library module meant to be imported from a
// script. Re-check these against execution_settings/execute-alerts.ts if
// they're ever retuned live, since nothing enforces they stay in sync.
const ORB_HIGH_CONFIDENCE_CONTINUATION_THRESHOLD = 0.85

// Per-type confidence floors mirroring execute-alerts.ts's
// MIN_CONFIDENCE_BY_TYPE (2026-07-16, revised after fixing the
// filterORBCandidates bug - see orb.ts). ORB lowest (best performer once
// actually working), TTF-family in the middle (its extra RSI-divergence
// requirement already filters better than IV's mechanism does), IV highest
// (worst performer at high volume in every variant run). DIV falls back to
// the global default - no backtest history to tune it by yet.
const GLOBAL_MIN_CONFIDENCE = 0.65
const MIN_CONFIDENCE_BY_TYPE: Record<string, number> = {
  ORB: 0.60,
  TTTF: 0.65,
  DTTF: 0.65,
  STTF: 0.65,
  IV: 0.80
}

// Single shared, evolving simulated account - NOT independent per-signal
// capital (that was the first Phase 2 draft's known gap). Every position
// draws from and returns capital to this same pool, the same way a real
// account's buying power actually works. Starting scale matches the live
// account's current rough size/settings (2026-07-16) so the sizing math
// uses real numbers, not arbitrary ones. MARGIN_MULTIPLIER mirrors the
// live account's ~2x margin configuration.
const SIM_STARTING_EQUITY = 2000
const MARGIN_MULTIPLIER = 2
const SIM_RISK_PCT = 0.10
// Phase 1b (2026-08-23): trading the UNDERLYING directly instead of a
// decaying option contract - same $ risked per trade (SIM_RISK_PCT of
// SIM_STARTING_EQUITY, matching the options sim's own capital-at-risk
// convention) but no theta/premium/Black-Scholes model at all, just
// shares sized so the stop distance costs exactly this many dollars. Flat/
// non-compounding and ungated (like Phase 1 itself, not portfolio-aware
// like Phase 2) - built to answer one specific question: is the CCI
// prototype's -$1,998/90-day options result actually the underlying's
// price edge, or an artifact of decaying 0DTE-style option premium eating
// a real (if modest) price-mean-reversion edge.
const SHARE_MODE_RISK_DOLLARS = SIM_STARTING_EQUITY * SIM_RISK_PCT
// Was 500, mirroring the live execution_settings.min_account_equity value -
// found live 2026-07-17 the SAME catch-22 exists at the lower bound: the
// corrected (unlimited-ceiling) baseline still crossed below $500 on
// 2026-06-16 after a brutal losing stretch and went completely silent for
// the last month of the 90-day window, with no way to recover without a
// trade it could no longer place. A hard floor with no recovery path isn't
// a risk control, it's a dead end - the daily-loss circuit breaker (see
// dailyLossLimitPct below) is the intentional, recoverable version of this
// same protection. Dropped to a nominal $1 sanity check (rejects truly
// nonsensical/negative equity, not a real barrier in practice), matching
// the live value.
const SIM_MIN_EQUITY = 1
// Was 5000, mirroring the live execution_settings.max_account_equity value -
// found live 2026-07-17 that computeContractCount's upper-band check has no
// recovery mechanism: once equity crosses the ceiling, EVERY future entry
// gets rejected as 'equity_out_of_band' forever (equity can't come back down
// without trades, and trades can't happen without equity coming back down).
// Confirmed in a real 90-day backtest: the baseline run crossed $5000 on
// 2026-05-11 and went completely silent for the remaining ~2 months of the
// window - every "positive" backtest result up to this point was actually
// "made enough to hit the ceiling by some date, then sat idle," not a true
// 90-day read. Raised to effectively unlimited live and here, matching.
const SIM_MAX_EQUITY = 100_000_000

const stopLossFor = (direction: 'bullish' | 'bearish', entryPrice: number, atr: number | null): number | null => {
  if (atr === null) return null
  return direction === 'bullish' ? entryPrice - ATR_STOP_MULTIPLIER * atr : entryPrice + ATR_STOP_MULTIPLIER * atr
}

interface BacktestLeg extends ProfitTargetRow {
  id: number
  ttfStatus: string
  symbol: Symbol
  direction: 'bullish' | 'bearish'
  confidence: number
  entryTimeIso: string
  status: 'open' | 'target_hit' | 'stopped_out' | 'expired'
}

interface PerSymbolBar {
  symbol: Symbol
  rsiDivergence: string | null
  macdCurl: string | null
  histogramDeceleration: string | null
  entryPrice: number
  target50EMA: number
  atr: number | null
  adx: number | null
  // ADX's own directional components (+DI vs -DI) - which side of the trend
  // is actually dominant, distinct from adx (which is strength only,
  // direction-agnostic). Prototype-only (2026-07-24, --adxc-min-adx).
  adxDirection: 'bullish' | 'bearish' | null
  // Mirror image of histogramDeceleration - the histogram magnitude GROWING
  // over the last few bars in one direction (strengthening momentum) rather
  // than shrinking toward zero (DIV's anticipated-reversal thesis).
  // Prototype-only (2026-07-24, --adxc-min-adx).
  histogramExpansion: 'bullish' | 'bearish' | null
  // Full rolling window (crosses session boundaries), NOT sessionCandlesSoFar -
  // PBC's swing-extreme lookback needs the same continuously-rolling window
  // MACD_CURL_LOOKBACK_BARS already established the reasoning for (a session-
  // reset lookback misses structure from late in the prior session, found
  // live 2026-07-15). Prototype-only (2026-08-11, --pbc-min-score).
  window: Candle[]
  sessionCandlesSoFar: Candle[]
  globalIndex: number
  // Three-part deterministic EMA9/21 breakout score - see server/emaBreakout.ts.
  // Prototype-only (2026-08-10, --emab-min-score), computed unconditionally
  // (cheap, pure math) so the EMAB filter section below can just read it.
  emaBreakoutScore: EmaBreakoutResult | null
}

// Fixed-percentage exit ladder, no runner - sells exactly 1 contract per
// 10% increment, scaled by contract count, fully exiting the position by
// the last tier every time. Tests the hypothesis (proposed 2026-07-16,
// after the live tier plan + a 75% IV confidence floor STILL produced a
// losing 90-day backtest) that giving up the open-ended +100% runner for
// guaranteed, earlier, more frequent profit-taking produces a more
// consistently profitable - if lower-ceiling - result. NOT live - a
// backtest-only variant, opt-in via --tier-plan fixed-ladder, compared
// against the real live plan (tierPlanFor) over the same window.
const FIXED_LADDER_PCTS: Record<number, number[]> = {
  2: [0.10, 0.20],
  3: [0.10, 0.20, 0.30],
  4: [0.10, 0.20, 0.30, 0.40],
  5: [0.10, 0.20, 0.30, 0.40, 0.50]
}
const fixedLadderNoRunnerTierPlan = (contracts: number): TierSpec[] =>
  (FIXED_LADDER_PCTS[contracts] ?? []).map((targetPct, i) => ({ tierNumber: i + 1, isRunner: false, targetPct }))

// Hybrid plan proposed 2026-07-16: no runner at 2/3/4 contracts (full fixed
// exit, same spirit as fixed-ladder above but with a steeper final step -
// 2 contracts skips straight to 25% instead of 20%), but 5 contracts keeps
// a real runner as the last piece (+100% target / +50% post-3pm lock,
// unchanged mechanics) rather than going fully fixed like fixed-ladder's
// 5-contract plan does. NOT live - opt-in via --tier-plan hybrid-runner5.
const HYBRID_RUNNER5_PCTS: Record<number, number[]> = {
  2: [0.15, 0.25],
  3: [0.10, 0.20, 0.30],
  4: [0.10, 0.20, 0.30, 0.40],
  5: [0.10, 0.20, 0.30, 0.40]
}
const hybridRunner5TierPlan = (contracts: number): TierSpec[] => {
  const pcts = HYBRID_RUNNER5_PCTS[contracts] ?? []
  const fixed = pcts.map((targetPct, i) => ({ tierNumber: i + 1, isRunner: false, targetPct }))
  return contracts === 5 ? [...fixed, { tierNumber: RUNNER_TIER_NUMBER, isRunner: true, targetPct: RUNNER_TARGET_PCT }] : fixed
}

// "Scalper" plan proposed 2026-07-16, after live's tier-fill mechanism moved
// to resting broker-side limit orders (each tier gets its own real order at
// entry - see execute-alerts.ts/monitor-executions.ts) but SPY/QQQ calls
// still ran up well past their old 10/20/30% tiers and reversed all the way
// into the hard stop, netting a loss on trades that were profitable
// mid-flight. Hypothesis: much tighter, closer-together tiers (5-point
// steps instead of 10) bank real profit sooner and more often, treating
// this like a scalper's market rather than a swing/runner one. No runner at
// any contract count - always fully exits by the last tier, same spirit as
// fixed-ladder above. NOT live - opt-in via --tier-plan scalper.
const SCALPER_LADDER_PCTS: Record<number, number[]> = {
  2: [0.10, 0.15],
  3: [0.10, 0.15, 0.20],
  4: [0.10, 0.15, 0.20, 0.25],
  5: [0.10, 0.15, 0.20, 0.25, 0.30]
}
const scalperLadderTierPlan = (contracts: number): TierSpec[] =>
  (SCALPER_LADDER_PCTS[contracts] ?? []).map((targetPct, i) => ({ tierNumber: i + 1, isRunner: false, targetPct }))

// Scalper ladder with the last contract turned into a runner at 3+ contracts
// (proposed 2026-10-26). The 10-23 live DIV trade (SPY/IWM 0DTE calls, 2
// contracts each) fully exited at ~+20% within 2 min, then the contracts ran
// to +55%/+90% within 10 min. 2 contracts stays fully scalper (a runner
// there would be half the position); 3/4/5 sell their first 2/3/4 contracts
// on the live 10/15/20/25% steps and hold the last one as the live-mechanics
// runner (+100% target, +50% post-3pm lock, breakeven ratchet). NOT live -
// opt-in via --tier-plan scalper-runner3.
const scalperRunner3TierPlan = (contracts: number): TierSpec[] => {
  const pcts = SCALPER_LADDER_PCTS[contracts] ?? []
  if (contracts < 3) return scalperLadderTierPlan(contracts)
  const fixed = pcts.slice(0, -1).map((targetPct, i) => ({ tierNumber: i + 1, isRunner: false, targetPct }))
  return [...fixed, { tierNumber: RUNNER_TIER_NUMBER, isRunner: true, targetPct: RUNNER_TARGET_PCT }]
}

const parseArgs = () => {
  const args = process.argv.slice(2)
  const get = (flag: string): string | undefined => {
    const i = args.indexOf(flag)
    return i >= 0 ? args[i + 1] : undefined
  }
  const days = get('--days')
  const end = get('--end') ?? new Date().toISOString().slice(0, 10)
  const start = get('--start') ?? (() => {
    const d = new Date(end)
    d.setDate(d.getDate() - parseInt(days ?? '90', 10))
    return d.toISOString().slice(0, 10)
  })()
  const hardStopPct = get('--hard-stop-pct')
  const tierPlanArg = get('--tier-plan') // 'live' (default), 'fixed-ladder', 'hybrid-runner5', 'scalper', or 'scalper-runner3'
  const maxDailyEntries = get('--max-daily-entries')
  const chopStart = get('--chop-start') // "HH:MM" ET, e.g. "10:00"
  const chopEnd = get('--chop-end')
  const orbIntradayVwapGate = args.includes('--orb-intraday-vwap-gate')
  const orbStopPct = get('--orb-stop-pct') // e.g. "0.25" - wider stop for ORB only, everything else keeps the flat hard-stop-pct
  const maxDailyCapital = get('--max-daily-capital') // dollars, e.g. "2000" - replaces max-daily-entries entirely when set
  const dailyLossLimit = get('--daily-loss-limit-pct') // e.g. "0.15" - pause new entries once today's realized loss hits this fraction of the day's starting equity
  const orbMinConfidence = get('--orb-min-confidence') // e.g. "0.75" - overrides ORB's 0.60 floor specifically, everything else unchanged
  const divMinConfidence = get('--div-min-confidence') // e.g. "0.55" - overrides DIV's fallback-to-global 0.65 floor specifically, everything else unchanged
  const quietOpenUntil = get('--quiet-open-until') // "HH:MM" ET, e.g. "10:30" - blocks new IV/ORB entries before this time, everything else unchanged
  const quarterHourDiscount = get('--quarter-hour-confidence-discount') // e.g. "0.05" - lowers min confidence by this much for entries firing exactly on :00/:30, ALL types
  const orbQuarterHourDiscountArg = get('--orb-quarter-hour-discount') // e.g. "0.10" - same discount, ORB only, IV/others unaffected
  const rebalanceCapitalPriorityArg = args.includes('--rebalance-capital-priority') // halves ORB/IV position size (RISK_PCT_MULTIPLIER_BY_TYPE), DIV/TTTF/DTTF/STTF unaffected
  const disableTypesArg = get('--disable-types') // e.g. "ORB,IV" - removes these signal types from the rotation entirely
  const quarterHourFilter = get('--quarter-hour-entry-filter-minutes') // e.g. "3" - hard filter, only allow entries within N minutes of a :00/:30 mark
  const tttfCutoff = get('--tttf-cutoff-minutes') // e.g. "60" - blocks new TTTF entries once this many minutes have passed since market open, everything else unchanged
  const lastCallMinConfidence = get('--last-call-min-confidence') // e.g. "0.90" - carve-out: entries past the 3:45pm force-close cutoff are normally always blocked, but one at/above this confidence is let through anyway. Naturally bounded to the ~15min before market close since there's no bar data past 4pm.
  const divNoTrendModifierArg = args.includes('--div-no-trend-modifier') // Found live 2026-07-23: DIV is an anticipatory reversal thesis - the daily-trend-alignment bonus rewards it for agreeing with a lagging multi-month trend, which says nothing about whether THIS bar's dip actually reverses. Tests removing that bonus from DIV specifically, everything else (TTTF/DTTF/STTF/IV/ORB) unaffected.
  const mtfRsiModifierArg = args.includes('--mtf-rsi-modifier') // 2026-07-23: adds the multi-timeframe RSI confirmation modifier (see confidenceModifiers.ts) to TTTF/DTTF/STTF/DIV - the RSI-divergence-based family - scoped off IV/ORB which don't key off RSI divergence at all.
  const divAdxTrendGate = get('--div-adx-trend-gate') // e.g. "25" - blocks new DIV entries when the representative symbol's own 14-period ADX is at/above this level (a real trend day underway), DIV only - everything else unaffected.
  const adxcMinAdx = get('--adxc-min-adx') // e.g. "25" - enables the ADXC prototype signal (a new type, entirely separate from DIV/TTF/ORB) and sets its ADX floor. Undefined = signal doesn't exist for this run at all.
  const tttfMomentumResetGateArg = args.includes('--tttf-momentum-reset-gate') // 2026-07-29 finding: TTTF's exemption from the momentum-reset gate let a second bullish SPY/QQQ/IWM entry fire 14min after the first was already reversing (same symbol+direction), extending a losing move instead of avoiding it. Tests requiring the same MACD-histogram-crossed-zero reset TTTF's exempt from today, everything else unchanged.
  const remoraReversalBodyPct = get('--remora-reversal-body-pct') // e.g. "0.002" - overrides the default 0.005 (0.5%) single-candle reversal-body requirement in server/remora.ts, which never fired once across 90 real days at the default. Sweeping this to find where (if anywhere) real signal starts appearing.
  const remoraMinScore = get('--remora-min-score') // e.g. "75" - enables the REM (Remora) prototype signal (false-breakout/bounce off resistance-support, server/remora.ts), alert-only in real life (REM is in DISABLED_SIGNAL_TYPES) but tradeable here to read win-rate/entry-count. Undefined = signal doesn't exist for this run at all.
  const divJointResetGateArg = args.includes('--div-joint-reset-gate') // 2026-08-11 - live incident: DIV fired every ~3min alternating SPY/QQQ (16:03-16:15 UTC), each fire's per-symbol gate let it through since that symbol's OWN histogram kept genuinely resetting - same alternating-symbol shape as DTTF's 08-06 SPY/IWM incident. Tests extending the same joint-symbol reset gate to DIV/SPY-QQQ, layered on top of (not replacing) DIV's existing per-symbol gate.
  const emabMinScore = get('--emab-min-score') // e.g. "70" - enables the EMAB prototype signal (EMA9/21 trend + swing-level breakout + volume + 2:1 R:R, server/emaBreakout.ts), entirely separate from DIV/TTF/ORB/ADXC. Undefined = signal doesn't exist for this run at all.
  const pbcMinScore = get('--pbc-min-score') // e.g. "75" - enables the PBC (Pullback Confluence) prototype signal (5m EMA9/20 + daily-trend + pullback/VWAP-hold + consolidation/MACD/volume bounce, server/pullbackConfluence.ts), alert-only in real life (PBC is in DISABLED_SIGNAL_TYPES) but tradeable here to read win-rate/entry-count. Undefined = signal doesn't exist for this run at all.
  const cciMinScore = get('--cci-min-score') // e.g. "50" - enables the CCI prototype signal (CCI(20) reset off +-100, server/cciReset.ts), tradeable here to read win-rate/entry-count. 50 = raw reset trigger only, 75 = +one of deep-washout/daily-trend/volume-spike, 100/125 = more of those stacked. Undefined = signal doesn't exist for this run at all.
  const cciTargetRMultipleArg = get('--cci-target-r-multiple') // e.g. "1" (default in server/cciReset.ts) or "2" - overrides the quick-scalp 1R target the friend's "get in, get out" thesis implies, for sweeping against this app's usual 2R.
  const cciRequireVolumeConfirmationArg = args.includes('--cci-require-volume-confirmation') // 2026-08-23 - hard gate: reset bar's volume must be >=1.5x its trailing 20-bar average, isolated from the score threshold so it can be A/B tested on its own (same reasoning as --tttf-momentum-reset-gate). Off by default - volumePoints/volumeRatio are still computed and visible in the score either way.
  const strikeOtmOffsetArg = get('--strike-otm-offset') // e.g. "1" - dollars OUT of the money from the live ATM strike, ALL types. 2026-08-20: real incident where 3 same-second ATM 0DTE entries (SPY/QQQ/IWM DIV) all hard-stopped in 2-3min on <0.15% underlying moves - ATM 0DTE gamma amplifying chop, not a bug. Tests whether trading leverage for less gamma exposure nets out better.
  const realOptionsArg = args.includes('--real-options') // 2026-10-27: real historical 0DTE option trade prices instead of the Black-Scholes model (see server/backtest/realOptionPremiums.ts)
  const shareExecutionArg = args.includes('--share-execution') // 2026-10-27: Phase 2 trades SHARES instead of options - every live entry gate still applies (confidence, dedup, momentum reset, cutoff, opposing close-all), but each entry is the signal's own Phase 1b share trade (flat $ risk, its target/stop/expiry) instead of an option position. No buying-power gate, same as Phase 1b.
  const optionExitArg = get('--option-exit') // 2026-10-27: 'underlying' = hold the option until the UNDERLYING hits the signal's own target (50 EMA) or ATR stop, or the force-close cutoff - no premium ladder, no 25% premium stop. Default 'ladder' = live.
  const intrabarExitsArg = args.includes('--intrabar-exits') // 2026-10-27: share/underlying-level exits use each bar's high/low (stop checked first; a gap through a level fills at the bar's open) instead of only the 5-min close.
  const optionDteArg = get('--option-dte') // 2026-10-27, with --real-options: contract expires N trading days after the trade date (default 0 = live 0DTE). Still an intraday trade - opened and force-closed the same day.
  const fixedSizingArg = args.includes('--fixed-sizing') // 2026-10-27: size every entry off SIM_STARTING_EQUITY instead of the running balance. The compounding account hit ~$0 within months on the 24-month DIV run, after which buying power blocked every later entry - so any comparison over a long window just measured the path to ruin. Fixed sizing keeps every trade the same scale so variants compare trade-for-trade across the whole window.
  const optionHaircutArg = get('--option-haircut') // $/share per side when --real-options is on, default 0.02 (trade bars have no bid/ask)
  const divStrikeOtmOffsetArg = get('--div-strike-otm-offset') // e.g. "1" - same idea, scoped to DIV only (the type actually involved in the 08-20 incident) - everything else keeps the live ATM strike.
  const toMinutes = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m }
  const tierPlanFn = tierPlanArg === 'fixed-ladder' ? fixedLadderNoRunnerTierPlan
    : tierPlanArg === 'hybrid-runner5' ? hybridRunner5TierPlan
    : tierPlanArg === 'scalper' ? scalperLadderTierPlan
    : tierPlanArg === 'scalper-runner3' ? scalperRunner3TierPlan
    : undefined
  return {
    start, end,
    hardStopPctOverride: hardStopPct ? parseFloat(hardStopPct) : undefined,
    tierPlanFn,
    tierPlanLabel: tierPlanArg ?? 'live',
    maxDailyEntries: maxDailyEntries ? parseInt(maxDailyEntries, 10) : Infinity,
    chopZoneStartMinutes: chopStart ? toMinutes(chopStart) : undefined,
    chopZoneEndMinutes: chopEnd ? toMinutes(chopEnd) : undefined,
    orbIntradayVwapGate,
    hardStopPctByType: orbStopPct ? { ORB: parseFloat(orbStopPct) } : undefined,
    orbStopPctLabel: orbStopPct ?? 'same-as-global',
    maxDailyCapitalBudget: maxDailyCapital ? parseFloat(maxDailyCapital) : undefined,
    dailyLossLimitPct: dailyLossLimit ? parseFloat(dailyLossLimit) : undefined,
    orbMinConfidenceOverride: orbMinConfidence ? parseFloat(orbMinConfidence) : undefined,
    divMinConfidenceOverride: divMinConfidence ? parseFloat(divMinConfidence) : undefined,
    quietOpenUntilMinutes: quietOpenUntil ? toMinutes(quietOpenUntil) : undefined,
    quietOpenUntilLabel: quietOpenUntil ?? 'off',
    quarterHourConfidenceDiscount: quarterHourDiscount ? parseFloat(quarterHourDiscount) : undefined,
    orbQuarterHourDiscount: orbQuarterHourDiscountArg ? parseFloat(orbQuarterHourDiscountArg) : undefined,
    rebalanceCapitalPriority: rebalanceCapitalPriorityArg,
    disabledTypes: disableTypesArg ? new Set(disableTypesArg.split(',').map(s => s.trim())) : undefined,
    disabledTypesLabel: disableTypesArg ?? 'none',
    quarterHourEntryFilterMinutes: quarterHourFilter ? parseInt(quarterHourFilter, 10) : undefined,
    tttfCutoffMinutes: tttfCutoff ? parseInt(tttfCutoff, 10) : undefined,
    lastCallMinConfidence: lastCallMinConfidence ? parseFloat(lastCallMinConfidence) : undefined,
    divNoTrendModifier: divNoTrendModifierArg,
    mtfRsiModifier: mtfRsiModifierArg,
    divAdxTrendGate: divAdxTrendGate ? parseFloat(divAdxTrendGate) : undefined,
    adxcMinAdx: adxcMinAdx ? parseFloat(adxcMinAdx) : undefined,
    tttfMomentumResetGate: tttfMomentumResetGateArg,
    emabMinScore: emabMinScore ? parseFloat(emabMinScore) : undefined,
    pbcMinScore: pbcMinScore ? parseFloat(pbcMinScore) : undefined,
    divJointResetGate: divJointResetGateArg,
    remoraMinScore: remoraMinScore ? parseFloat(remoraMinScore) : undefined,
    remoraReversalBodyPct: remoraReversalBodyPct ? parseFloat(remoraReversalBodyPct) : undefined,
    cciMinScore: cciMinScore ? parseFloat(cciMinScore) : undefined,
    cciTargetRMultiple: cciTargetRMultipleArg ? parseFloat(cciTargetRMultipleArg) : undefined,
    cciRequireVolumeConfirmation: cciRequireVolumeConfirmationArg,
    strikeOtmOffset: strikeOtmOffsetArg ? parseFloat(strikeOtmOffsetArg) : undefined,
    divStrikeOtmOffset: divStrikeOtmOffsetArg ? parseFloat(divStrikeOtmOffsetArg) : undefined,
    realOptions: realOptionsArg,
    fixedSizing: fixedSizingArg,
    shareExecution: shareExecutionArg,
    optionExitUnderlying: optionExitArg === 'underlying',
    optionDte: optionDteArg ? parseInt(optionDteArg, 10) : 0,
    intrabarExits: intrabarExitsArg,
    optionHaircut: optionHaircutArg ? parseFloat(optionHaircutArg) : 0.02,
    chopLabel: (chopStart && chopEnd) ? `${chopStart}-${chopEnd}` : 'live(11:30-13:30)'
  }
}

const main = async () => {
  const { start, end, hardStopPctOverride, tierPlanFn, tierPlanLabel, maxDailyEntries, chopZoneStartMinutes, chopZoneEndMinutes, chopLabel, orbIntradayVwapGate, hardStopPctByType, orbStopPctLabel, maxDailyCapitalBudget, dailyLossLimitPct, orbMinConfidenceOverride, divMinConfidenceOverride, quietOpenUntilMinutes, quietOpenUntilLabel, quarterHourConfidenceDiscount, quarterHourEntryFilterMinutes, orbQuarterHourDiscount, rebalanceCapitalPriority, disabledTypes, disabledTypesLabel, tttfCutoffMinutes, lastCallMinConfidence, divNoTrendModifier, mtfRsiModifier, divAdxTrendGate, adxcMinAdx, tttfMomentumResetGate, emabMinScore, pbcMinScore, divJointResetGate, remoraMinScore, remoraReversalBodyPct, cciMinScore, cciTargetRMultiple, cciRequireVolumeConfirmation, strikeOtmOffset, divStrikeOtmOffset, realOptions, optionHaircut, fixedSizing, shareExecution, optionExitUnderlying, intrabarExits, optionDte } = parseArgs()
  console.log(`Backtesting ${SYMBOLS.join('/')} from ${start} to ${end}...`)
  console.log(`ORB intraday VWAP gate: ${orbIntradayVwapGate ? 'ON (daily-trend OR intraday-vwap)' : 'OFF (daily-trend only, live default)'}`)
  console.log(`ORB stop-pct override: ${orbStopPctLabel}`)
  console.log(`ORB min-confidence override: ${orbMinConfidenceOverride !== undefined ? orbMinConfidenceOverride : 'default (0.60)'}`)
  console.log(`DIV min-confidence override: ${divMinConfidenceOverride !== undefined ? divMinConfidenceOverride : 'default (fallback to global 0.65)'}`)
  console.log(`Quiet-open window (blocks new IV/ORB entries before this time): ${quietOpenUntilLabel}`)
  console.log(`Quarter-hour (:00/:30) confidence discount: ${quarterHourConfidenceDiscount !== undefined ? quarterHourConfidenceDiscount : 'off'}`)
  console.log(`Quarter-hour (:00/:30) hard entry filter: ${quarterHourEntryFilterMinutes !== undefined ? `within ${quarterHourEntryFilterMinutes}min` : 'off'}`)
  console.log(`TTTF late-session cutoff: ${tttfCutoffMinutes !== undefined ? `blocks new TTTF entries after ${tttfCutoffMinutes}min since open` : 'off'}`)
  console.log(`Last-call past-force-close carve-out: ${lastCallMinConfidence !== undefined ? `lets entries >= ${lastCallMinConfidence} confidence through after 3:45pm` : 'off (live default: hard block)'}`)
  console.log(`DIV daily-trend-alignment modifier: ${divNoTrendModifier ? 'OFF (removed for DIV only)' : 'on (live default)'}`)
  console.log(`Multi-timeframe RSI confirmation modifier: ${mtfRsiModifier ? 'ON (TTTF/DTTF/STTF/DIV)' : 'off (live default)'}`)
  console.log(`DIV ADX trend-day gate: ${divAdxTrendGate !== undefined ? `blocks new DIV entries when ADX >= ${divAdxTrendGate}` : 'off (live default)'}`)
  console.log(`ADXC prototype (trend continuation): ${adxcMinAdx !== undefined ? `ON, ADX >= ${adxcMinAdx}` : 'off (does not exist unless enabled)'}`)
  console.log(`TTTF momentum-reset gate: ${tttfMomentumResetGate ? 'ON (requires MACD-histogram reset, same as IV/ORB/DIV)' : 'off (live default: TTTF exempt)'}`)
  console.log(`EMAB prototype (EMA9/21 breakout, structure-based stop): ${emabMinScore !== undefined ? `ON, score >= ${emabMinScore}` : 'off (does not exist unless enabled)'}`)
  console.log(`PBC prototype (pullback confluence, alert-only in real life): ${pbcMinScore !== undefined ? `ON, score >= ${pbcMinScore}` : 'off (does not exist unless enabled)'}`)
  console.log(`DIV joint SPY/QQQ momentum-reset gate: ${divJointResetGate ? 'ON (layered on top of the existing per-symbol DIV gate)' : 'off (live default as of pre-08-11)'}`)
  console.log(`REM prototype (Remora false-breakout/bounce, alert-only in real life): ${remoraMinScore !== undefined ? `ON, score >= ${remoraMinScore}` : 'off (does not exist unless enabled)'}`)
  console.log(`CCI prototype (CCI(20) +-100 reset, quick-scalp): ${cciMinScore !== undefined ? `ON, score >= ${cciMinScore}, target=${cciTargetRMultiple ?? 1}R, volume-confirmation=${cciRequireVolumeConfirmation ? 'required' : 'off'}` : 'off (does not exist unless enabled)'}`)
  console.log(`Capital priority rebalance (ORB/IV half-size): ${rebalanceCapitalPriority ? 'ON' : 'OFF'}`)
  console.log(`Strike OTM offset (all types): ${strikeOtmOffset !== undefined ? `$${strikeOtmOffset} OTM` : 'off (live default: ATM)'}`)
  console.log(`Strike OTM offset (DIV only): ${divStrikeOtmOffset !== undefined ? `$${divStrikeOtmOffset} OTM` : 'off (live default: ATM)'}`)
  console.log(`Option premiums: ${realOptions ? `REAL Alpaca 0DTE trade bars, $${optionHaircut.toFixed(2)}/share haircut per side` : 'Black-Scholes model (default)'}`)
  console.log(`Phase 2 instrument: ${shareExecution ? `SHARES ($${SHARE_MODE_RISK_DOLLARS} risk/trade, signal's own target/stop, all live entry gates)` : 'options (default)'}`)
  console.log(`Option expiry: ${optionDte === 0 ? '0DTE (live)' : `${optionDte} trading days out (held intraday only)`}`)
  console.log(`Option exits: ${optionExitUnderlying ? "UNDERLYING levels (signal's 50 EMA target / ATR stop / force close)" : 'premium ladder (live default)'}`)
  console.log(`Level exits checked on: ${intrabarExits ? 'bar high/low (stop first, gaps fill at the open)' : '5-min close (default)'}`)
  console.log(`Position sizing: ${fixedSizing ? `FIXED off $${SIM_STARTING_EQUITY} (no compounding)` : 'compounding running balance (default)'}`)
  console.log(`Disabled signal types: ${disabledTypesLabel}`)
  console.log(`Daily cap mode: ${maxDailyCapitalBudget !== undefined ? `capital-based ($${maxDailyCapitalBudget})` : `count-based (${maxDailyEntries === Infinity ? 'unlimited' : maxDailyEntries})`}`)
  console.log(`Daily loss circuit breaker: ${dailyLossLimitPct !== undefined ? `ON (${(dailyLossLimitPct * 100).toFixed(0)}% of day's starting equity)` : 'OFF'}`)
  console.log(`Strategy: hard-stop=${((hardStopPctOverride ?? 0.25) * 100).toFixed(0)}% | tier-plan=${tierPlanLabel} | max-daily-entries=${maxDailyEntries === Infinity ? 'unlimited' : maxDailyEntries} | chop-zone=${chopLabel}`)

  // Extra lookback before `start` so daily EMA200 and the intraday rolling
  // window both have real history from day 1 of the actual scored range,
  // instead of a long warm-up period of null EMAs / short windows.
  const dailyFetchStart = new Date(new Date(start).getTime() - 400 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const intradayFetchStart = new Date(new Date(start).getTime() - 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)

  const dailyCandles: Record<Symbol, Candle[]> = { SPY: [], QQQ: [], IWM: [] }
  const intradayCandles: Record<Symbol, Candle[]> = { SPY: [], QQQ: [], IWM: [] }

  for (const symbol of SYMBOLS) {
    console.log(`Fetching history for ${symbol}...`)
    dailyCandles[symbol] = await fetchDailyHistory(symbol, `${dailyFetchStart}T00:00:00Z`, `${end}T23:59:59Z`)
    intradayCandles[symbol] = await fetchIntradayHistory(symbol, `${intradayFetchStart}T00:00:00Z`, `${end}T23:59:59Z`)
    console.log(`  ${symbol}: ${dailyCandles[symbol].length} daily bars, ${intradayCandles[symbol].length} 5-min bars`)
  }

  // Index by exact ISO timestamp for O(1) cross-symbol lookup at each tick.
  const indexByTime: Record<Symbol, Map<string, number>> = { SPY: new Map(), QQQ: new Map(), IWM: new Map() }
  for (const symbol of SYMBOLS) {
    intradayCandles[symbol].forEach((c, i) => indexByTime[symbol].set(c.datetime, i))
  }

  // Daily-candle "as of" index: how many daily bars are strictly before a
  // given NY trading day, per symbol - used by dailyLevelsAsOf.
  const dailyIndexByDateKey: Record<Symbol, Map<string, number>> = { SPY: new Map(), QQQ: new Map(), IWM: new Map() }
  for (const symbol of SYMBOLS) {
    dailyCandles[symbol].forEach((c, i) => dailyIndexByDateKey[symbol].set(nyDateKey(c.datetime), i))
  }

  // Session (day) boundaries per symbol, for the today-only slice used by
  // opening-range/ORB/candlestick detection.
  const dayStartIndex: Record<Symbol, Map<string, number>> = { SPY: new Map(), QQQ: new Map(), IWM: new Map() }
  for (const symbol of SYMBOLS) {
    intradayCandles[symbol].forEach((c, i) => {
      const key = nyDateKey(c.datetime)
      if (!dayStartIndex[symbol].has(key)) dayStartIndex[symbol].set(key, i)
    })
  }

  // SPY as the wall clock - walk its bars in the SCORED range only (the
  // extra lookback fetched above is warm-up context, not evaluated).
  const scoredStartMs = new Date(`${start}T00:00:00Z`).getTime()
  const clockBars = intradayCandles.SPY.filter(c => new Date(c.datetime).getTime() >= scoredStartMs)

  // --real-options: preload every 0DTE call/put strike each symbol could
  // need each day (the day's real range, padded for OTM offsets) so the
  // walk below can price synchronously.
  let realPremiumSource: RealPremiumSource | null = null
  if (realOptions) {
    // Trading-day calendar from SPY's own sessions; past the data's last day,
    // weekdays (no holiday data there).
    const sessionDays = [...new Set(intradayCandles.SPY.map(c => nyDateKey(c.datetime)))].sort()
    const expiryFor = (day: string): string => {
      if (optionDte === 0) return day
      const i = sessionDays.indexOf(day)
      if (i >= 0 && i + optionDte < sessionDays.length) return sessionDays[i + optionDte]
      const d = new Date(`${sessionDays[sessionDays.length - 1] > day ? day : sessionDays[sessionDays.length - 1]}T12:00:00Z`)
      let left = i >= 0 ? optionDte - (sessionDays.length - 1 - i) : optionDte
      while (left > 0) { d.setUTCDate(d.getUTCDate() + 1); if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) left-- }
      return d.toISOString().slice(0, 10)
    }
    realPremiumSource = optionDte === 0
      ? new RealPremiumSource(optionHaircut, 5)
      : new RealPremiumSource(optionHaircut, 5, expiryFor, 5, 5)
    const pad = 2 + Math.max(strikeOtmOffset ?? 0, divStrikeOtmOffset ?? 0)
    const jobs: Array<{ symbol: Symbol; day: string; strikes: number[] }> = []
    for (const symbol of SYMBOLS) {
      const byDay = new Map<string, { lo: number; hi: number }>()
      for (const c of intradayCandles[symbol]) {
        if (new Date(c.datetime).getTime() < scoredStartMs) continue
        const day = nyDateKey(c.datetime)
        const r = byDay.get(day)
        if (r) { r.lo = Math.min(r.lo, c.low); r.hi = Math.max(r.hi, c.high) } else byDay.set(day, { lo: c.low, hi: c.high })
      }
      for (const [day, r] of byDay) {
        const strikes: number[] = []
        for (let k = Math.floor(r.lo) - pad; k <= Math.ceil(r.hi) + pad; k++) strikes.push(k)
        jobs.push({ symbol, day, strikes })
      }
    }
    console.log(`Loading real option bars for ${jobs.length} symbol-days (cached after first run)...`)
    let done = 0
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let j = jobs.shift(); j; j = jobs.shift()) {
        await realPremiumSource!.loadDay(j.symbol, j.day, j.strikes)
        if (++done % 50 === 0) console.log(`  ${done} symbol-days loaded`)
      }
    }))
    useRealPremiums(realPremiumSource)
  }

  // --- Phase 1 state (ungated signal tracking) ---
  const legs: BacktestLeg[] = []
  const openLegsBySymbol: Record<Symbol, BacktestLeg[]> = { SPY: [], QQQ: [], IWM: [] }

  // Phase 1b accumulator (see SHARE_MODE_RISK_DOLLARS above) - fixed-$-risk
  // share P&L per type, recorded the instant a leg resolves below.
  const sharePnlByType = new Map<string, { trades: number; wins: number; totalPnl: number }>()
  const recordShareOutcome = (leg: BacktestLeg, exitPrice: number) => {
    const riskPerShare = leg.stop_loss_price !== null ? Math.abs(leg.entry_price - leg.stop_loss_price) : 0
    if (riskPerShare <= 0) return
    const shares = SHARE_MODE_RISK_DOLLARS / riskPerShare
    const pnl = (leg.direction === 'bullish' ? exitPrice - leg.entry_price : leg.entry_price - exitPrice) * shares
    const bucket = sharePnlByType.get(leg.ttfStatus) ?? { trades: 0, wins: 0, totalPnl: 0 }
    bucket.trades++
    if (pnl > 0) bucket.wins++
    bucket.totalPnl += pnl
    sharePnlByType.set(leg.ttfStatus, bucket)
  }
  let nextLegId = 1

  const makeLeg = (
    ttfStatus: string, symbol: Symbol, direction: 'bullish' | 'bearish', confidence: number,
    entryTime: Date, entryPrice: number, target50EMA: number, atr: number | null,
    // Optional structure-based stop, overriding the default ATR-based one -
    // EMAB only (2026-08-10), everything else omits this and keeps the
    // unchanged ATR behavior.
    stopLossOverride?: number | null
  ): BacktestLeg => {
    const stopLossPrice = stopLossOverride !== undefined ? stopLossOverride : stopLossFor(direction, entryPrice, atr)
    const milestones = deriveMilestonePrices(entryPrice, target50EMA)
    return {
      id: nextLegId++, ttfStatus, symbol, direction, confidence, entryTimeIso: entryTime.toISOString(), status: 'open',
      entry_price: entryPrice, target_50ema_price: target50EMA, stop_loss_price: stopLossPrice,
      milestone_10_price: milestones.milestone10, milestone_10_hit_at: null,
      milestone_20_price: milestones.milestone20, milestone_20_hit_at: null,
      milestone_30_price: milestones.milestone30, milestone_30_hit_at: null,
      max_favorable_pct: null, target_hit_at: null, stopped_out_at: null
    }
  }

  // --- Phase 2 state (gated, portfolio-aware execution) ---
  let simEquity = SIM_STARTING_EQUITY
  let committedCapital = 0
  const openPositions: SimPosition[] = []
  const openPositionBySymbolDirection = new Map<string, SimPosition>()
  const lastCloseTimeBySymbolDirection = new Map<string, string>()
  const histogramHistoryBySymbol: Record<Symbol, { timeIso: string; histogram: number }[]> = { SPY: [], QQQ: [], IWM: [] }
  const executedPositions: SimPosition[] = []
  const skippedByReason = new Map<string, number>()
  const entriesByDay = new Map<string, number>()
  let nextPositionId = 1
  let peakConcurrentPositions = 0

  // Daily-loss circuit breaker, proposed 2026-07-17 after a 43% single-day
  // drawdown with no mechanism to pause new entries once a bad stretch was
  // already underway - flagged as a gap since the very first live session
  // (2026-07-15) and never built. startOfDayEquityByDay captures simEquity
  // the first time a day is seen (before that day's first entry can touch
  // it); the gate then compares CURRENT simEquity against that day's own
  // starting point - a realized-P&L-only measure (simEquity only moves on
  // actual fills, not mark-to-market of open positions), which is the
  // cheaply-available, conservative choice: it reacts to closed losses, not
  // paper swings. Opt-in via --daily-loss-limit-pct <fraction>, e.g. 0.15.
  const startOfDayEquityByDay = new Map<string, number>()
  const dailyLossLimitHitByDay = new Set<string>()

  const skip = (reason: string) => skippedByReason.set(reason, (skippedByReason.get(reason) ?? 0) + 1)

  // Applies exactly the NEW fills (since previousFillCount) to the shared
  // account - frees each sold contract's original cost basis back to
  // buying power and realizes its P&L into equity. Called after every
  // checkPositionAtBar/closeOpposing call so capital effects land at the
  // instant they actually happened, not all at once when a position fully
  // closes (a position can free capital across several tier fills over
  // time, same as live).
  // --share-execution: per-position share trade state. The leg is a copy of
  // the signal's own Phase 1 leg, resolved bar by bar the same way Phase 1
  // resolves it (applyPriceSample / checkExpiry), so a gated share trade and
  // its ungated Phase 1b twin exit identically.
  const shareStateById = new Map<number, { leg: BacktestLeg; shares: number }>()
  const closeShare = (position: SimPosition, exitPrice: number, timeIso: string, reason: SimulatedFill['reason']) => {
    const st = shareStateById.get(position.id)!
    position.fills.push({ atIso: timeIso, premium: exitPrice, contractsSold: position.remaining, reason })
    position.realizedPnl = (position.direction === 'bullish' ? exitPrice - st.leg.entry_price : st.leg.entry_price - exitPrice) * st.shares
    position.remaining = 0
    position.status = 'closed'
    position.closedAtIso = timeIso
  }
  // sessionEnd: the day-boundary sweep - close at the entry day's last bar,
  // never hold a share trade overnight (same rule as the options positions).
  type Ohlc = { open: number; high: number; low: number; close: number }
  // Did this bar reach the leg's target or stop, and at what price? Close
  // mode = the bar's close crossed the level (same as applyPriceSample),
  // filled AT the level. Intrabar mode = high/low touched it, stop checked
  // first when both are inside one bar, and a bar that OPENS past a level
  // fills at that open (gap).
  const levelHit = (leg: BacktestLeg, bar: Ohlc): { kind: 'target' | 'stop'; price: number } | null => {
    const bull = leg.direction === 'bullish'
    const stop = leg.stop_loss_price
    const target = leg.target_50ema_price
    if (!intrabarExits) {
      if (bull ? bar.close >= target : bar.close <= target) return { kind: 'target', price: target }
      if (stop !== null && (bull ? bar.close <= stop : bar.close >= stop)) return { kind: 'stop', price: stop }
      return null
    }
    if (stop !== null && (bull ? bar.low <= stop : bar.high >= stop)) return { kind: 'stop', price: bull ? Math.min(bar.open, stop) : Math.max(bar.open, stop) }
    if (bull ? bar.high >= target : bar.low <= target) return { kind: 'target', price: bull ? Math.max(bar.open, target) : Math.min(bar.open, target) }
    return null
  }
  const checkShareAtBar = (position: SimPosition, bar: Ohlc, timeIso: string, sessionEnd: boolean): boolean => {
    const st = shareStateById.get(position.id)!
    const now = new Date(timeIso)
    if (sessionEnd || checkExpiry(new Date(st.leg.entryTimeIso), now) || nyDateKey(timeIso) !== nyDateKey(st.leg.entryTimeIso)) {
      closeShare(position, bar.close, timeIso, 'force_close')
      return true
    }
    const hit = levelHit(st.leg, bar)
    if (hit) { closeShare(position, hit.price, timeIso, hit.kind === 'target' ? 'runner_target' : 'hard_stop'); return true }
    return false
  }
  // --option-exit underlying: the option position's own leg (its target/stop).
  const underlyingExitById = new Map<number, BacktestLeg>()
  const checkUnderlyingExitOption = (position: SimPosition, bar: Ohlc, timeIso: string, sessionEnd: boolean): boolean => {
    const leg = underlyingExitById.get(position.id)!
    const minutesNow = nyMinutesSinceMidnight(new Date(timeIso))
    if (sessionEnd || minutesNow >= FORCE_CLOSE_HOUR_ET * 60 + FORCE_CLOSE_MINUTE_ET || nyDateKey(timeIso) !== nyDateKey(position.entryTimeIso)) {
      closePositionAt(position, bar.close, timeIso, 'force_close')
      return true
    }
    const hit = levelHit(leg, bar)
    if (hit) { closePositionAt(position, hit.price, timeIso, hit.kind === 'target' ? 'runner_target' : 'hard_stop'); return true }
    return false
  }
  const checkAnyPositionAtBar = (position: SimPosition, close: number, timeIso: string, sessionEnd = false, bar?: Ohlc): boolean => {
    const b = bar ?? { open: close, high: close, low: close, close }
    if (shareStateById.has(position.id)) return checkShareAtBar(position, b, timeIso, sessionEnd)
    if (underlyingExitById.has(position.id)) return checkUnderlyingExitOption(position, b, timeIso, sessionEnd)
    return checkPositionAtBar(position, close, timeIso)
  }

  const applyFillEffects = (position: SimPosition, previousFillCount: number) => {
    if (shareStateById.has(position.id)) {
      if (position.fills.length > previousFillCount) simEquity += position.realizedPnl
      return
    }
    for (let i = previousFillCount; i < position.fills.length; i++) {
      const f = position.fills[i]
      committedCapital -= f.contractsSold * position.entryPremium * 100
      simEquity += (f.premium - position.entryPremium) * 100 * f.contractsSold
    }
  }

  const removeClosedPosition = (position: SimPosition, closedAtIso: string) => {
    const idx = openPositions.indexOf(position)
    if (idx >= 0) openPositions.splice(idx, 1)
    openPositionBySymbolDirection.delete(`${position.symbol}:${position.direction}`)
    lastCloseTimeBySymbolDirection.set(`${position.symbol}:${position.direction}`, closedAtIso)
    executedPositions.push(position)
  }

  const hasMomentumReset = (symbol: Symbol, direction: 'bullish' | 'bearish', sinceIso: string): boolean => {
    const history = histogramHistoryBySymbol[symbol].filter(h => h.timeIso > sinceIso)
    if (history.length === 0) return false
    return direction === 'bullish' ? history.some(h => h.histogram <= 0) : history.some(h => h.histogram >= 0)
  }

  // Joint version, mirrors execute-alerts.ts's hasMomentumResetJoint - checks
  // histogram history across multiple symbols instead of one. Backtest-only
  // representation of the DIV/SPY-QQQ joint gate (2026-08-11, opt-in via
  // --div-joint-reset-gate) - the live DTTF/SPY-IWM version this mirrors
  // (2026-08-07) was never itself run through the backtest before shipping,
  // unlike most other DIV-touching changes here (ADX gate, MTF-RSI, the
  // TTTF momentum-reset test) - this is the first time either joint gate
  // gets a real 90-day read before being trusted.
  const hasMomentumResetJoint = (symbols: Symbol[], direction: 'bullish' | 'bearish', sinceIso: string): boolean => {
    const history = symbols.flatMap(s => histogramHistoryBySymbol[s].filter(h => h.timeIso > sinceIso))
    if (history.length === 0) return false
    return direction === 'bullish' ? history.some(h => h.histogram <= 0) : history.some(h => h.histogram >= 0)
  }
  const DIV_JOINT_RESET_SYMBOLS: Symbol[] = ['SPY', 'QQQ']

  // Cumulative $ committed today (contracts * entry premium * 100 at open,
  // summed across every entry - NOT decremented when a position later
  // closes and frees its capital back). Proposed 2026-07-17, live: a flat
  // trade-COUNT cap (maxDailyEntries) treats a 5-contract $0.12 entry
  // (~$60 committed) identically to a 2-contract $2.31 entry (~$460
  // committed) - a cluster of cheap, fast-stopping entries can burn the
  // whole day's count allowance before 10:30am with very little capital
  // actually having been at risk, then block a genuinely good later setup
  // with zero room left. This gates on total $ deployed today instead, so
  // many small entries can still fit under one cheap-entry's-worth of
  // exposure while capping overall daily capital throughput. Opt-in via
  // --max-daily-capital <dollars> - when set, maxDailyEntries is ignored
  // entirely (mutually exclusive modes, not combined).
  const dailyCapitalCommittedByDay = new Map<string, number>()

  // Mirrors execute-alerts.ts's real entry gates, in the same order, against
  // the shared simulated account. Called once per fired leg, right after
  // Phase 1's ungated makeLeg for the same signal.
  const attemptGatedEntry = (
    ttfStatus: string, symbol: Symbol, direction: 'bullish' | 'bearish', confidence: number,
    entryTime: Date, entryPrice: number, target50EMA: number, globalIndex: number
  ) => {
    const t = entryTime.toISOString()
    const minutesNow = nyMinutesSinceMidnight(entryTime)
    const dayKey = nyDateKey(t)

    // Found live 2026-07-22: a 0.98-confidence DTTF signal fired at 3:54pm
    // ET, 9 minutes after the 3:45pm force-close cutoff, and got correctly
    // blocked - the live gate makes no exception for confidence, ever. Worth
    // testing whether a narrow, high-confidence-only carve-out recovers real
    // edge here or whether the cutoff's conservatism (0DTE expiration risk
    // in the final minutes) is earning its keep. Opt-in via
    // --last-call-min-confidence - naturally bounded to the ~15min before
    // 4pm close since there's no bar data after that anyway.
    if (minutesNow >= FORCE_CLOSE_HOUR_ET * 60 + FORCE_CLOSE_MINUTE_ET) {
      if (lastCallMinConfidence === undefined || confidence < lastCallMinConfidence) return skip('past_force_close')
    }
    // Harder version of the capital-priority rebalance: instead of halving
    // ORB/IV's position size (found 2026-07-17 that the shared-capital-pool
    // just reabsorbed the freed buying power as MORE ORB/IV entries,
    // leaving total P&L unchanged), remove them from the rotation entirely.
    // Opt-in via --disable-types SYMBOL,SYMBOL.
    if (disabledTypes?.has(ttfStatus)) return skip('type_disabled')
    if (dailyLossLimitPct !== undefined) {
      const startOfDay = startOfDayEquityByDay.get(dayKey) ?? simEquity
      if (simEquity <= startOfDay * (1 - dailyLossLimitPct)) {
        dailyLossLimitHitByDay.add(dayKey)
        return skip('daily_loss_limit')
      }
    }
    if (maxDailyCapitalBudget === undefined && (entriesByDay.get(dayKey) ?? 0) >= maxDailyEntries) return skip('max_daily_entries')
    // Found live 2026-07-17: both IV and ORB show the identical shape at
    // scale - their highest-volume entry hour (10am ET, right as IV's own
    // eligibility gate opens and shortly after ORB's opening-range window
    // closes) is also consistently their WORST hour, while 3pm is
    // consistently their best. ~50% of trades in both signals get zero
    // favorable movement before stopping out - a "caught the tail end of
    // the open's whipsaw" pattern, not a signal-quality issue specific to
    // either one. Opt-in via --quiet-open-until, scoped to IV/ORB only
    // (the two types that showed this pattern) - everything else unchanged.
    if (quietOpenUntilMinutes !== undefined && (ttfStatus === 'IV' || ttfStatus === 'ORB') && minutesNow < quietOpenUntilMinutes) {
      return skip('quiet_open_window')
    }
    // Found live 2026-07-20/21: segmenting the current live mix (DIV/TTTF/
    // DTTF) by time-since-open showed the first 60 minutes clearly
    // outperforming the rest of the day (56.9% win rate, ~$0 avg after
    // 60min vs 75-85% win rate, $68-124 avg before it) - opposite direction
    // from IV/ORB's need for a quiet-open lag. TTTF specifically carries
    // almost its entire net loss in the 60min+ bucket (-$2,184 across 50
    // entries, 48% win rate) versus a small but clean positive sample in
    // the first 15 minutes. Opt-in via --tttf-cutoff-minutes, scoped to
    // TTTF only - DIV/DTTF stayed net positive even late in the day, so no
    // reason to cut them off too.
    if (tttfCutoffMinutes !== undefined && ttfStatus === 'TTTF' && (minutesNow - MARKET_OPEN_MINUTES_ET) >= tttfCutoffMinutes) {
      return skip('tttf_late_session_cutoff')
    }
    // Harder version of the same idea: instead of a confidence discount,
    // require entries to fire within N minutes of a :00/:30 mark at all -
    // everything outside that window gets skipped regardless of
    // confidence. Mutually exclusive with the discount variant in
    // practice (test one or the other), both opt-in.
    if (quarterHourEntryFilterMinutes !== undefined) {
      const distanceToMark = Math.min(minutesNow % 30, 30 - (minutesNow % 30))
      if (distanceToMark > quarterHourEntryFilterMinutes) return skip('outside_quarter_hour_window')
    }
    const baseMinConfidence = (ttfStatus === 'ORB' && orbMinConfidenceOverride !== undefined) ? orbMinConfidenceOverride
      : (ttfStatus === 'DIV' && divMinConfidenceOverride !== undefined) ? divMinConfidenceOverride
      : (MIN_CONFIDENCE_BY_TYPE[ttfStatus] ?? GLOBAL_MIN_CONFIDENCE)
    // Found live 2026-07-17: bars starting exactly on the half-hour (:30)
    // average 20% more range than a random minute, and top-of-hour (:00)
    // about 10% more - consistent with institutional VWAP/TWAP execution
    // schedules and other scheduled order flow conventionally sliced to
    // those marks specifically (quarter-hours :15/:45 showed no
    // measurable difference from any other minute - not part of this).
    // Hypothesis: a signal firing exactly at one of these marks is more
    // likely riding real, scheduled flow rather than noise, so it can
    // earn a small confidence discount rather than needing the full bar.
    //
    // Two opt-in variants: --quarter-hour-confidence-discount applies to
    // EVERY type equally (found 2026-07-17 this flips ORB positive,
    // +$191 vs -$2,426, but tanks IV, -$1,978 vs -$16, via the same
    // shared-capital-cascade effect seen all day). --orb-quarter-hour-
    // discount scopes the same discount to ORB only, leaving IV (and
    // everything else) at its normal bar everywhere - avoids feeding
    // freed-up capital into a type that gets worse with more room to fire.
    const onHalfHourMark = minutesNow % 30 === 0
    const applicableDiscount = (ttfStatus === 'ORB' && orbQuarterHourDiscount !== undefined) ? orbQuarterHourDiscount
      : quarterHourConfidenceDiscount !== undefined ? quarterHourConfidenceDiscount
      : undefined
    const minConfidence = (onHalfHourMark && applicableDiscount !== undefined) ? Math.max(0, baseMinConfidence - applicableDiscount) : baseMinConfidence
    if (confidence < minConfidence) return skip('below_min_confidence')
    if (ttfStatus === 'IV' && minutesNow < MARKET_OPEN_MINUTES_ET + IV_ELIGIBLE_AFTER_MINUTES) return skip('iv_too_early')

    const key = `${symbol}:${direction}`
    if (openPositionBySymbolDirection.has(key)) return skip('same_symbol_direction_open')

    // Mirrors execute-alerts.ts's momentum-reset gate (2026-07-17: DIV added
    // - it's a pre-confirmation tier without a completed MACD crossover, so
    // it doesn't get TTF-family's "genuinely new price extreme required to
    // fire" protection, and was found live re-firing repeatedly on the same
    // symbol during tight chop with no real price structure behind it).
    const orbHighConfidenceContinuation = ttfStatus === 'ORB' && confidence >= ORB_HIGH_CONFIDENCE_CONTINUATION_THRESHOLD
    const tttfGated = ttfStatus === 'TTTF' && tttfMomentumResetGate
    if ((ttfStatus === 'IV' || ttfStatus === 'ORB' || ttfStatus === 'DIV' || tttfGated) && !orbHighConfidenceContinuation) {
      const lastClose = lastCloseTimeBySymbolDirection.get(key)
      if (lastClose && nyDateKey(lastClose) === nyDateKey(t) && !hasMomentumReset(symbol, direction, lastClose)) {
        return skip('momentum_not_reset')
      }
    }

    // DIV joint SPY+QQQ gate, opt-in via --div-joint-reset-gate - layered on
    // top of the per-symbol gate above, not a replacement (mirrors the live
    // 2026-08-11 change exactly).
    if (divJointResetGate && ttfStatus === 'DIV' && (DIV_JOINT_RESET_SYMBOLS as string[]).includes(symbol)) {
      const lastJointClose = DIV_JOINT_RESET_SYMBOLS
        .map(s => lastCloseTimeBySymbolDirection.get(`${s}:${direction}`))
        .filter((d): d is string => !!d)
        .sort()
        .pop()
      if (lastJointClose && nyDateKey(lastJointClose) === nyDateKey(t) && !hasMomentumResetJoint(DIV_JOINT_RESET_SYMBOLS, direction, lastJointClose)) {
        return skip('div_joint_momentum_not_reset')
      }
    }

    // Opposing-signal close-all: a fresh signal clearing every gate in the
    // OPPOSITE direction flattens any open position (any symbol) on the
    // other side, freeing its capital before this entry is sized.
    for (const position of [...openPositions]) {
      if (position.direction === direction) continue
      const posGi = indexByTime[position.symbol as Symbol].get(t)
      if (posGi === undefined) continue
      const posClose = intradayCandles[position.symbol as Symbol][posGi].close
      const prevFillCount = position.fills.length
      if (shareStateById.has(position.id)) closeShare(position, posClose, t, 'opposing_close')
      else closeOpposing(position, posClose, t)
      applyFillEffects(position, prevFillCount)
      removeClosedPosition(position, t)
    }

    if (shareExecution) {
      // The signal's own Phase 1 leg, made just before this call for the same bar.
      const leg = openLegsBySymbol[symbol].find(l => l.entryTimeIso === t && l.ttfStatus === ttfStatus && l.direction === direction)
      if (!leg || leg.stop_loss_price === null) return skip('share_no_stop')
      const riskPerShare = Math.abs(leg.entry_price - leg.stop_loss_price)
      if (riskPerShare <= 0) return skip('share_no_stop')
      const shares = SHARE_MODE_RISK_DOLLARS / riskPerShare
      const position: SimPosition = {
        id: nextPositionId++, ttfStatus, symbol, direction, contractType: direction === 'bullish' ? 'call' : 'put', strike: 0,
        contracts: 1, remaining: 1, entryPremium: entryPrice, entryTimeIso: t, sigma: 0, stopPct: 0, tiers: [], filledTierCount: 0,
        fills: [], status: 'open', closedAtIso: null, realizedPnl: 0
      }
      shareStateById.set(position.id, { leg: { ...leg }, shares })
      openPositions.push(position)
      openPositionBySymbolDirection.set(key, position)
      entriesByDay.set(dayKey, (entriesByDay.get(dayKey) ?? 0) + 1)
      peakConcurrentPositions = Math.max(peakConcurrentPositions, openPositions.length)
      return
    }

    const ownLeg = optionExitUnderlying
      ? openLegsBySymbol[symbol].find(l => l.entryTimeIso === t && l.ttfStatus === ttfStatus && l.direction === direction)
      : undefined
    if (optionExitUnderlying && (!ownLeg || ownLeg.stop_loss_price === null)) return skip('underlying_exit_no_stop')

    const volWindow = intradayCandles[symbol].slice(Math.max(0, globalIndex - VOL_WINDOW_BARS + 1), globalIndex + 1).map(c => c.close)
    const sizingEquity = fixedSizing ? SIM_STARTING_EQUITY : simEquity
    const buyingPower = sizingEquity * MARGIN_MULTIPLIER - committedCapital
    const riskPctMultiplier = rebalanceCapitalPriority ? (RISK_PCT_MULTIPLIER_BY_TYPE[ttfStatus] ?? DEFAULT_RISK_PCT_MULTIPLIER) : 1.0
    const effectiveStrikeOtmOffset = (ttfStatus === 'DIV' && divStrikeOtmOffset !== undefined) ? divStrikeOtmOffset : (strikeOtmOffset ?? 0)
    const priced = priceEntry(direction, entryPrice, target50EMA, t, volWindow, {
      equity: sizingEquity, buyingPower, riskPct: SIM_RISK_PCT * riskPctMultiplier, minEquity: SIM_MIN_EQUITY, maxEquity: SIM_MAX_EQUITY
    }, effectiveStrikeOtmOffset, symbol)
    if (!priced.ok) return skip(priced.reason)

    const entryCost = priced.contracts * priced.entryPremium * 100
    if (maxDailyCapitalBudget !== undefined) {
      const spentToday = dailyCapitalCommittedByDay.get(dayKey) ?? 0
      if (spentToday + entryCost > maxDailyCapitalBudget) return skip('max_daily_capital')
      dailyCapitalCommittedByDay.set(dayKey, spentToday + entryCost)
    }

    const position = openPosition(nextPositionId++, ttfStatus, symbol, direction, priced, t, { tierPlanFn, hardStopPct: hardStopPctOverride, hardStopPctByType })
    if (ownLeg) underlyingExitById.set(position.id, { ...ownLeg })
    committedCapital += entryCost
    openPositions.push(position)
    openPositionBySymbolDirection.set(key, position)
    entriesByDay.set(dayKey, (entriesByDay.get(dayKey) ?? 0) + 1)
    peakConcurrentPositions = Math.max(peakConcurrentPositions, openPositions.length)
  }

  let barsEvaluated = 0
  // Found 2026-07-22 testing a --last-call-min-confidence carve-out:
  // checkPositionAtBar only ever runs on a bar AFTER a position's own
  // entry bar (see step 1b below), and only sees a force-close if minutesNow
  // crosses the cutoff on some SAME-DAY bar. A position opened on the
  // literal last bar of the session has no such bar left to run on - the
  // walk-forward loop just moves on to tomorrow's first bar, where the new
  // day's low minutesNow makes the position look freshly within-hours
  // again. That silently carried a "0DTE" contract into the next day's
  // price action and modeled its premium against it, producing an
  // impossible $2,238 single-trade windfall that would have dominated the
  // carve-out's apparent backtest edge. Tracked here so any day-boundary
  // crossing can sweep-close survivors against the PREVIOUS day's own last
  // known price/time, not the new day's.
  let currentDayKey: string | null = null
  const lastCloseBySymbol: Partial<Record<Symbol, number>> = {}
  let lastBarTimeIso: string | undefined

  for (const clockBar of clockBars) {
    const t = clockBar.datetime
    const now = new Date(t)
    barsEvaluated++

    const todayKey = nyDateKey(t)
    if (currentDayKey !== null && todayKey !== currentDayKey && lastBarTimeIso !== undefined) {
      for (const position of [...openPositions]) {
        const lastPrice = lastCloseBySymbol[position.symbol as Symbol]
        if (lastPrice === undefined) continue
        const prevFillCount = position.fills.length
        const closed = checkAnyPositionAtBar(position, lastPrice, lastBarTimeIso, true)
        applyFillEffects(position, prevFillCount)
        if (closed) removeClosedPosition(position, lastBarTimeIso)
      }
    }
    currentDayKey = todayKey
    if (!startOfDayEquityByDay.has(todayKey)) startOfDayEquityByDay.set(todayKey, simEquity)

    // --- 1a. Update every currently-open leg (Phase 1) against this bar's close ---
    for (const symbol of SYMBOLS) {
      const gi = indexByTime[symbol].get(t)
      if (gi === undefined) continue
      const close = intradayCandles[symbol][gi].close

      openLegsBySymbol[symbol] = openLegsBySymbol[symbol].filter(leg => {
        if (checkExpiry(new Date(leg.entryTimeIso), now)) {
          leg.status = 'expired'
          // Fixed 2026-10-27: checkExpiry only turns true once the session has
          // closed, i.e. on the NEXT day's first bar - marking at `close` here
          // held every unresolved share trade overnight into the next
          // morning's first 5-min close (~20% of DIV legs). Exit at the entry
          // day's own last close instead (lastCloseBySymbol isn't updated for
          // this bar until the end of the loop).
          recordShareOutcome(leg, lastCloseBySymbol[symbol] ?? close)
          return false
        }
        const update = applyPriceSample(leg, leg.direction, close, now)
        if (update) Object.assign(leg, update)
        // Exit price assumed at the level that actually triggered resolution
        // (limit fill at target, stop fill at stop) - same no-slippage
        // assumption the rest of this backtest already makes elsewhere.
        if (leg.status === 'target_hit') { recordShareOutcome(leg, leg.target_50ema_price); return false }
        if (leg.status === 'stopped_out') { recordShareOutcome(leg, leg.stop_loss_price!); return false }
        return true
      })
    }

    // --- 1b. Update every currently-open position (Phase 2) against this bar's close ---
    for (const symbol of SYMBOLS) {
      const gi = indexByTime[symbol].get(t)
      if (gi === undefined) continue
      const close = intradayCandles[symbol][gi].close

      for (const position of [...openPositions]) {
        if (position.symbol !== symbol) continue
        const prevFillCount = position.fills.length
        const closed = checkAnyPositionAtBar(position, close, t, false, intradayCandles[symbol][gi])
        applyFillEffects(position, prevFillCount)
        if (closed) removeClosedPosition(position, t)
      }
    }

    // --- 2. Compute this bar's per-symbol signal for whichever symbols have data ---
    const perSymbolSignals: PerSymbolBar[] = []
    for (const symbol of SYMBOLS) {
      const gi = indexByTime[symbol].get(t)
      if (gi === undefined) continue

      const windowStart = Math.max(0, gi - ROLLING_WINDOW_BARS + 1)
      const window = intradayCandles[symbol].slice(windowStart, gi + 1)
      const closes = window.map(c => c.close)
      if (closes.length < 26) continue

      const signal = analyzeCandles(closes, MACD_CURL_LOOKBACK_BARS, RSI_DIVERGENCE_LOOKBACK_BARS, HISTOGRAM_DECELERATION_BARS)

      // Histogram history for the momentum-reset gate - tracked regardless
      // of whether a signal fired this bar, same as live's
      // indicator_snapshots (recorded every scan, not just on a fire).
      const macdData = calculateMACD(closes)
      const latestHistogram = macdData[macdData.length - 1]?.histogram
      if (latestHistogram !== undefined) {
        histogramHistoryBySymbol[symbol].push({ timeIso: t, histogram: latestHistogram })
      }

      if (!signal) continue

      const atrValues = calculateATR(window.map(c => c.high), window.map(c => c.low), closes, 14)
      // Trend-day regime filter (2026-07-23, opt-in via --div-adx-trend-gate)
      // - see confidenceModifiers.ts-adjacent reasoning: DIV's thesis is an
      // anticipatory reversal off a decelerating MACD histogram, which reads
      // identically whether it's a real turn or just a shallow pause inside
      // a strong sustained trend (found live 2026-07-23: 10 straight bullish
      // DIV entries into a real gap-down-and-continue morning, all stopped
      // out). ADX measures trend STRENGTH regardless of direction - high
      // ADX means "real trend underway," a different axis than the
      // direction-based daily-EMA/MTF-RSI checks.
      const adxValues = calculateADX(window.map(c => c.high), window.map(c => c.low), closes, 14)
      const latestAdx = adxValues[adxValues.length - 1]
      const dayKey = nyDateKey(t)
      const dayStart = dayStartIndex[symbol].get(dayKey) ?? gi
      const sessionCandlesSoFar = intradayCandles[symbol].slice(dayStart, gi + 1)

      perSymbolSignals.push({
        symbol,
        rsiDivergence: signal.rsiDivergence,
        macdCurl: signal.macdCurl,
        histogramDeceleration: signal.histogramDeceleration,
        entryPrice: signal.entryPrice,
        target50EMA: signal.target50EMA,
        atr: atrValues[atrValues.length - 1] ?? null,
        adx: latestAdx?.adx ?? null,
        adxDirection: latestAdx ? (latestAdx.pdi > latestAdx.mdi ? 'bullish' : 'bearish') : null,
        histogramExpansion: detectHistogramExpansion(macdData, HISTOGRAM_EXPANSION_BARS),
        window,
        sessionCandlesSoFar,
        globalIndex: gi,
        emaBreakoutScore: scoreEmaBreakout(window)
      })
    }

    if (perSymbolSignals.length === 0) continue

    const dailyAsOf = (symbol: Symbol) => dailyIndexByDateKey[symbol].get(nyDateKey(t)) ?? 0

    // --- 3. Full confluence (TTTF/DTTF/STTF) ---
    const signalResults = perSymbolSignals.filter(s => s.rsiDivergence && s.rsiDivergence === s.macdCurl)
    const triggeredIndices = signalResults.map(r => r.symbol)
    let fullConfluenceFired = false

    if (signalResults.length > 0) {
      fullConfluenceFired = true
      const ttfStatus = triggeredIndices.length === 3 ? 'TTTF' : triggeredIndices.length === 2 ? 'DTTF' : 'STTF'
      const baseConfidence = ttfStatus === 'TTTF' ? 0.95 : ttfStatus === 'DTTF' ? 0.75 : 0.55
      const representative = signalResults[0]
      const dailyLevels = dailyLevelsAsOf(dailyCandles[representative.symbol], dailyAsOf(representative.symbol))
      const patternMatch = detectCandlestickPattern(representative.sessionCandlesSoFar)
      const openingRange = openingRangeFor(representative.sessionCandlesSoFar)
      const orbDirection = detectORBBreakout(representative.sessionCandlesSoFar, openingRange?.orh ?? null, openingRange?.orl ?? null)
      const confidence = applyConfidenceModifiers(baseConfidence, {
        direction: representative.rsiDivergence as 'bullish' | 'bearish',
        dailyEma50: dailyLevels?.dailyEma50 ?? null,
        dailyEma200: dailyLevels?.dailyEma200 ?? null,
        candlestickDirection: patternMatch?.direction ?? null,
        orbBreakoutDirection: orbDirection,
        vixChangePct: null,
        now,
        chopZoneStartMinutes, chopZoneEndMinutes
        // Found testing 2026-07-23: --mtf-rsi-modifier applied here too
        // (TTTF/DTTF/STTF) helped DIV but meaningfully HURT DTTF (-$1,493
        // over the same window) - scoped to DIV only below instead. See
        // that call site's comment for the isolated DIV-only result.
      })

      for (const r of signalResults) {
        const direction = r.rsiDivergence as 'bullish' | 'bearish'
        const leg = makeLeg(ttfStatus, r.symbol, direction, confidence, now, r.entryPrice, r.target50EMA, r.atr)
        legs.push(leg)
        openLegsBySymbol[r.symbol].push(leg)
        attemptGatedEntry(ttfStatus, r.symbol, direction, confidence, now, r.entryPrice, r.target50EMA, r.globalIndex)
      }
    }

    // --- 4. DIV ---
    if (!fullConfluenceFired) {
      for (const direction of ['bullish', 'bearish'] as const) {
        const divergent = perSymbolSignals.filter(s => s.rsiDivergence === direction && s.histogramDeceleration === direction)
        if (divergent.length < 1) continue

        const representative = divergent.find(s => s.symbol === 'SPY') || divergent[0]
        const dailyLevels = dailyLevelsAsOf(dailyCandles[representative.symbol], dailyAsOf(representative.symbol))
        const patternMatch = detectCandlestickPattern(representative.sessionCandlesSoFar)
        const openingRange = openingRangeFor(representative.sessionCandlesSoFar)
        const orbDirection = detectORBBreakout(representative.sessionCandlesSoFar, openingRange?.orh ?? null, openingRange?.orl ?? null)
        const baseConfidence = divergent.length === 3 ? 0.80 : divergent.length === 2 ? 0.65 : 0.50
        // Found live 2026-07-23: a cluster of bullish DIV alerts (0.96-0.98
        // confidence) fired straight into a gap-down-and-continue morning -
        // all 10 real entries taken that day stopped out. The daily
        // trend (SPY/QQQ/IWM all in a standing multi-month bullish EMA50>
        // EMA200 trend) agreed with DIV's bullish reversal call and got a
        // 1.15x bonus, even though DIV's whole thesis is an ANTICIPATED
        // short-horizon reversal - a signal type that's often, by
        // construction, fighting the immediate move right up until it
        // isn't. The daily trend says nothing about whether THIS bar's dip
        // actually reverses. Opt-in via --div-no-trend-modifier, DIV only -
        // TTTF/DTTF/STTF/IV/ORB unaffected.
        const confidence = applyConfidenceModifiers(baseConfidence, {
          direction,
          dailyEma50: divNoTrendModifier ? null : (dailyLevels?.dailyEma50 ?? null),
          dailyEma200: divNoTrendModifier ? null : (dailyLevels?.dailyEma200 ?? null),
          candlestickDirection: patternMatch?.direction ?? null,
          orbBreakoutDirection: orbDirection,
          vixChangePct: null,
          now,
          chopZoneStartMinutes, chopZoneEndMinutes,
          higherTimeframeRsi: mtfRsiModifier ? higherTimeframeRsiAt(intradayCandles[representative.symbol], representative.globalIndex) : undefined
        })

        // Phase 1 legs stay ungated regardless (matches every other flag in
        // this file - Phase 1 is meant to show what fired regardless of
        // whether the real bot would have traded it). Only Phase 2's real
        // entry attempt is blocked on a trend day.
        const adxTrendDayBlock = divAdxTrendGate !== undefined && representative.adx !== null && representative.adx >= divAdxTrendGate

        for (const s of divergent) {
          const leg = makeLeg('DIV', s.symbol, direction, confidence, now, s.entryPrice, s.target50EMA, s.atr)
          legs.push(leg)
          openLegsBySymbol[s.symbol].push(leg)
          if (!adxTrendDayBlock) attemptGatedEntry('DIV', s.symbol, direction, confidence, now, s.entryPrice, s.target50EMA, s.globalIndex)
        }
      }
    }

    // --- 5. IV ---
    if (!fullConfluenceFired) {
      for (const direction of ['bullish', 'bearish'] as const) {
        const directional = perSymbolSignals.filter(s => s.macdCurl === direction)
        if (directional.length < 2) continue

        const representative = directional.find(s => s.symbol === 'SPY') || directional[0]
        const levels = supportResistanceLevelsAsOf(dailyCandles[representative.symbol], dailyAsOf(representative.symbol), representative.sessionCandlesSoFar)
        const ivResult = detectIVSignal(direction, representative.entryPrice, levels, directional.map(s => s.symbol), representative.sessionCandlesSoFar)
        if (!ivResult) continue

        const patternMatch = detectCandlestickPattern(representative.sessionCandlesSoFar)
        const orbDirection = detectORBBreakout(representative.sessionCandlesSoFar, levels.orh, levels.orl)
        const confidence = applyConfidenceModifiers(ivResult.confidence, {
          direction,
          dailyEma50: levels.dailyEma50,
          dailyEma200: levels.dailyEma200,
          candlestickDirection: patternMatch?.direction ?? null,
          orbBreakoutDirection: orbDirection,
          vixChangePct: null,
          now,
          chopZoneStartMinutes, chopZoneEndMinutes
        })

        for (const s of directional) {
          const legStop = stopLossFor(direction, s.entryPrice, s.atr)
          const legTarget = continuationTargetPrice(direction, s.entryPrice, legStop)
          const leg = makeLeg('IV', s.symbol, direction, confidence, now, s.entryPrice, legTarget, s.atr)
          legs.push(leg)
          openLegsBySymbol[s.symbol].push(leg)
          attemptGatedEntry('IV', s.symbol, direction, confidence, now, s.entryPrice, legTarget, s.globalIndex)
        }
      }
    }

    // --- 6. ORB ---
    if (!fullConfluenceFired) {
      for (const direction of ['bullish', 'bearish'] as const) {
        const candidateSignals = perSymbolSignals.map(s => ({ symbol: s.symbol, macdCurl: s.macdCurl, candles: s.sessionCandlesSoFar }))
        const qualifyingSymbols = filterORBCandidates(candidateSignals, direction, openingRangeFor)
        if (qualifyingSymbols.length < 1) continue

        const candidates = perSymbolSignals.filter(s => qualifyingSymbols.includes(s.symbol))
        const representative = candidates.find(s => s.symbol === 'SPY') || candidates[0]
        const dailyLevels = dailyLevelsAsOf(dailyCandles[representative.symbol], dailyAsOf(representative.symbol))
        const dailyAligned = isDailyTrendAligned(direction, dailyLevels?.dailyEma50 ?? null, dailyLevels?.dailyEma200 ?? null)
        const intradayAligned = orbIntradayVwapGate &&
          isIntradayVwapAligned(direction, representative.entryPrice, sessionVWAPFor(representative.sessionCandlesSoFar))
        if (!dailyAligned && !intradayAligned) continue

        const patternMatch = detectCandlestickPattern(representative.sessionCandlesSoFar)
        const confidence = applyConfidenceModifiers(orbBaseConfidence(qualifyingSymbols.length), {
          direction,
          dailyEma50: null,
          dailyEma200: null,
          candlestickDirection: patternMatch?.direction ?? null,
          orbBreakoutDirection: null,
          vixChangePct: null,
          now,
          chopZoneStartMinutes, chopZoneEndMinutes
        })

        for (const s of candidates) {
          const legStop = stopLossFor(direction, s.entryPrice, s.atr)
          const legTarget = continuationTargetPrice(direction, s.entryPrice, legStop)
          const leg = makeLeg('ORB', s.symbol, direction, confidence, now, s.entryPrice, legTarget, s.atr)
          legs.push(leg)
          openLegsBySymbol[s.symbol].push(leg)
          attemptGatedEntry('ORB', s.symbol, direction, confidence, now, s.entryPrice, legTarget, s.globalIndex)
        }
      }
    }

    // --- 7. ADXC (ADX-confirmed trend continuation, prototype 2026-07-24) ---
    // Doesn't exist at all unless --adxc-min-adx is passed. Requires, per
    // symbol: ADX strength >= threshold, the +DI/-DI split agreeing with
    // direction, a fresh session extreme in that direction (an ACTIVE
    // continuation, not a stalled trend), and an expanding MACD histogram
    // (the mirror image of DIV's decelerating one). Two looser variants of
    // the histogram/extreme checks were tried and reverted - see the
    // detector functions' header comment for why. Reuses ORB's index-count
    // confidence tiering and continuationTargetPrice/stopLossFor - same
    // "continuation, not reversal" trade shape as ORB, just gated on trend
    // STRENGTH (ADX) instead of an opening-range breakout.
    if (adxcMinAdx !== undefined && !fullConfluenceFired) {
      for (const direction of ['bullish', 'bearish'] as const) {
        const qualifying = perSymbolSignals.filter(s =>
          s.adx !== null && s.adx >= adxcMinAdx &&
          s.adxDirection === direction &&
          s.histogramExpansion === direction &&
          isFreshSessionExtreme(direction, s.entryPrice, s.sessionCandlesSoFar)
        )
        if (qualifying.length < 1) continue

        const representative = qualifying.find(s => s.symbol === 'SPY') || qualifying[0]
        const patternMatch = detectCandlestickPattern(representative.sessionCandlesSoFar)
        const confidence = applyConfidenceModifiers(orbBaseConfidence(qualifying.length), {
          direction,
          dailyEma50: null,
          dailyEma200: null,
          candlestickDirection: patternMatch?.direction ?? null,
          orbBreakoutDirection: null,
          vixChangePct: null,
          now,
          chopZoneStartMinutes, chopZoneEndMinutes
        })

        for (const s of qualifying) {
          const legStop = stopLossFor(direction, s.entryPrice, s.atr)
          const legTarget = continuationTargetPrice(direction, s.entryPrice, legStop)
          const leg = makeLeg('ADXC', s.symbol, direction, confidence, now, s.entryPrice, legTarget, s.atr)
          legs.push(leg)
          openLegsBySymbol[s.symbol].push(leg)
          attemptGatedEntry('ADXC', s.symbol, direction, confidence, now, s.entryPrice, legTarget, s.globalIndex)
        }
      }
    }

    // --- 8. EMAB (EMA9/21 breakout continuation, prototype 2026-08-10) ---
    // Doesn't exist at all unless --emab-min-score is passed. Per symbol:
    // server/emaBreakout.ts's scoreEmaBreakout already does the full
    // trend/entry/risk-reward scoring off the same walk-forward-safe window
    // computed above (no lookahead) - this block just filters on the
    // resulting score/direction and requires entryPoints>0 AND
    // riskRewardPoints>0 in addition to the score threshold (the "all three
    // sub-scores must be >0" requirement isn't implied by the score gate
    // alone - e.g. trend(50)+riskReward(10)+nothing-else could theoretically
    // clear a low threshold with zero entry confirmation). Reuses ORB's
    // index-count confidence tiering (same continuation trade shape - a
    // structure-based stop instead of ATR is this signal's only real
    // difference from ADXC/ORB) rather than inventing a new confidence
    // scale from the 0-100 score directly.
    if (emabMinScore !== undefined && !fullConfluenceFired) {
      for (const direction of ['bullish', 'bearish'] as const) {
        const qualifying = perSymbolSignals.filter(s =>
          s.emaBreakoutScore !== null &&
          s.emaBreakoutScore.direction === direction &&
          s.emaBreakoutScore.score >= emabMinScore &&
          s.emaBreakoutScore.entryPoints > 0 &&
          s.emaBreakoutScore.riskRewardPoints > 0
        )
        if (qualifying.length < 1) continue

        const representative = qualifying.find(s => s.symbol === 'SPY') || qualifying[0]
        const patternMatch = detectCandlestickPattern(representative.sessionCandlesSoFar)
        const confidence = applyConfidenceModifiers(orbBaseConfidence(qualifying.length), {
          direction,
          dailyEma50: null,
          dailyEma200: null,
          candlestickDirection: patternMatch?.direction ?? null,
          orbBreakoutDirection: null,
          vixChangePct: null,
          now,
          chopZoneStartMinutes, chopZoneEndMinutes
        })

        for (const s of qualifying) {
          // riskRewardPoints > 0 (checked in the qualifying filter above)
          // guarantees scoreEmaBreakout resolved both a stop and a target -
          // see server/emaBreakout.ts.
          const legStop = s.emaBreakoutScore!.stopLoss!
          const legTarget = s.emaBreakoutScore!.target!
          const leg = makeLeg('EMAB', s.symbol, direction, confidence, now, s.entryPrice, legTarget, s.atr, legStop)
          legs.push(leg)
          openLegsBySymbol[s.symbol].push(leg)
          attemptGatedEntry('EMAB', s.symbol, direction, confidence, now, s.entryPrice, legTarget, s.globalIndex)
        }
      }
    }

    // --- 9. PBC (Pullback Confluence, prototype 2026-08-11) ---
    // Doesn't exist at all unless --pbc-min-score is passed. Alert-only in
    // real life (PBC is in DISABLED_SIGNAL_TYPES, api/cron/execute-alerts.ts)
    // - traded here anyway so the backtest can read a real win-rate/entry-
    // count number before it starts alerting daily, same discipline as every
    // other prototype in this file. Single-symbol structural setup, not a
    // cross-index confluence thesis - each symbol scored independently.
    if (pbcMinScore !== undefined) {
      for (const symbol of SYMBOLS) {
        const symbolSignal = perSymbolSignals.find(s => s.symbol === symbol)
        if (!symbolSignal) continue

        const dailyLevels = dailyLevelsAsOf(dailyCandles[symbol], dailyAsOf(symbol))
        const vwap = sessionVWAPFor(symbolSignal.sessionCandlesSoFar)

        for (const direction of ['bullish', 'bearish'] as const) {
          const pbc = detectPullbackConfluence(symbolSignal.window, direction, dailyLevels?.dailyEma50 ?? null, dailyLevels?.dailyEma200 ?? null, vwap)
          if (!pbc || pbc.score < pbcMinScore) continue

          const leg = makeLeg('PBC', symbol, direction, pbc.score / 100, now, pbc.entryPrice, pbc.target, symbolSignal.atr, pbc.stopLoss)
          legs.push(leg)
          openLegsBySymbol[symbol].push(leg)
          attemptGatedEntry('PBC', symbol, direction, pbc.score / 100, now, pbc.entryPrice, pbc.target, symbolSignal.globalIndex)
        }
      }
    }

    // --- 10. REM (Remora false-breakout/bounce, prototype 2026-08-11) ---
    // Doesn't exist at all unless --remora-min-score is passed. Alert-only
    // in real life (REM is in DISABLED_SIGNAL_TYPES) - traded here anyway
    // so the backtest can read a real win-rate/entry-count number before it
    // starts alerting daily. Single-symbol contrarian setup, same
    // independence as PBC above.
    if (remoraMinScore !== undefined) {
      for (const symbol of SYMBOLS) {
        const symbolSignal = perSymbolSignals.find(s => s.symbol === symbol)
        if (!symbolSignal) continue

        const vwap = sessionVWAPFor(symbolSignal.sessionCandlesSoFar)

        for (const direction of ['bullish', 'bearish'] as const) {
          const rem = detectRemoraSetup(symbolSignal.window, direction, vwap, remoraReversalBodyPct)
          if (!rem || rem.score < remoraMinScore) continue

          const leg = makeLeg('REM', symbol, direction, rem.score / 100, now, rem.entryPrice, rem.target, symbolSignal.atr, rem.stopLoss)
          legs.push(leg)
          openLegsBySymbol[symbol].push(leg)
          attemptGatedEntry('REM', symbol, direction, rem.score / 100, now, rem.entryPrice, rem.target, symbolSignal.globalIndex)
        }
      }
    }

    // --- 11. CCI (CCI(20) +-100 reset/reversal, prototype 2026-08-23) ---
    // Doesn't exist at all unless --cci-min-score is passed. Tests a
    // trading friend's stated thesis (see server/cciReset.ts's header):
    // CCI crossing back through +-100 as an earlier, higher-frequency
    // "reset" trigger than waiting for RSI/MACD/double-bottom confluence,
    // sized as a quick 1R scalp by default rather than this app's usual
    // 2R continuation hold. Single-symbol setup, same independence as
    // PBC/REM above.
    if (cciMinScore !== undefined) {
      for (const symbol of SYMBOLS) {
        const symbolSignal = perSymbolSignals.find(s => s.symbol === symbol)
        if (!symbolSignal) continue

        const dailyLevels = dailyLevelsAsOf(dailyCandles[symbol], dailyAsOf(symbol))

        for (const direction of ['bullish', 'bearish'] as const) {
          const cci = detectCciReset(symbolSignal.window, direction, dailyLevels?.dailyEma50 ?? null, dailyLevels?.dailyEma200 ?? null, cciTargetRMultiple ?? 1, cciRequireVolumeConfirmation)
          if (!cci || cci.score < cciMinScore) continue

          const leg = makeLeg('CCI', symbol, direction, cci.score / 100, now, cci.entryPrice, cci.target, symbolSignal.atr, cci.stopLoss)
          legs.push(leg)
          openLegsBySymbol[symbol].push(leg)
          attemptGatedEntry('CCI', symbol, direction, cci.score / 100, now, cci.entryPrice, cci.target, symbolSignal.globalIndex)
        }
      }
    }

    for (const symbol of SYMBOLS) {
      const gi = indexByTime[symbol].get(t)
      if (gi !== undefined) lastCloseBySymbol[symbol] = intradayCandles[symbol][gi].close
    }
    lastBarTimeIso = t
  }

  // Anything still open at the end of the backtest window is unresolved -
  // counted separately, not folded into win rate/P&L.
  for (const symbol of SYMBOLS) {
    for (const leg of openLegsBySymbol[symbol]) leg.status = 'open'
  }
  for (const position of openPositions) executedPositions.push(position) // status stays 'open'

  console.log(`\nEvaluated ${barsEvaluated} bars, generated ${legs.length} ungated signal legs (Phase 1).\n`)

  // --- Phase 1: ungated signal-level table ---
  const byType = new Map<string, BacktestLeg[]>()
  for (const leg of legs) {
    if (!byType.has(leg.ttfStatus)) byType.set(leg.ttfStatus, [])
    byType.get(leg.ttfStatus)!.push(leg)
  }

  console.log('--- Phase 1: signal-level (ungated, no entry gates or capital constraints) ---')
  const rows: string[] = []
  rows.push('Type     Legs   TargetHit  StoppedOut  Expired  Open  WinRate  AvgConfidence')
  for (const [type, typeLegs] of [...byType.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const hit = typeLegs.filter(l => l.status === 'target_hit').length
    const stopped = typeLegs.filter(l => l.status === 'stopped_out').length
    const expired = typeLegs.filter(l => l.status === 'expired').length
    const open = typeLegs.filter(l => l.status === 'open').length
    const resolved = hit + stopped
    const winRate = resolved > 0 ? ((hit / resolved) * 100).toFixed(1) + '%' : '—'
    const avgConf = (typeLegs.reduce((a, l) => a + l.confidence, 0) / typeLegs.length).toFixed(2)
    rows.push(`${type.padEnd(8)} ${String(typeLegs.length).padEnd(6)} ${String(hit).padEnd(10)} ${String(stopped).padEnd(11)} ${String(expired).padEnd(8)} ${String(open).padEnd(5)} ${winRate.padEnd(8)} ${avgConf}`)
  }
  console.log(rows.join('\n'))

  // --- Phase 1b: ungated, fixed-$-risk SHARE P&L (no options decay) ---
  console.log(`\n--- Phase 1b: same legs traded as shares instead of options (flat $${SHARE_MODE_RISK_DOLLARS} risk/trade, no theta/premium model) ---`)
  const shareRows: string[] = []
  shareRows.push('Type     Trades  TotalPnL     AvgPnL/trade  WinRate($)')
  for (const [type, bucket] of [...sharePnlByType.entries()].sort((a, b) => b[1].trades - a[1].trades)) {
    const avgPnl = bucket.trades > 0 ? bucket.totalPnl / bucket.trades : 0
    const winRate = bucket.trades > 0 ? ((bucket.wins / bucket.trades) * 100).toFixed(1) + '%' : '—'
    shareRows.push(`${type.padEnd(8)} ${String(bucket.trades).padEnd(7)} $${bucket.totalPnl.toFixed(0).padEnd(11)} $${avgPnl.toFixed(0).padEnd(12)} ${winRate}`)
  }
  console.log(shareRows.join('\n'))

  // --- Phase 2: gated, portfolio-aware execution table ---
  console.log('\n--- Phase 2: gated execution against a shared simulated account (modeled premiums) ---')
  const byTypeExecuted = new Map<string, SimPosition[]>()
  for (const position of executedPositions) {
    if (!byTypeExecuted.has(position.ttfStatus)) byTypeExecuted.set(position.ttfStatus, [])
    byTypeExecuted.get(position.ttfStatus)!.push(position)
  }

  const pnlRows: string[] = []
  pnlRows.push('Type     Entries  Closed  Open  TotalPnL     AvgPnL/entry  WinRate($)')
  let grandTotalPnl = 0
  for (const [type, positions] of [...byTypeExecuted.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const closed = positions.filter(p => p.status === 'closed')
    const open = positions.filter(p => p.status === 'open')
    const totalPnl = closed.reduce((sum, p) => sum + p.realizedPnl, 0)
    const avgPnl = closed.length > 0 ? totalPnl / closed.length : 0
    const winners = closed.filter(p => p.realizedPnl > 0).length
    const dollarWinRate = closed.length > 0 ? ((winners / closed.length) * 100).toFixed(1) + '%' : '—'
    grandTotalPnl += totalPnl
    pnlRows.push(`${type.padEnd(8)} ${String(positions.length).padEnd(8)} ${String(closed.length).padEnd(7)} ${String(open.length).padEnd(5)} $${totalPnl.toFixed(0).padEnd(11)} $${avgPnl.toFixed(0).padEnd(12)} ${dollarWinRate}`)
  }
  console.log(pnlRows.join('\n'))

  console.log(`\nTotal entries executed: ${executedPositions.length} | peak concurrent positions: ${peakConcurrentPositions}`)
  if (realPremiumSource) console.log(`Real option entries: ${realPremiumSource.entriesFilled} filled, ${realPremiumSource.entriesNoTrade} skipped (no trade within the entry window)${realPremiumSource.missingContracts().length ? ` - ${realPremiumSource.missingContracts().length} contracts never loaded, e.g. ${realPremiumSource.missingContracts().slice(0, 3).join(', ')}` : ''}`)
  console.log(`Realized P&L: $${grandTotalPnl.toFixed(0)} | Final simulated equity: $${simEquity.toFixed(0)} (started at $${SIM_STARTING_EQUITY})`)

  console.log('\nEntries skipped by gate:')
  for (const [reason, count] of [...skippedByReason.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${reason}: ${count}`)
  }

  if (dailyLossLimitPct !== undefined) {
    console.log(`\nDaily loss circuit breaker tripped on ${dailyLossLimitHitByDay.size} of ${new Set(clockBars.map(c => nyDateKey(c.datetime))).size} trading days`)
  }

  const capTag = maxDailyCapitalBudget !== undefined ? `capUSD${maxDailyCapitalBudget}` : `cap${maxDailyEntries === Infinity ? 'none' : maxDailyEntries}`
  const strategyTag = `hs${((hardStopPctOverride ?? 0.25) * 100).toFixed(0)}_${tierPlanLabel}_${capTag}${orbIntradayVwapGate ? '_orbvwap' : ''}${hardStopPctByType?.ORB ? `_orbstop${(hardStopPctByType.ORB * 100).toFixed(0)}` : ''}${dailyLossLimitPct !== undefined ? `_dll${(dailyLossLimitPct * 100).toFixed(0)}` : ''}${orbMinConfidenceOverride !== undefined ? `_orbconf${(orbMinConfidenceOverride * 100).toFixed(0)}` : ''}${divMinConfidenceOverride !== undefined ? `_divconf${(divMinConfidenceOverride * 100).toFixed(0)}` : ''}${quietOpenUntilMinutes !== undefined ? `_quiet${quietOpenUntilLabel.replace(':', '')}` : ''}${quarterHourConfidenceDiscount !== undefined ? `_qhdiscount${(quarterHourConfidenceDiscount * 100).toFixed(0)}` : ''}${quarterHourEntryFilterMinutes !== undefined ? `_qhfilter${quarterHourEntryFilterMinutes}` : ''}${orbQuarterHourDiscount !== undefined ? `_orbqhdiscount${(orbQuarterHourDiscount * 100).toFixed(0)}` : ''}${rebalanceCapitalPriority ? '_rebalance' : ''}${disabledTypes ? `_disable${[...disabledTypes].join('')}` : ''}${tttfCutoffMinutes !== undefined ? `_tttfcutoff${tttfCutoffMinutes}` : ''}${lastCallMinConfidence !== undefined ? `_lastcall${(lastCallMinConfidence * 100).toFixed(0)}` : ''}${divNoTrendModifier ? '_divnotrend' : ''}${mtfRsiModifier ? '_mtfrsi' : ''}${divAdxTrendGate !== undefined ? `_divadx${divAdxTrendGate}` : ''}${adxcMinAdx !== undefined ? `_adxc${adxcMinAdx}` : ''}${tttfMomentumResetGate ? '_tttfmomreset' : ''}${emabMinScore !== undefined ? `_emab${emabMinScore}` : ''}${pbcMinScore !== undefined ? `_pbc${pbcMinScore}` : ''}${divJointResetGate ? '_divjointreset' : ''}${remoraMinScore !== undefined ? `_rem${remoraMinScore}` : ''}${cciMinScore !== undefined ? `_cci${cciMinScore}_r${cciTargetRMultiple ?? 1}${cciRequireVolumeConfirmation ? '_vol' : ''}` : ''}${strikeOtmOffset !== undefined ? `_strikeotm${strikeOtmOffset}` : ''}${divStrikeOtmOffset !== undefined ? `_divstrikeotm${divStrikeOtmOffset}` : ''}${chopZoneStartMinutes !== undefined && chopZoneEndMinutes !== undefined ? `_chop${chopLabel.replace(/:/g, '')}` : ''}${realOptions ? `_realopt${Math.round(optionHaircut * 100)}` : ''}${fixedSizing ? '_fixed' : ''}${shareExecution ? '_shares' : ''}${optionExitUnderlying ? '_uexit' : ''}${optionDte ? `_dte${optionDte}` : ''}${intrabarExits ? '_intrabar' : ''}`

  mkdirSync('backtest_out', { recursive: true })
  const outFile = `backtest_out/${start}_to_${end}_${strategyTag}.json`
  writeFileSync(outFile, JSON.stringify({
    start, end, barsEvaluated, legs, executedPositions,
    strategy: { hardStopPct: hardStopPctOverride ?? 0.25, tierPlan: tierPlanLabel, maxDailyEntries: maxDailyEntries === Infinity ? null : maxDailyEntries },
    summary: { grandTotalPnl, finalEquity: simEquity, peakConcurrentPositions, skippedByReason: Object.fromEntries(skippedByReason) }
  }, null, 1))
  console.log(`\nFull detail written to ${outFile}`)
}

export const run = main
