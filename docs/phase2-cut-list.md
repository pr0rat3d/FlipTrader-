# Phase 2: proposed cut list (draft, nothing changed yet)

Drafted 2026-12-05 from `docs/signal-inventory.md` and the Phase 1 rescore (`report_out/atr_rescore.md`; n = setups).

**Default rule:** a signal stays only if it has positive average R with n ≥ 50, or if it feeds something that does.

**Approvals.** Three sets of decisions, each approved separately:
- **A**: the execution items, each approved on its own
- **B**: retiring alert-only signals and their code
- **C**: UI, crons and indicator cleanup

"Retire" means disabled behind a flag in `server/signals/config.ts` (new) and the code moved to `archive/`. Nothing is deleted. DB tables stay in place; we only stop writing to them.

---

## A. Items that touch execution (approve each one on its own)

DIV is the only signal that reaches `execute-alerts`. Every other type is already filtered out by `DISABLED_SIGNAL_TYPES`.

| # | Item | Proposal | Why it needs separate approval |
|---|---|---|---|
| A1 | **DIV** (n=335, +0.059R flat / +0.069R scaled, SE ≈0.04, t≈1.6) | **Keep, unchanged.** It is the only signal that passes the rule. It is not statistically significant, and it was negative in Oct–Nov. | — (no change) |
| A2 | Full-confluence suppression of DIV | DIV is skipped on any run where TTTF/DTTF/STTF fired. **Keep computing that check** inside scan-confluence after those alerts are retired, so DIV fires exactly as it does today. | Deleting the TTF detection outright would change which DIV alerts reach execution. |
| A3 | `track-profit-targets` (% milestones) | **Keep running** for now. Once the retired types stop creating legs, its load falls on its own from ~50 open legs (~100 Finnhub calls/min, over the 60/min cap) to ~3 (~5 calls/min). | `execute-alerts` only takes legs with `status='open'`. This cron stops legs out at 1.5×ATR, which can make a DIV leg ineligible before it's claimed. Removing it changes execution. |
| A4 | *(Optional, not in the default cut)* DIV: execute only the first alert of a setup | Phase 1 shows DIV repeats average ~0R (−0.016 flat, n=1,475) and first alerts +0.059. Proposal: score this as a shadow rule over the next 30 sessions before deciding. | It changes which DIV alerts trade. |
| A5 | *(Optional)* DIV: decide on the closed 5m bar | Today the decision uses the still-forming bar, which conflicts with the closed-bar ground rule. Proposal: shadow-score the closed-bar variant first. | Same reason as A4. |

**Recommendation:** approve A1–A3 as written (no execution change). Leave A4/A5 as shadow measurements only.

---

## B. Retire alert-only signals and backtest-only prototypes

None of these feed execution today, so retiring them doesn't change what trades.

| Signal | Phase 1 (setups) | Verdict | What stops |
|---|---|---|---|
| IV | n=1,523, −0.035R flat / −0.023 scaled, win 65.1% (944/1,451) | **Retire** | insert, push, 3 IV legs/run; `signalDetection.ts` → archive |
| ORB | n=352, −0.047 / −0.009, win 64.6% (219/339) | **Retire** | insert, push; ORB *detection* stays because DIV's confidence modifier uses `detectORBBreakout` |
| STTF | n=388, −0.060 / −0.009, win 63.4% (232/366) | **Retire** (detection kept for A2) | insert, push, legs |
| DTTF | n=235, **−0.155** / −0.141, win 57.3% (125/218) | **Retire** (detection kept for A2) | insert, push, legs |
| TTTF | n=84, −0.052 / −0.077, win 64.6% (51/79) | **Retire** (detection kept for A2) | insert, push, legs |
| PBC (Path C) | n=13, +0.125 / +0.111 | **Retire.** n < 50 and 12 setups in 5 months, so the sample won't grow | insert, push; `pullbackConfluence.ts` → archive |
| REM (Path D) | n=0 | **Retire** | runs every scan for nothing; `remora.ts` → archive |
| EMAB (Path B?) | backtest-only, −$1,324/90d | **Archive** | `emaBreakout.ts` → archive (backtest flag kept, import path updated) |
| CCI reset | backtest-only, no edge | **Archive** | `cciReset.ts` → archive (same) |
| MM detector (Path E) | never built | nothing to do | — |
| TTF backtest (`server/backtest/ttf/*`) | backtest-only | **Keep**: Phase 4 reuses `heikinAshi`, `resample` and `trendlines` | — |

Each retired type gets a flag (`enabled: false`) in `server/signals/config.ts`. Flipping it back restores the alerts with no code moves, as long as the module is re-imported from `archive/`.

**Effect:** about 95% of alert rows and pushes stop. DIV becomes the only live alert until Phase 4 adds HA-RSI TTF.

---

## C. UI, crons, API calls, indicator code

### UI → live alerts, alert history with Phase 1 outcomes, and the scoreboard

