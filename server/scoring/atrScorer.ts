// Phase 1 outcome scorer (Koala rules). Pure functions only: no DB, no network,
// so the live cron, the rescore script, the human-log script and the external
// alert importer all run exactly the same code. Thresholds: ./config.ts.
//
// RULES
//  ATR      14-period Wilder ATR on 5-minute REGULAR candles (built from 1m
//           bars), using only 5m bars fully closed before the alert. Frozen.
//  Levels   TPk = entry + s*tpAtr[k]*ATR, stop = entry - s*stopAtr*ATR,
//           s = +1 long / -1 short. 1R = stopAtr*ATR.
//  Window   1m bars starting at or after the alert (the bar the alert fired
//           inside is skipped: part of it happened before the alert), through
//           alert + windowMin, cut at the session close.
//  WIN      TP1 touched before the stop.  LOSS  stop touched first.
//           A single 1m bar touching both TP1 and the stop = LOSS (worst
//           case), flagged sameBarTie.
//  NO RESULT neither touched. reason 'session_close' when the window runs
//           past the close (Koala's definition), 'window_end' when the 30
//           minutes ran out before the close (not covered by Koala's rules;
//           reported separately so it can be reclassified).
//  max TP   highest TP touched before the ORIGINAL stop or the window end.
//           A bar that touches a higher TP and the stop counts as the stop.
//  MFE/MAE  best/worst excursion over the whole window, in ATR units
//           (MAE is positive when price went against the trade).
//
// R MULTIPLES (1R = stopAtr * ATR)
//  flat:   whole position closed at TP1 or the stop.
//            win  -> +tpAtr[0]/stopAtr  (= +0.5R)
//            loss -> -1R
//            no result -> marked to market at the last window bar's close:
//                         s * (close - entry) / 1R
//  scaled: thirds closed at TP1, TP2, TP3; after TP1 fills, the stop on the
//          remaining thirds moves to breakeven (entry).
//            loss before TP1 -> -1R
//            each TPk filled -> +1/3 * tpAtr[k]/stopAtr
//            breakeven stop  -> remaining thirds close at 0R. Checked from the
//                               bar AFTER the TP1 bar; a later bar touching
//                               breakeven and a higher TP counts as breakeven.
//            window end      -> remaining thirds marked to market as above.
//          e.g. TP1 then BE = 1/3*0.5 = +0.167R; TP1+TP2 then BE = +0.5R;
//               all three = 1/3*(0.5+1+1.5) = +1.0R.
import { SCORING } from './config.js'

export interface Bar1m {
  t: number // bar start, epoch ms
  o: number
  h: number
  l: number
  c: number
}

export type Direction = 'bullish' | 'bearish'
export type Outcome = 'win' | 'loss' | 'no_result'

const MIN = 60_000

// Wilder ATR, same as TradingView ta.atr: TR of the first bar is high-low,
// RMA seeded with the simple mean of the first `period` TRs.
export const wilderAtr = (bars: Array<{ h: number; l: number; c: number }>, period: number): number | null => {
  if (bars.length < period) return null
  const tr = bars.map((b, i) => i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)))
  let atr = tr.slice(0, period).reduce((a, b) => a + b, 0) / period
  for (let i = period; i < tr.length; i++) atr = (atr * (period - 1) + tr[i]) / period
  return atr
}

// 1m regular-session bars -> N-minute bars on the clock grid (9:30 ET sits on
// every 5m grid since ET offsets are whole hours). Input must already be
// regular-session only and sorted.
export const resampleBars = (bars: Bar1m[], minutes: number): Bar1m[] => {
  const out: Bar1m[] = []
  const span = minutes * MIN
  for (const b of bars) {
    const t = Math.floor(b.t / span) * span
    const last = out[out.length - 1]
    if (last && last.t === t) {
      last.h = Math.max(last.h, b.h)
      last.l = Math.min(last.l, b.l)
      last.c = b.c
    } else {
      out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c })
    }
  }
  return out
}

// ATR frozen at the alert: only higher-timeframe bars whose full span ended
// at or before alertMs.
export const atrAtAlert = (regularBars1m: Bar1m[], alertMs: number, cfg = SCORING): number | null => {
  const span = cfg.atrTimeframeMin * MIN
  const closed = resampleBars(regularBars1m.filter(b => b.t < alertMs), cfg.atrTimeframeMin).filter(b => b.t + span <= alertMs)
  return wilderAtr(closed, cfg.atrPeriod)
}

export interface ScoreInput {
  direction: Direction
  entry: number
  alertMs: number
  atr: number
  sessionCloseMs: number
  bars: Bar1m[] // 1m bars of the alert's session (anything outside the window is ignored)
}

export interface ScoreResult {
  outcome: Outcome
  noResultReason: 'window_end' | 'session_close' | null
  tp1: number
  tp2: number
  tp3: number
  stop: number
  maxTpReached: 0 | 1 | 2 | 3
  timeToOutcomeSec: number | null
  mfeAtr: number | null
  maeAtr: number | null
  rScaled: number
  rFlat: number
  sameBarTie: boolean
  windowEndMs: number
  barsInWindow: number
}

