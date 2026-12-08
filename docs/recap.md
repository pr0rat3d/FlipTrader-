# Nightly recap (Phase 6)

Built after the close by `nightly-snapshots?job=recap`, stored in `daily_recaps`, emailed through Resend, and shown on the app's **Recap** tab (the same HTML, images embedded). Times are in Central.

## Contents
- **Index cards (SPY, QQQ, IWM):** OHLC from the official daily bar, % change vs the prior close, an intraday sparkline of 5m closes (PNG), and the king node (estimated GEX) with whether the day's range touched it.
- **Scoreboard, today and all time:** n, wins, losses, no-results, win %, average and total R (flat and scaled) for every scored signal. Every alert is counted, repeats included. Shadow and official rows are labelled.
- **TP hit-rate rings (PNG), today and all time:** DIV (live), HA-RSI TTF (live, IEX) and HA-RSI TTF (official, SIP).
- **Every alert fired that day:**
  - each day-trade alert, with one row per leg;
  - each live HA-RSI alert-variant alert;
  - each live king node touch.
  Each row shows its Phase 1 outcome; an alert not scored yet shows "not scored".
- **Key levels for the next session:** the nearest high-strength Phase 3 zones above and below the close (held/broke/fakeout history), and the next session's estimated GEX top 5 with the OI date.
- **CSV attachment:** the day's alerts.

## The count check
Before sending, every category's table rows are compared with an independent database count (day-trade alerts, legs, HA-RSI live alerts, live king touches), and the rendered HTML's alert rows with the gathered list. On any mismatch the recap is **not** sent: the row is stored as `count_mismatch` with the reason, a "recap FAILED" email goes out instead, and the job returns HTTP 500.

## Scoring
The job first runs the Phase 1 scorer over the day (DIV legs, shadows, HA-RSI, king touches). The scorer otherwise only runs during the session, and the official replays land at night.

## Images
Charts are drawn as SVG and rasterised to PNG with `@resvg/resvg-js` (no SVG in the email). They contain no text, because Vercel functions have no system fonts; every number sits in the HTML.
- In the email they are inline attachments referenced by `cid:`.
- In the app they are data URIs.

## Setup (Vercel environment variables)
- `RESEND_API_KEY`
- `RECAP_EMAIL_TO`: comma-separated recipients.
- `RECAP_EMAIL_FROM` (optional): defaults to `FlipTrader <onboarding@resend.dev>`, Resend's test sender, which only delivers to the Resend account's own address until a sending domain is verified.

Without the key or a recipient, the recap is still built and stored (`email_status = not_configured`).

## Schedule
cron-job.org, trading nights, **after** the `oi` and `levels` jobs (which build the next session's GEX profile and the day's official HA-RSI and king-touch records). For example, 21:00 ET: `/api/cron/nightly-snapshots?job=recap`. Options: `&date=YYYY-MM-DD` rebuilds a past session; `&send=0` builds and stores without emailing.

## Files
- `server/recap/model.ts`: types, labels, the count check.
- `server/recap/data.ts`: gathers the data.
- `server/recap/charts.ts`: the PNGs.
- `server/recap/html.ts`: the HTML and the CSV.
- `server/recap/index.ts`: count check, store, send.
- `scripts/recapRun.ts`: builds locally, writes the HTML, PNGs and CSV.
- `src/components/RecapPage.tsx`
- `supabase/migrations/036_daily_recaps.sql`

## Two emails (2026-12-08)

| cron-job.org job | ET | What it sends |
|---|---|---|
| `nightly-snapshots?job=recap&part=day` | 16:25 Mon-Fri | The day's recap: index cards, scoreboard, every alert with outcome, hit-rate rings, R, CSV. Tomorrow's levels say "in the evening email". |
| `nightly-snapshots?job=recap&part=levels` | 21:00 Mon-Fri, after `oi` and `levels` | Tomorrow's key levels and estimated GEX only. Rebuilds the full recap (with tonight's official HA-RSI replay) for the app's Recap page. |

`part=full` (the default) still sends everything in one email. The count check runs on every part.