| Screen / setting | Proposal |
|---|---|
| Dashboard (live alerts) | Keep. Drop the IV/ORB/TTF-specific branches in `AlertCard.tsx`. Show TP1/2/3/stop and outcome from `atr_outcomes` |
| Alert history | Keep, plus outcome, max TP, R flat/scaled and time to outcome per leg |
| **Scoreboard** (new) | Per-signal table like the Phase 1 report (n, win %, TP hit %, avg/total R, breakeven), today / 30 sessions / all time |
| Indicators (HA chart, 550 lines) | **Archive.** Phases 3/4 need a chart with levels and an HA-RSI panel; I'd rebuild it there rather than carry this one |
| Scanner (gaps/movers/sectors/oversold) | **Archive.** It only exists for the removed swing system |
| Watchlist manager | **Archive.** The day-trade watchlist is empty; the swing one feeds only Scanner |
| Settings → Automated Paper Trading toggle | **Keep. Live execution toggle, unchanged** |
| Settings → Notification type (push/SMS/both) | **Remove.** Nothing reads it, and no SMS code exists |
| Settings → Scanner sectors | Remove with Scanner |

### Crons

| Cron | Proposal | Effect |
|---|---|---|
| scan-confluence | Keep, but drop the IV/ORB/PBC/REM/TTF insert blocks | fewer DB writes and pushes; same Twelve Data credits (DIV needs the candles) |
| scan-day-trades | Keep (it now runs ATR scoring). Remove the followed-watchlist snapshot part | — |
| scan-swings (+ macro scan) | **Retire** (endpoint file → archive, cron-job.org job off) | −~135 Twelve Data credits/day |
| rank-market-cap | **Retire** | −1,440 invocations/day, Finnhub bursts of up to 60/min during ranking cycles |
| execute-swings | already gone; **turn off the cron-job.org job** (you) | — |
| track-profit-targets, execute-alerts, monitor-executions | unchanged (see A3) | — |
| nightly-snapshots | keep | — |

Function count drops from 11 to 9, which leaves room for Phase 6.

### API calls per day (market day, estimated; I'll measure after the change)

| | Before | After |
|---|---|---|
| Twelve Data credits | ~705 (570 confluence + 130 swings + 5 macro) | ~573 (570 + daily-levels cache misses) |
| Finnhub | ~190 VIXY + ~39,000 milestone checks (over the rate cap) + market-cap bursts | ~190 VIXY + ~2,000 milestone checks (DIV legs only) |
| Alpaca | execution (unchanged) + scoring (~10 per 5 min when there's work) + nightly (~15) | same |
| Vercel invocations | ~1,440 × 7 cron endpoints + scan-swings | rank-market-cap and scan-swings gone (−~1,500/day) |

### Merge duplicated indicator code

One module, `shared/indicators/` (imported by `server/` and `src/`):
- RSI, EMA series, MACD, ATR (regular-candle only, with an explicit `candles` input type so HA can't sneak in), Wilder ATR (from `server/scoring`)
- Heikin Ashi (one copy; `ChartPrimitives.toHeikinAshi` re-exports it)
- VWAP
- swing points (the 4 copies become 1, N configurable)
- S/R primitives, trendlines (move from `ttf/trendlines.ts`), and divergence

**Guardrail:** DIV's inputs (RSI, MACD, histogram deceleration, divergence, ATR, ADX, EMA50) must come out **bit-identical**. That gets a regression test that replays the stored candles from recent DIV alerts through old and new code and compares every value. If anything differs, I stop and bring it back to you, because it would change execution.

The TTF backtest's HA-ATR (`atrSeries(ha1)`) becomes an explicit, named opt-in (`atrOnHeikinAshi`) used only by that backtest. It is flagged in code as not to be used for targets or stops.

### Lines of code (estimate before the change)

Archived or removed, roughly: signal modules ~1,100 lines (`signalDetection`, `pullbackConfluence`, `remora`, `emaBreakout`, `cciReset`, `macroScan`, `macroConditions`, `marketCapRanking`, `swingUniverse`), crons ~130, UI ~1,500 (`Scanner`, `Indicators`, `WatchlistManager`, parts of `AlertCard`/`Settings`/`ChartPrimitives`), plus ~400 lines of scan-confluence insert blocks. That's **~3,000 lines out of the live path**, all moved to `archive/` rather than deleted. The real figure goes in the Phase 2 report.

---

## What I need from you

1. **A:** approve A1–A3 (no execution change). Say whether you want A4/A5 shadow-scored.
2. **B:** approve retiring IV, ORB, STTF, DTTF, TTTF, PBC and REM, and archiving EMAB and CCI.
3. **C:** approve the UI reduction (including archiving Indicators/Scanner/Watchlist), retiring the scan-swings and rank-market-cap crons, and the indicator merge with the bit-identical guardrail.
4. Turn off the `execute-swings` job on cron-job.org (and the `scan-swings`/`rank-market-cap` jobs once C is approved), and add the `nightly-snapshots` job.
