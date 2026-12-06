// Every threshold for the Phase 1 ATR scorer and data collection lives here.
// Match Koala's scoring exactly; change values here, never inline.

export const SCORING = {
  // ATR(14) on the 5-minute chart, REGULAR candles (never Heikin Ashi), built
  // from 1-minute SIP bars, using only 5m bars that had fully CLOSED before
  // the alert fired - frozen at the alert.
  atrPeriod: 14,
  atrTimeframeMin: 5,
  // Prior sessions of 5m bars loaded as ATR warm-up (Wilder smoothing needs
  // well over `atrPeriod` bars to settle).
  atrWarmupSessions: 2,

  tpAtr: [0.5, 1.0, 1.5] as const, // TP1/TP2/TP3 distance from entry, in ATR
  stopAtr: 1.0, // stop distance from entry, in ATR (this is 1R)

  windowMin: 30, // outcome window after the alert

  // Same 1m candle touches both TP1 and the stop -> LOSS (worst case).
  // Logged per row as same_bar_tie.
  sameBarTie: 'loss' as const,

  // Alerts from the same signal type + symbol + direction that fire within
  // this many minutes of the previous one belong to the same setup. Reports
  // count setups (the first row of each chain), not raw rows.
  setupGapMin: 15,

  // Free Alpaca data: SIP bars from the last 15 minutes aren't served, so a
  // window is only scored once it ended at least this long ago.
  sipDelayMin: 16,

  // How far back the live (cron) scorer looks for unscored legs.
  liveLookbackDays: 3,

  // Bumped whenever scoring rules change, so old rows can be told apart.
  scorerVersion: 1
}

export const OI_SNAPSHOT = {
  symbols: ['SPY', 'QQQ', 'IWM'] as const,
  maxDte: 30, // all expirations from today through today + maxDte calendar days
  // Strikes further than this from spot are dropped to keep the table small
  // (free-tier DB is 500 MB). Gamma that far out is negligible for GEX.
  strikeBandPct: 0.15,
  upsertBatch: 1000
}

// Breakeven win rate for the flat model: win = +0.5R, loss = -1R, so
// p * 0.5 = (1 - p) * 1  ->  p = 2/3.
export const FLAT_BREAKEVEN_WIN_RATE = 1 / (1 + SCORING.tpAtr[0] / SCORING.stopAtr)
