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