export const scoreAlert = (input: ScoreInput, cfg = SCORING): ScoreResult => {
  const { direction, entry, alertMs, atr, sessionCloseMs } = input
  const s = direction === 'bullish' ? 1 : -1
  const oneR = cfg.stopAtr * atr
  const tpDist = cfg.tpAtr.map(k => k * atr)
  const tps = tpDist.map(d => entry + s * d)
  const stop = entry - s * oneR

  const windowEndMs = alertMs + cfg.windowMin * MIN
  const effectiveEnd = Math.min(windowEndMs, sessionCloseMs)
  const firstBarStart = Math.ceil(alertMs / MIN) * MIN
  const window = input.bars.filter(b => b.t >= firstBarStart && b.t < effectiveEnd).sort((a, b) => a.t - b.t)

  let outcome: Outcome | null = null
  let sameBarTie = false
  let timeToOutcomeSec: number | null = null
  let maxTp = 0
  let trackingTp = true // max-TP tracking stops at the original stop
  let tpsFilled = 0 // scaled model
  let scaledRealized = 0
  let scaledOpen = true // remaining thirds still open
  let mfe = -Infinity
  let mae = -Infinity

  const tpsTouched = (fav: number) => tpDist.filter(d => fav >= d).length

  for (let i = 0; i < window.length; i++) {
    const b = window[i]
    const fav = s > 0 ? b.h - entry : entry - b.l
    const adv = s > 0 ? entry - b.l : b.h - entry
    mfe = Math.max(mfe, fav)
    mae = Math.max(mae, adv)
    const stopHit = adv >= oneR
    const touched = tpsTouched(fav)

    if (outcome === null) {
      if (stopHit) {
        outcome = 'loss'
        sameBarTie = touched >= 1
        timeToOutcomeSec = Math.round((b.t + MIN - alertMs) / 1000)
        trackingTp = false
        scaledOpen = false
      } else if (touched >= 1) {
        outcome = 'win'
        timeToOutcomeSec = Math.round((b.t + MIN - alertMs) / 1000)
        maxTp = touched
        for (; tpsFilled < touched; tpsFilled++) scaledRealized += cfg.tpAtr[tpsFilled] / cfg.stopAtr / 3
        if (tpsFilled === 3) scaledOpen = false
      }
      continue
    }

    if (outcome !== 'win') continue

    if (trackingTp) {
      if (stopHit) trackingTp = false
      else maxTp = Math.max(maxTp, touched)
    }

    if (scaledOpen) {
      if (adv >= 0) {
        scaledOpen = false // breakeven stop: remaining thirds close at 0R
      } else {
        for (; tpsFilled < touched; tpsFilled++) scaledRealized += cfg.tpAtr[tpsFilled] / cfg.stopAtr / 3
        if (tpsFilled === 3) scaledOpen = false
      }
    }
  }

  const lastClose = window.length ? window[window.length - 1].c : entry
  const markR = s * (lastClose - entry) / oneR
  const finalOutcome: Outcome = outcome ?? 'no_result'

  let rFlat: number
  let rScaled: number
  if (finalOutcome === 'loss') {
    rFlat = -1
    rScaled = -1
  } else if (finalOutcome === 'win') {
    rFlat = cfg.tpAtr[0] / cfg.stopAtr
    rScaled = scaledRealized + (scaledOpen ? (3 - tpsFilled) / 3 * markR : 0)
  } else {
    rFlat = markR
    rScaled = markR
  }

  return {
    outcome: finalOutcome,
    noResultReason: finalOutcome === 'no_result' ? (windowEndMs > sessionCloseMs ? 'session_close' : 'window_end') : null,
    tp1: tps[0],
    tp2: tps[1],
    tp3: tps[2],
    stop,
    maxTpReached: (finalOutcome === 'win' ? maxTp : 0) as 0 | 1 | 2 | 3,
    timeToOutcomeSec,
    mfeAtr: window.length ? mfe / atr : null,
    maeAtr: window.length ? mae / atr : null,
    rScaled,
    rFlat,
    sameBarTie,
    windowEndMs,
    barsInWindow: window.length
  }
}

// Setup chains: rows sorted by time; a row starts a new setup when the
// previous row with the same key is more than setupGapMin earlier.
export const markSetupStarts = <T extends { key: string; t: number }>(rows: T[], gapMin = SCORING.setupGapMin): Map<T, boolean> => {
  const last = new Map<string, number>()
  const out = new Map<T, boolean>()
  for (const r of [...rows].sort((a, b) => a.t - b.t)) {
    const prev = last.get(r.key)
    out.set(r, prev === undefined || r.t - prev > gapMin * MIN)
    last.set(r.key, r.t)
  }
  return out
}
