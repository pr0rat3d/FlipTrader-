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

// ---------------------------------------------------------------------------
// Phase 4: HA-RSI TTF (copy of the Koala TTF bot). Separate from DIV/DTTF.
// Never feeds execution (own tables; execute-alerts never reads them).
// ---------------------------------------------------------------------------
export const HA_RSI = {
  symbols: ['SPY', 'QQQ', 'IWM'] as const,
  rsiLen: 14,
  timeframes: [1, 3, 5] as const, // minutes; 3m/5m built from 1m bars (session-aligned)
  oversold: 30, // all three below -> long
  overbought: 70, // all three above -> short
  warmupSessions: 3, // prior regular sessions of 1m bars loaded before the day

  // Variants evaluated every minute. Only the alert variant pushes; the rest
  // are shadow (logged + scored, never pushed). candles = RSI source.
  //   closed  = Pine rsi[1] + lookahead_on: last CLOSED bar on each timeframe
  //   repaint = the still-forming 3m/5m bar's live RSI (1m: last closed minute)
  //   closed5 = closed, but checked only every 5 minutes on the session grid
  //             (9:35, 9:40, ...), like the Koala bot's 5-minute scan. Shadow,
  //             added 2026-12-08 to test whether the extra 1-minute entries help.
  alertVariant: { mode: 'closed', candles: 'ha' } as { mode: 'closed' | 'repaint' | 'closed5'; candles: 'ha' | 'regular' },
  variants: [
    { mode: 'closed', candles: 'ha' },
    { mode: 'closed5', candles: 'ha' },
    { mode: 'repaint', candles: 'ha' },
    { mode: 'closed', candles: 'regular' },
    { mode: 'repaint', candles: 'regular' }
  ] as Array<{ mode: 'closed' | 'repaint' | 'closed5'; candles: 'ha' | 'regular' }>,

  // Confluence, on CLOSED 5m bars (3m also accepted).
  confluenceTimeframes: [5, 3] as const,
  divergence: { swingN: 3, lookbackBars: 30 },
  // Level proximity reuses SR.testBandAtr (0.1 x dATR) and the Phase 3 line tolerances.
  // Whole-dollar S/R (tighter than Phase 3's band, which covered ~95% of
  // prices on SPY/QQQ): within the last `lookbackBars` closed bars, a low
  // (long) / high (short) came within touchAtr x dATR of a whole dollar W, no
  // close went beyond W by more than touchAtr x dATR, and the last close is at
  // least bounceAtr x dATR on the right side of W. Regular candles (real prices).
  wholeDollar: { touchAtr: 0.03, bounceAtr: 0.05, lookbackBars: 3 },
  gexProximityDollars: 1, // within ~$1 of a top-5 estimated net GEX strike (Phase 5)
  // High confluence = Koala score >= this. 2 since 2026-12-08, matching what
  // the user set on the Koala bot (was 3). Alerts stored before then were
  // flagged at 3; koala_score is stored, so reports can recompute either way.
  highConfluenceScore: 2,

  // Suggested option: same-day expiry; calls at the strike just below spot,
  // puts just above. P&L simulated with Black-Scholes at TP1/2/3/stop assuming
  // the move happens `simMinutes` after the alert (IV held constant).
  option: { simMinutes: 15, minYears: 1 / (365 * 24 * 60) },

  // Live job (every minute). Alerts on a minute older than this are logged
  // but not pushed (catch-up after a late or missed run).
  maxPushLagMin: 3, // push topic: ALERTS_TOPIC (api/register-token.ts), same as DIV
  // Which alert-variant alerts send a phone push (decided 2026-12-06): only
  // upgrades and entries that are already high confluence, at most one per
  // symbol + direction per pushCooldownMin. Every alert is still stored,
  // scored, shown and listed in the recap. Set pushOnlyHighConfluence false
  // to push every alert-variant alert again; pushCooldownMin 0 removes the cap.
  pushOnlyHighConfluence: true,
  pushCooldownMin: 60,

  // Alert card chart: closed 5m bars stored with each alert.
  chartBars: 60
}

// ---------------------------------------------------------------------------
// Phase 5: estimated GEX / king nodes (server/gex). ESTIMATED: real dealer
// positioning is unknown; this applies a fixed assumption to public OI.
// ---------------------------------------------------------------------------
export const GEX = {
  symbols: ['SPY', 'QQQ', 'IWM'] as const,
  contractMultiplier: 100,
  // GEX per strike in $ per 1% move: gamma x OI x 100 x spot^2 x 0.01.
  // Sign convention 'dealer_long_calls_short_puts' (the one GEX sites use):
  // net = call GEX - put GEX, so positive = dealers long gamma (pin/hold),
  // negative = short gamma (accelerant/break). 'dealer_short_calls_long_puts'
  // flips every sign. Call and put GEX are stored separately either way.
  convention: 'dealer_long_calls_short_puts' as 'dealer_long_calls_short_puts' | 'dealer_short_calls_long_puts',
  // Gamma is computed at the open of the session the profile applies to
  // (T = that open -> the contract's 16:00 ET expiry). Contracts that expire
  // before that session are dropped.
  minTYears: 1 / (365 * 24 * 4), // 15 min floor so 0DTE gamma never divides by ~0
  // IV: Alpaca's indicative IV; if missing, solved from the bid/ask mid, then
  // from the contract's last close price. No IV -> contract skipped (counted).
  kingDistancePct: 0.03, // king node / top 5: strikes within 3% of spot
  topN: 5,
  levelOverlayDailyAtr: 0.25, // Phase 3 level "lines up with" a top-5 strike within 0.25 x daily ATR
  dailyAtrPeriod: 14,
  // King node touch alerts: a closed 1m bar whose range includes the king
  // strike (or that gaps across it). Re-armed once a 1m close is at least
  // rearmAtr5m x the 5m ATR away from the strike.
  touch: { rearmAtr5m: 0.5 },
  pushKingTouches: true, // approved 2026-12-08 (Koala pushes king node alerts)
  // At most one king touch push per ticker per this many minutes (approved
  // 2026-12-08 after IWM chopped around 270 for 19 pushes). Every touch is
  // still stored and scored. 0 removes the cap.
  kingPushCooldownMin: 60,
  minSessionsForReport: 20
}

// ---------------------------------------------------------------------------
// Phase 6: nightly recap email (server/recap). Sent via Resend; the same
// content is stored in daily_recaps and shown on the app's Recap page.
// Env: RESEND_API_KEY, RECAP_EMAIL_TO (comma-separated), RECAP_EMAIL_FROM
// (default below; Resend's test sender only delivers to the Resend account's
// own address until a domain is verified).
// ---------------------------------------------------------------------------
export const RECAP = {
  symbols: ['SPY', 'QQQ', 'IWM'] as const,
  defaultFrom: 'FlipTrader <onboarding@resend.dev>',
  timeZone: 'America/Chicago', // every time shown in the recap
  sparklineMinutes: 5, // intraday sparkline from 5m closes
  levelsPerSide: 3, // key levels for tomorrow: nearest high-strength zones above/below the close
  allTimeFrom: '2026-01-01' // all-time stats start (before any scored alert)
}
