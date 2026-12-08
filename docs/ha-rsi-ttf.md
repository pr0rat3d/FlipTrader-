# HA-RSI TTF (Phase 4)

A copy of the Koala TTF bot's signal, kept separate from DIV. **Alert only:** nothing in this module reads or writes execution tables, and `execute-alerts` never sees these alerts.

## Trigger

- SPY, QQQ, IWM. Regular session only; holidays are skipped via Alpaca's calendar.
- RSI(14), computed exactly as Pine's `rsi()` (Wilder/RMA seeded by an SMA; `shared/indicators/pineRsi.ts`), on 1m, 3m and 5m bars. The 3m and 5m bars are built from 1m bars on the session grid.
- **Long** when all three are below 30. **Short** when all three are above 70. 2 of 3 never fires.
- Evaluated at every 1-minute close. The alert time is that close; the entry is that minute's close.
- Warm-up: the 3 previous sessions of regular-session bars.

## Variants (all four computed, stored and scored every time)

| Mode | Candles | Role |
|---|---|---|
| closed | Heikin Ashi | **The alert variant:** shows on the Dashboard; pushes only upgrades and high-confluence entries (see below) |
| closed | regular | shadow |
| repaint | Heikin Ashi | shadow |
| repaint | regular | shadow |

- **closed** uses each timeframe's last *closed* bar, the same as TradingView "[PX] MTF RSI" with repainting off (`rsi[1]` with `lookahead_on`).
- **repaint** uses the still-forming 3m/5m bar, built from the 1m bars so far. The 1m value is always the minute that just closed.
- Which variant alerts is set by `HA_RSI.alertVariant` in `server/config.ts`.

**Debounce:**
- Each variant fires once when a symbol newly enters the condition.
- Leaving the condition clears it, so the next entry fires fresh.
- A setup that started below high confluence sends one extra `upgrade` alert if it reaches high confluence while the condition still holds.
- Every enter/leave is logged in `ha_rsi_state_log`.

## Confluence (closed 5m bars, then 3m)

| Factor | In Koala score | Rule |
|---|---|---|
| Divergence | yes | Pivot swings, N=3 on each side, within the last 30 bars (`shared/indicators/divergence.ts`). Price swings come from regular candles; RSI comes from the variant's candles. Live DIV keeps its own rule, which the golden test pins. |
| Horizontal level | yes | Entry within 0.1 × daily ATR of a Phase 3 zone that existed at the alert time. The zone's strength and held/broke counts are stored. |
| Whole dollar | yes | In the last 3 bars, the low (long) or high (short) came within 0.03 × daily ATR of a whole dollar, no close went beyond it, and price has since moved 0.05 × daily ATR away. This is tighter than Phase 3's band, which tagged about 95% of alerts. |
| GEX | yes | Entry within $1 of a top-5 estimated net GEX strike (Phase 5, `docs/gex.md`). False for sessions with no profile, including the whole backfill. |
| Heikin Ashi flip | yes | The last closed HA candle on 5m or 3m turned to the setup's colour. The 1m flip is stored but not scored. |
| Diagonal trendline | no (stored) | At a live Phase 3 line. 3-touch and 2-point lines are stored separately. |

- **Koala score** = divergence + horizontal + whole dollar + GEX + HA flip (0–5). **High confluence** = 3 or more.
- **Grok "high"** = divergence plus a diagonal trendline.

## Targets and options

- Entry, TP1/2/3 and stop follow the Phase 1 rules: 14-period ATR on the 5m **regular-candle** chart, frozen at the alert, whichever candles the variant uses.
- Every alert is scored into `atr_outcomes`:
  - source `ha_rsi:<feed>:<mode>:<candles>`
  - alert type `HARSI` for entries, `HARSI_UP` for upgrades
- **Suggested contract** (alert variant only): same-day expiry, the strike just below spot for calls and just above for puts.
  - Live: Alpaca's contracts endpoint (strike, expiry, OI) plus the indicative snapshot (bid/ask/mid, IV, volume).
  - History: the contract's 1-minute *trade* bar at the alert. There is no historical bid/ask, so the backfill has no spread.
- The Black-Scholes sim prices the option at TP1/2/3 and the stop, assuming the move happens 15 minutes after the alert with IV unchanged. IV is solved with a 0DTE-aware bisection (`server/haRsi/options.ts`).
- Option R at TP_k = (P(TP_k) − entry) / (entry − P(stop)).

## Data feeds

**Live (`api/cron/scan-ha-rsi.ts`, every minute):**
- Uses Alpaca **IEX** 1m bars, because the free plan refuses SIP data for the last 15 minutes.
- Each run replays the day so far, so a missed run catches up.
- New alert-variant alerts are pushed to the `all-alerts` topic if they are at most 3 minutes old **and** they are an upgrade or a high-confluence entry, at most one push per symbol and direction per 60 minutes (`HA_RSI.pushOnlyHighConfluence`, `HA_RSI.pushCooldownMin`; decided 2026-12-06). Every other alert is still stored, scored, shown and listed in the recap.
- On the 151-session backfill this rule would have pushed 120 alerts (0.8 per session, none on 75 sessions, at most 6) instead of 2,318.

**Official (nightly, inside the `levels` job of `nightly-snapshots`):**
- Replays the finished session on **SIP** bars (the data TradingView sees), against the S/R state from *before* the session, so the levels are the ones that existed during the day.
- Reports use this record.

**IEX vs SIP RSI** (9 sessions checked on 2026-12-06):

| Timeframe | Median difference | 90th percentile |
|---|---|---|
| 1m | 0.6–0.9 | 2–3 |
| 3m/5m | 0.2–0.5 | — |

So live and official alerts can differ by a few minutes or a few setups. Both are kept, with different feeds.

## Files

- `server/haRsi/detector.ts`: the pure day replay (live, official and backfill all call it).
- `server/haRsi/options.ts`, `store.ts`, `live.ts`, `official.ts`.
- `api/cron/scan-ha-rsi.ts`: the live cron.
- `supabase/migrations/034_ha_rsi.sql`: the tables, the `ha_rsi_factor_stats` RPC and `ha_rsi_reset_backfill`.
- `scripts/haRsiBackfill.ts`: history on SIP. The S/R engine is stepped day by day, graded from 2026-04-01.
- `scripts/haRsiReport.ts` → `report_out/ha_rsi_report.md`.
- `scripts/rsiCheck.ts`: the check against TradingView values (`backtest_in/tv_rsi_values.csv`).
- UI: `src/components/HaRsiPanel.tsx` and `HaRsiChart.tsx` on the Dashboard.

## Changes 2026-12-08 (aligning with the Koala bot)

- **High confluence = Koala score 2 or more** (was 3), matching the setting chosen on the Koala bot. Pushes (upgrades and high-confluence entries, at most one per symbol and direction per hour) follow the new threshold. Alerts stored before this date were flagged at 3; `koala_score` is stored, so either definition can be recomputed.
- **New shadow variant `closed5`**: the same closed-bar Heikin Ashi rule, checked only every 5 minutes on the session grid (9:35, 9:40, ...), like Koala's 5-minute scan. Logged and scored, never pushed. Backfilled over the same history as the other variants (`scripts/haRsiBackfill.ts --variants closed5:ha`).
- King node touches now push (see docs/gex.md).
