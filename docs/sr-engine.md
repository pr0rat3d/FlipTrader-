# Support/resistance engine (Phase 3)

Code: `server/srEngine/` (engine, grader, data, store, nightly, run). Thresholds:
`SR` in `server/config.ts`. Report: `scripts/srReport.ts` -> `report_out/sr_report.md`.

## What it does
- **Levels.** Candidates are swing highs/lows (N=3) on daily and weekly bars
  (last 63 sessions), 5m bars (last 10 sessions), PDH/PDL/PDC and premarket
  high/low. Candidates within 0.25 x daily ATR cluster into one zone. The zone
  keeps its first price, so past grades never move. Whole dollars near price
  are their own levels and are never merged.
- **Tests.** A test is price within 0.1 x dATR of a level. Every test is graded
  HELD, BROKE, FAKEOUT or UNRESOLVED (rules at the top of `grader.ts`), on 5m
  bars and on daily bars. Each test records its role, flip flag and reaction
  size in ATR.
- **Strength.** Strength = (holds+1)/(tests+2), weighted by recency (half-life
  20 sessions), from 5m tests. Raw counts are stored too.
- **Diagonal lines (5m).** There are two kinds:
  - `touch3` is the TrendlineEngine's active line with 3 or more touches.
  - `two_point` runs through the two most recent swing lows or highs.

  Both are graded with the same rules.
- **No lookahead.** A level exists from the moment its source is confirmed. A
  swing at bar p becomes known at the close of bar p+N.

## Tables (migration 033)
`sr_levels`, `sr_trendlines`, `sr_tests` (the app can read these) and
`sr_engine_state` (service role only).

## Running it
- **Backfill (once):** `npx tsx --env-file=.env.local scripts/srBackfill.ts`.
  Use `--reset` to redo it. Run it again after any change to `SR` or
  `engineVersion`, because the nightly job refuses state from another engine
  version.
- **Nightly:** the `nightly-snapshots` cron (`?job=levels`, or the default
  `all`) processes every session that closed since the stored state. Missed
  nights catch up on their own.
- **Guarantee:** stopping after a session and resuming from the saved JSON
  state gives exactly the same tests as one pass. This is tested in
  `engine.test.ts`, and was verified on real IWM data through the database
  (1,584/1,584 tests identical).
