// Every threshold in the app lives in this one file (Phase 3 consolidation,
// 2026-12-06). Old config modules re-export from here.

// ---------------------------------------------------------------------------
// Phase 1: ATR outcome scorer + nightly data collection
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// Phase 2: which intraday signals are live
// ---------------------------------------------------------------------------
// Which intraday signals are live (Phase 2, 2026-12-05). Retiring a signal =
// enabled: false here + its code in archive/. Flipping a flag back on restores
// its alerts (the archived runner is imported only when enabled).
//
// Execution is NOT controlled here: execute-alerts.ts's DISABLED_SIGNAL_TYPES
// still decides what can trade (only DIV can). Re-enabling an alert type here
// does not make it tradeable.
export const SIGNALS = {
  DIV: { enabled: true }, // live alert + live execution
  // Retired 2026-12-05 (Phase 1 ATR rescore, setups): all negative average R.
  TTTF: { enabled: false }, // n=84,   -0.052R flat
  DTTF: { enabled: false }, // n=235,  -0.155R flat
  STTF: { enabled: false }, // n=388,  -0.060R flat
  IV: { enabled: false }, //   n=1523, -0.035R flat
  ORB: { enabled: false }, //  n=352,  -0.047R flat
  PBC: { enabled: false }, //  n=13 (< 50), 12 setups in 5 months
  REM: { enabled: false } //   n=0
} as const

// A2: TTTF/DTTF/STTF detection keeps running even while their alerts are
// retired, because DIV is suppressed on any run where full confluence fires.
// Removing the detection would change which DIV alerts reach execution.

// Shadow variants: logged to shadow_alerts and scored, never alerted or traded.
export const SHADOW = {
  // A5: the DIV decision made on CLOSED 5m bars only (live DIV uses the
  // still-forming bar). Entry = the same live price live DIV would use.
  divClosedBar: true
  // A4 (DIV: trade only the first alert of a setup) needs no live code: every
  // DIV leg is already scored with is_setup_start - see scripts/shadowReport.ts.
} as const

// ---------------------------------------------------------------------------
// Phase 3: historical support/resistance engine (server/srEngine). Universe =
// the alert universe. "dATR" = Wilder ATR(14) on DAILY regular candles as of
// the prior session's close (no lookahead).
// ---------------------------------------------------------------------------
export const SR = {
  symbols: ['SPY', 'QQQ', 'IWM'] as const,

  // Level discovery
  swingN: 3, // swing point = extreme of N bars on each side
  dailyWeeklyLookbackSessions: 63, // daily/weekly swings: last ~3 months
  fiveMinLookbackSessions: 10, // 5m swings: last 10 sessions
  clusterAtr: 0.25, // candidates within 0.25 x dATR merge into one zone
  // Whole dollars: generated each session within this many dATR of the prior
  // close. Kept as their own levels - never merged with each other or with
  // zones (at SPY prices a 0.25 dATR cluster would swallow every dollar).
  wholeDollarRangeAtr: 1.5,
  dailyAtrPeriod: 14,
  timeframeAtrPeriod: 14, // ATR of the bars being graded (5m or 1d)

  // Grading a test (identical rules for every timeframe and line type)
  testBandAtr: 0.1, // test = price within 0.1 x dATR of the level
  breakAtr: 0.1, // broke/fakeout need a close beyond by > 0.1 x dATR
  // HELD = reversed >= 0.5 x ATR off the test extreme without a break close.
  // ATR basis: DAILY, like the test band and break threshold (all level
  // geometry in one unit). Tried 5m ATR first (2026-12-06): SPY 0.5 x 5m ATR
  // ~ $0.40 vs a $0.70 band - 92% of 5m tests graded HELD, so strength
  // couldn't tell levels apart.
  reversalAtrBasis: 'daily' as 'daily' | 'timeframe',
  reversalAtr: 0.5,
  holdBars: 3, // BROKE = stayed beyond for 3+ bars; FAKEOUT = reclaimed within 3
  // A test still open after this many bars is UNRESOLVED. 5m tests also end
  // at the session close.
  testWindowBars: { '5m': 78, '1d': 5 } as Record<'5m' | '1d', number>,

  // Strength = (holds + 1) / (tests + 2), each test weighted 0.5^(age/halfLife)
  // where age is in sessions. tests = held + broke + fakeout (unresolved
  // excluded). Fakeouts are NOT holds (configurable, so it can be tested).
  strengthHalfLifeSessions: 20,
  fakeoutCountsAsHold: false,
  strengthTimeframe: '5m' as const, // alerts are intraday
  highStrength: 0.6, // UI highlight + report bucket ("high-strength level")
  highStrengthMinTests: 2,
  activeStaleSessions: 63, // inactive if neither sourced nor tested for this long
  recentFakeoutSessions: 5,

  // Diagonal trendlines (5m). touch3 = the TrendlineEngine's ACTIVE line per
  // side (most touches, then most recent) once it has >= minTouches; a new
  // active line replaces the old one. Recording every >= 3-touch line gave
  // ~100 live lines at once on SPY (every alert would be "at a diagonal").
  touch3: { minTouches: 3, touchTolDailyAtr: 0.1, minAnchorSpacing: 5, lifetimeSessions: 10 },
  twoPoint: { touchPct: 0.001, lifetimeSessions: 10 }, // touch within 0.1% of price

  // Sensitivity grid (Phase 3 report)
  sensitivity: { reversalAtr: [0.3, 0.5, 0.75], holdBars: [2, 3, 5] },

  engineVersion: 1
}
