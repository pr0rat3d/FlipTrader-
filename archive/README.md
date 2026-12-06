# archive/

Retired code, kept so it can be restored. Nothing here is deployed: Vercel only
serves `api/`, and the app only bundles what `src/` imports. Everything still
typechecks (`tsconfig.json` includes `archive/`).

Retired in Phase 2 (2026-12-05) after the Phase 1 ATR rescore
(`report_out/atr_rescore.md`, n = setups):

| What | Why | Restore |
|---|---|---|
| TTTF/DTTF/STTF alerts, IV, ORB, PBC, REM (`server/retiredConfluenceSignals.ts`, `server/signalDetection.ts`, `server/pullbackConfluence.ts`, `server/remora.ts`) | all negative avg R (IV −0.035, ORB −0.047, STTF −0.060, DTTF −0.155, TTTF −0.052), PBC n=13, REM n=0 | flip the flag in `server/signals/config.ts`; scan-confluence imports the runner when any flag is on |
| EMAB, CCI reset (`server/emaBreakout.ts`, `server/cciReset.ts`) | backtest-only prototypes, no edge | `scripts/backtestRun.ts` imports them from here |
| Swing stock scanner: `api/cron/scan-swings.ts`, `api/cron/rank-market-cap.ts`, `api/tracked-universe.ts`, `api/symbol-search.ts`, `server/macroScan.ts`, `server/macroConditions.ts`, `server/economicCalendar.ts`, `server/marketCapRanking.ts`, `server/swingUniverse.ts` | only fed the Scanner tab; swing trading was removed 10-27 | move the endpoint back under `api/` and re-enable its cron-job.org job |
| UI: `src/components/Indicators.tsx`, `Scanner.tsx`, `WatchlistManager.tsx`, `charts/ChartPrimitives.tsx`, `src/hooks/useIndicatorSnapshots.ts`, `src/lib/supabaseRetired.ts` | app reduced to live alerts, history, scoreboard, settings | move back and re-add the tab in `src/App.tsx` |

Still live on purpose: TTTF/DTTF/STTF **detection** (DIV is suppressed when it
fires - removing it would change execution), ORB/candlestick/opening-range
helpers (DIV's confidence modifiers use them), `track-profit-targets`
(`execute-alerts` only takes legs it still marks open).

DB tables are untouched; retired code just stops writing to them.
