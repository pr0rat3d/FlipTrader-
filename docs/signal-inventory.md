# FlipTrader signal, scanner and cron inventory

Phase 0, read-only. Written 2026-12-05 from the code at `c77b119` and the live Supabase DB. The 90-day window is 2026-09-06 to 2026-12-05 (about 62 sessions).

**How to read the counts.** "Rows" means `day_trade_alerts` rows. **None of the scanners debounce.** A setup that stays true writes a new row on every scan run, as often as once a minute. "Setups" collapses rows with the same type, symbol and direction that fired within 15 minutes of the previous one. Treat setups as the honest n, and rows as inflated. "Legs" means `profit_targets` rows, one per index in an alert, and these are what execution trades.

---

## 1. Summary table

| Signal | What it detects | Status (alert / execution) | Feeds execution? | 90d rows | 90d setups | 90d legs (target / stop / expired) | Live trades 90d (Alpaca fills) |
|---|---|---|---|---|---|---|---|
| **DIV** | RSI divergence + MACD histogram deceleration, ≥1 index | Live alert + **live execution** | **Yes, the only type that does** | 702 | 184 | 189 / 507 / 247 | 14 trades, **+$151**, 8 wins |
| **DTTF** | RSI divergence + MACD curl on 2 indices | Alert-only, execution disabled since `fab26ee` (10-27) | No (in `DISABLED_SIGNAL_TYPES`) | 289 | 81 | 100 / 362 / 116 | 14 trades, **−$97**, 5 wins (before 10-27) |
| TTTF | Same, all 3 indices | Alert-only, execution disabled 07-30 | No | 118 | 24 | 37 / 258 / 59 | 0 |
| STTF | Same, 1 index | Alert-only, execution disabled (`c77b119`) | No | 1,450 | 215 | 469 / 430 / 551 | 1 trade, −$54 (10-29) |
| IV | MACD curl on ≥2 indices at PDH/PDL/ORH/ORL/gap-fill | Alert-only, execution disabled | No | 5,368 (78% of all rows) | 508 | 2,981 / 6,499 / 4,957 | 0 |
| ORB | Close beyond the opening range, daily trend aligned | Alert-only, execution disabled | No | 1,673 | 222 | 498 / 1,397 / 1,015 | 0 |
| PBC (Path C) | Pullback confluence score ≥75 | Alert-only, permanently excluded from execution | No | 118 | 12 | 11 / 30 / 77 | 0 |
| REM (Path D) | Remora false-breakout bounce, score ≥75 | Alert-only, permanently excluded; **0 alerts** | No | **0** | 0 | — | 0 |
| EMAB (Path B?) | EMA9/21 breakout | **Backtest-only** (`server/emaBreakout.ts`, imported only by `scripts/backtestRun.ts`) | No | — | — | — | — |
| CCI reset | CCI ±100 reset | **Backtest-only** (`server/cciReset.ts`) | No | — | — | — | — |
| MM pattern detector (Path E) | — | **Never built** (rejected 08-11: needs order-book data we don't have) | — | — | — | — | — |
| TTF backtest (Ben's triple-timeframe) | HA-based RSI 1/3/5m + trendlines | **Backtest-only** (`server/backtest/ttf/*`, the header says no live imports) | No | — | — | — | — |
| Swing options alerts and swing execution | — | **Removed 10-27** (stock-only scanner remains, see §3) | No (`swing_enabled=false`) | — | — | — | — |

Leg outcomes come from the existing % milestone tracker. Stops are 1.5×ATR and targets are the 50 EMA or a continuation target, so they are **not** comparable across types. Phase 1 replaces this with one scorer.

Live P&L comes from Alpaca FILL activities matched to `option_positions`. In total that is 30 closed trades and **+$14** over 90 days. This is a paper account.

### Checking the "known history" against the code

| Claim | What the code and DB show |
|---|---|
| DIV and DTTF are the only profitable systems | **Partly.** DIV is the only type that executes, at +$151 on 14 live trades, but n is tiny. The 24-month real-price backtest (10-27) showed DIV options at **−$4.1k**, while the same entries traded as shares made +$3.9k, or about breakeven with realistic high/low exits. DTTF has been **disabled for execution since 10-27** and lost −$97 on 14 live trades. In the real-price backtest DTTF did better than DIV. Neither has a solid edge on record. |
| Trend-follower (Path B) failed | No code is labelled "Path B" or "trend follower". The closest match is **EMAB** (`emaBreakout.ts`), which is backtest-only (−$1,324 over 90 days, not shipped). **ORB** is also a trend/continuation signal, still generating 1,673 rows. If ORB is what you meant by Path B, it is still running. |
| Remora (Path D): 0 signals in 90 days | **Confirmed**: 0 rows. It still runs on every `scan-confluence` invocation, for both directions and all three symbols. |
| Pullback Confluence (Path C) failed | It failed but **still runs and still sends push notifications**: 118 rows / 12 setups, 11 of 118 legs hit target. |
| MM pattern detector (Path E) failed | It was **never built**. Nothing to retire. |
| STTF is disabled | It is **disabled for execution only**. It still alerts and pushes: 1,450 rows, the 2nd-highest volume. |
| Not on your list | **IV** (5,368 rows, worst live/backtest record, −$1.8k in July backtests) and **ORB** (1,673) are the bulk of the noise. **TTTF** is still alerting. |

---

## 2. Per-signal detail (intraday, SPY/QQQ/IWM)

All of these run inside **one** function, `api/cron/scan-confluence.ts`, from a single fetch of 5-minute candles per index per run. Retiring one signal saves CPU and DB writes but **no** Twelve Data credits, because the candles are needed for DIV anyway.

Common to all of them:
- **Candles**: Twelve Data `5min`, 300 bars, **regular candles**. The last bar is **still forming** (no closed-bar check), so every live signal effectively repaints within its bar.
- **Indicators**: `src/lib/technicalIndicators.ts` (the `technicalindicators` npm library) via `server/indicators.ts:analyzeCandles`. RSI, MACD, ATR(14) and ADX(14) are all computed on **regular** closes and OHLC.
- **Stop**: entry ∓ 1.5×ATR(14, 5-minute regular) (`scan-confluence.ts:56`).
- **Tables written**: `day_trade_alerts`, `profit_targets` (1 per index leg), `indicator_snapshots` (via `recordSnapshot`), `daily_levels` (cached by `getDailyLevels`).
- **UI**: `Dashboard.tsx` → `AlertCard.tsx` (live alerts), `AlertHistory.tsx`, `useAlerts`, `useLegLiveStatus`.
- **Push**: Firebase `sendToTopic` when confidence ≥ 0.6. PBC and REM push on every insert.
- **Confidence**: base value × `applyConfidenceModifiers` (daily EMA50/200 trend, candlestick pattern, ORB direction, VIXY % change, prime-time/chop-zone).

| Signal | Detection specifics | Files | Target |
|---|---|---|---|
| TTTF/DTTF/STTF | `rsiDivergence === macdCurl`. Divergence must be within 5 bars, MACD cross within 30. Base confidence 0.95/0.75/0.55 by index count | `indicators.ts`, `technicalIndicators.ts:detectRSIDivergence/detectMACDCurl` | 50 EMA (5m) |
| DIV | Divergence + histogram deceleration (3 bars), only when full confluence did *not* fire. Base 0.80/0.65/0.50. Stores ADX | same + `detectHistogramDeceleration` | 50 EMA |
| IV | MACD curl on ≥2 indices + `detectIVSignal` (PDL bounce/PDH rejection touch-and-reclaim; OR and gap-fill by 1% proximity) | `signalDetection.ts`, `supportResistance.ts` | `continuationTargetPrice` (`orb.ts`) |
| ORB | `filterORBCandidates` + hard daily-trend gate | `orb.ts` | `continuationTargetPrice` |
| PBC | `detectPullbackConfluence` score ≥75 | `pullbackConfluence.ts` | own target/stop |
| REM | `detectRemoraSetup` score ≥75 | `remora.ts` (uses PBC's swing finder) | own target/stop |

### Execution path (DIV only)

- `api/cron/execute-alerts.ts` (every 1 min) takes `profit_targets` legs no older than 5 minutes and drops anything in `DISABLED_SIGNAL_TYPES = {ORB, IV, STTF, TTTF, DTTF, PBC, REM}`.
- DIV then needs **confidence ≥ 0.65** (it falls back to `execution_settings.min_confidence`) and **ADX < 30** (`DIV_ADX_TREND_GATE`). New entries stop at the new-entry cutoff, the cap is 5 entries/day, and the daily-loss breaker is set at 15%.
- `api/cron/monitor-executions.ts` (every 1 min) manages tiers, stops and the ratchet. Current settings: hard stop 15%, risk 10%, 2–12 contracts.
- Tables: `option_positions`, `option_position_tiers`, `daily_equity_snapshots`, `execution_settings`.

---

## 3. Every cron

The schedules live in **cron-job.org**, not `vercel.json` (which has no crons). The intervals below come from code comments plus `cron_heartbeats`. The heartbeats show every job firing at 03:22 UTC on a Saturday, so they run **24/7**, and most return early when the market is closed.

| Endpoint | Schedule | What it does | External calls/day (market day, estimated) | Function time (rough) | Status |
|---|---|---|---|---|---|
| `scan-confluence` | every 1 min; does real work every minute in prime time (first/last 45 min), else every 3rd minute (~190 runs/day) | All intraday signals above + SPY/QQQ/IWM snapshots | Twelve Data **~570 credits** (3/run); Finnhub **~190** (VIXY quote/run) | ~190 × 3–8 s ≈ 10–25 min/day | Live |
| `track-profit-targets` | every 1 min, 2 checks 6 s apart | % milestone tracking for **every** open leg of **every** type (one Finnhub quote per leg per check) | Finnhub: ~335 legs/day × ~62 min average open life ≈ 50 legs open at once → **~100 calls/min**, above Finnhub's 60/min free cap. IV/ORB/STTF legs are ~90% of this | ~390 × 6–20 s ≈ 40–130 min/day | Live. **Probably rate-limited**, so milestone data may have gaps |
| `execute-alerts` | every 1 min | DIV entries | Alpaca: 0 when no eligible leg; ~6–10 per entry (account, contract lookup, quote, entry, stop, tiers) | short | **Live execution** |
| `monitor-executions` | every 1 min (1 check, halved 08-24) | Position management | Alpaca: ~3–6 per open position per run, 0 when flat | short when flat | **Live execution** |
| `scan-day-trades` | every 5 min | Snapshots of *followed* day-trade tickers only (indices moved to scan-confluence) | Twelve Data: **0**, because the `day_trade` watchlist is **empty** | ~78 × <1 s | **Effectively dead** (DB read only) |
| `scan-swings` | :07/:22/:37/:52 (every 15 min), market hours | Daily snapshots for swing universe (5 sectors + followed), `daily_levels`, macro scan (GLD/SLV/USO/UNG/CPER) | Twelve Data ~5 credits × 26 runs ≈ **130** + 5 macro | ~26 × 3–5 s | Live, but feeds only the Scanner tab |
| `rank-market-cap` | every 1 min, **24/7**, not market-gated | 30-day top-100 market-cap refresh of `sector_universe` (state machine) | Finnhub: up to 60/min while a cycle is running, ~0 when idle | ~1,440 runs/day | Live, but only serves the Scanner tab and the swing universe; swing trading was removed 10-27 |
| `execute-swings` | — | Removed 10-27; heartbeat last seen 2026-10-27 | — | — | **Dead**. Check that the cron-job.org job is also off |
| `api/register-token`, `symbol-search`, `tracked-universe` | on demand | FCM token, Finnhub symbol search, universe list | Finnhub on search only | — | Live |

**Twelve Data budget**: ~705 of 800 credits/day, 8/min. **Function count**: 10 of the 12 allowed on Vercel Hobby. Phase 1's OI cron and Phase 6's recap need 2 more, which hits the cap exactly. I'd fold rescoring into an existing cron.

### Tables

| Table | Written by | Notes |
|---|---|---|
| `day_trade_alerts`, `profit_targets` | scan-confluence, track-profit-targets | All intraday signals |
| `option_positions`, `option_position_tiers`, `daily_equity_snapshots`, `execution_settings` | execute-alerts, monitor-executions, Settings UI | Execution |
| `indicator_snapshots` | scan-confluence, scan-day-trades, scan-swings, macroScan | ~2,850 day-trade + 278 swing + 25 macro rows/week |
| `daily_levels` | `getDailyLevels` | PDH/PDL/PDC, EMA50/200, avg volume |
| `sector_universe`, `market_cap_candidates`, `market_cap_ranking_status` | rank-market-cap | Scanner only |
| `watchlists`, `user_preferences`, `users` | UI | `day_trade` watchlist empty; 5 swing symbols |
| `swing_trade_alerts`, `swing_positions` | nobody since 10-27 | Dead |
| `day_trade_alert_history`, `price_candles`, `trade_executions` | nobody (from 001 schema; `trade_executions` was replaced by `option_positions` in 016) | Dead |
| `cron_heartbeats` | every cron | GitHub Actions `heartbeat.yml` reads `cron_health()` |

---

## 4. Regular vs Heikin Ashi candles

| Place | RSI | MACD | ATR | Flag |
|---|---|---|---|---|
| All live signals (`scan-confluence`, `indicators.ts`, `snapshot.ts`) | Regular 5m | Regular 5m | Regular 5m | OK |
| `server/backtest/ttf/candles.ts:buildSeries` | **HA** 1m/3m/5m | **HA** 1m | **HA** (`atrSeries(ha1, 14)`, line 179) | ⚠ **ATR on HA**. Used for trendline touch tolerance (`trendlines.ts:67`, `engine.ts:69`) and the line-stop offset (`engine.ts:289`). Fills and stops use real OHLC, per the comment in `config.ts`. |
| `ttf/candles.ts:atrSeries` signature | — | — | Takes `HACandle[]` only | ⚠ Shape forces HA input |
| `src/components/Indicators.tsx` | — | — | — | HA is **display only** (`toHeikinAshi` in `ChartPrimitives.tsx`) |
| Swing and backtest scripts | Regular daily/5m | Regular | Regular | OK |

**HA ATR is used in exactly one place** (the TTF backtest). Phase 4 must use regular ATR for TP and stop levels and must not reuse `atrSeries` as written.

---

## 5. Duplicated indicator code

| Indicator | Implementations | Notes |
|---|---|---|
| RSI | `technicalIndicators.ts:calculateRSI`; `ttf/candles.ts:rsiSeries` | Both use `technicalindicators` `RSI`, which I believe is Wilder-smoothed. Still to be verified against TradingView in Phase 4. `rsiSeries` pads with NaN, the other doesn't. |
| EMA | `technicalIndicators.ts:calculateEMA` (hand-rolled, SMA seed, returns **last value only**); `ttf/candles.ts:emaSeries` (library series) | Two semantics |
| MACD | `calculateMACD`; `ttf/candles.ts:macdLineSeries` | Same library |
| ATR | `calculateATR` (regular); `ttf/candles.ts:atrSeries` (HA-only) | See §4 |
| Heikin Ashi | `ttf/candles.ts:heikinAshi`; `src/components/charts/ChartPrimitives.tsx:toHeikinAshi` | Two copies |
| VWAP | `server/vwap.ts:calculateSessionVWAP` | One copy (good). Called 3 extra times per run in scan-confluence |
| Swing points | `pullbackConfluence.ts:findRecentSwingExtreme` (also used by remora); `emaBreakout.ts:findNearestSwingLevels` + `clusterAndPickNearest`; `ttf/trendlines.ts` (TrendlineEngine swings); pivot logic inside `detectRSIDivergence` | **4 implementations** |
| S/R | `supportResistance.ts` (PDH/PDL/PDC, OR, daily EMA50/200); `emaBreakout.ts` swing clustering; `remora.ts:countRecentTests` | 3 |
| Trendlines | `ttf/trendlines.ts` only | Backtest-only |
| Divergence | `technicalIndicators.ts:detectRSIDivergence`; TTF engine's own divergence check | 2 |
| Recomputation | `snapshot.ts` recomputes RSI/MACD/EMA/ATR every run for the same candles `analyzeCandles` just processed | Wasted CPU, not wrong |

---

## 6. UI screens and settings

| Screen / setting | File | Used by | Assessment |
|---|---|---|---|
| Dashboard (live alerts) | `Dashboard.tsx`, `AlertCard.tsx` | All alert types | **Keep**. Will be noisy until IV/ORB/STTF stop alerting |
| Alert history | `AlertHistory.tsx` | — | **Keep**. Phase 1 outcomes go here |
| Indicators (HA chart, EMAs, VWAP) | `Indicators.tsx` (550 lines), `charts/ChartPrimitives.tsx` | snapshots | Candidate. Phase 3/4 need a chart, so probably rebuild rather than keep |
| Scanner (gaps, movers, sector leaders, daily RSI<30) | `Scanner.tsx` (392) | scan-swings, rank-market-cap | **Candidate to cut**. Swing trading was removed 10-27; this screen is what keeps 2 crons and ~135 credits/day alive |
| Watchlist manager | `WatchlistManager.tsx` (222) | scan-day-trades, scan-swings | **Candidate**. Day-trade watchlist is empty |
| Settings → Automated Paper Trading toggle | `Settings.tsx` | `execution_settings.is_enabled` | **Keep. This is a live execution toggle** |
| Settings → Notification type (push/SMS/both) | `Settings.tsx` | **nothing**: no server code reads `notification_type` and no SMS code exists | **Dead setting** |
| Settings → Scanner sectors | `Settings.tsx` | `swingUniverse.ts` (`sector_filters`) | Goes with Scanner |
| `useLivePrices` | hook | Supabase realtime on snapshots | OK (no external API) |

---

## 7. Other findings (no changes made)

1. **No holiday calendar.** `marketHours.ts:isMarketOpen` only checks weekday and time. On **Thanksgiving (11-26)** `scan-confluence` ran all day on stale candles and wrote **190 STTF alerts at one identical price**, with pushes. Labor Day (09-07) did the same on a smaller scale. `execute-alerts` uses the same check; DIV happened not to fire on those days. This matters for Phase 4's "skip holidays" and for scoring, because these rows must be excluded.
2. **No debounce.** Rows are about 3–11× setups (IV 5,368 rows vs 508 setups). Phase 1 tables need to report per-setup n, or "n ≥ 50" in Phase 2 will be met by duplicates.
3. **Live signals decide on the still-forming 5m bar.** That conflicts with the ground rule of closed bars only. Changing it on DIV would alter what reaches execution, so it needs your separate approval.
4. **The 1-minute candle source for the scorer**: Twelve Data is only fetched at 5m. `alpacaClient.ts:getBars1Min` already exists, and I'd use it (free, no credit budget).
5. **`backtest_in/ttf_human_logs.sample.csv` is a 3-row placeholder** ("replace with real logged TTF trades"), not the Discord logs. Phase 1 item 4 needs the real file.
6. `execute-swings` cron-job.org job: heartbeat stale since 10-27; confirm it's disabled.
7. Leg outcomes (`profit_targets.status`) come from Finnhub polling that is probably over its rate limit, so don't treat them as ground truth.
