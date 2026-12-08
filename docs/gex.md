# Estimated GEX / king nodes (Phase 5)

**Estimated.** Dealer positioning is not public. Every number here applies a fixed assumption to public open interest, and every screen says so. Alert only: nothing here is read by execution.

## Profile (`server/gex/profile.ts`)

- **Input:** the `oi_snapshots` rows for one snapshot (SPY/QQQ/IWM, expirations within 30 days, strikes within 15% of spot).
- **Gamma:** Black-Scholes (`bsGamma` in `server/optionsGreeks.ts`) at the snapshot's spot, with T from the open of the session the profile is for to the contract's 16:00 ET expiry. Contracts that expire before that session are dropped.
- **IV:** Alpaca's indicative IV; if missing, solved from the bid/ask mid, then from the last close price. Contracts with no OI or no IV are skipped and counted.
- **GEX per contract ($ per 1% move)** = gamma × OI × 100 × spot² × 0.01.
- **Net GEX per strike** = call GEX − put GEX, summed over expirations. This assumes dealers are long calls and short puts, the convention GEX sites use. Positive = dealers long gamma (likely pin/hold); negative = short gamma (likely accelerant/break). `GEX.convention` flips every sign, and call/put GEX are stored separately.
- **King node** = the strike with the largest |net GEX| within 3% of spot. **Top 5** = the five largest in the same band.
- As a sanity check the profile also stores the king it would get with Alpaca's own gamma (`king_strike_alpaca`).

## When it is built

- `nightly-snapshots?job=oi` takes the OI snapshot, then builds the profile for the next session (or for today, if run before the open). `?job=gex` rebuilds from the stored snapshot without fetching again.
- **OI lag:** Alpaca's OI trails the market. On Sunday 12-06 the newest OI was still Thursday 12-03. Each profile stores `oi_date`, and the report shows the lag.
- `scripts/gexRebuild.ts --date YYYY-MM-DD` rebuilds from stored snapshots.

## Uses

- **HA-RSI GEX factor:** entry within $1 (`HA_RSI.gexProximityDollars`) of a top-5 strike. The strike, net GEX and sign are stored in `details.gex`, and the king node in `context.kingNode`. Sessions before Phase 5 have no profile, so the factor is false there.
- **S/R overlay:** a Phase 3 level within 0.25 × daily ATR of a top-5 strike gets a tag in Key levels, e.g. `GEX − 730 (est., accel)`.
- **King node touches** (`server/gex/kingTouch.ts`):
  - A touch is a closed 1m bar whose range includes the king strike, or that gaps across it. The approach side is the previous close. It re-arms after a 1m close at least 0.5 × 5m ATR away.
  - Live: IEX bars, inside the `scan-ha-rsi` cron. Official: SIP bars, inside the nightly levels job.
  - Every touch is scored by the Phase 1 scorer twice, as a **fade** (reversal) and as a **break** (continuation), into sources `gex_king:<feed>:fade` and `gex_king:<feed>:break`. The sign's suggested play is fade at +GEX and break at −GEX.
  - No push notifications (`GEX.pushKingTouches = false`).

## Report

`scripts/gexReport.ts` refuses to report before 20 sessions have a profile (`--force` prints anyway, marked too early). It covers:
- king touch win rate and average R, by sign and play;
- held/broke rates for Phase 3 zone tests at a +GEX strike, a −GEX strike, or neither;
- the HA-RSI GEX factor;
- OI lag and agreement with Alpaca's gamma.

## Tables (`supabase/migrations/035_gex.sql`)

- `gex_profiles`: one row per (session, underlying).
- `gex_king_touches`

All thresholds are in `GEX` in `server/config.ts`.

**2026-12-08:** `GEX.pushKingTouches` is now `true`: live king node touches send a push, like the Koala bot's king node alerts. At most one push per ticker per hour (`GEX.kingPushCooldownMin = 60`, added the same day after IWM chopped around 270 for 19 pushes); every touch is still stored and scored.
