-- Phase 1 (2026-12-05): one scoring standard for every alert, plus open-
-- interest collection. Additive only: no existing table or column changes,
-- and the % milestone tracking on profit_targets keeps running alongside.

-- One row per scored alert leg, from any source. Scoring rules and both R
-- formulas: server/scoring/atrScorer.ts. Thresholds: server/scoring/config.ts.
CREATE TABLE atr_outcomes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- 'day_trade_leg' (source_id = profit_targets.id), 'grok' / other external
  -- sources (source_id = external_alerts.id)
  source TEXT NOT NULL,
  source_id UUID NOT NULL,
  alert_id UUID, -- day_trade_alerts.id for day-trade legs
  alert_type TEXT NOT NULL, -- DIV, DTTF, IV, ORB, ... or the external source
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('bullish', 'bearish')),
  alert_time TIMESTAMPTZ NOT NULL,
  entry_price DECIMAL(12, 4) NOT NULL,
  -- scored | no_session (holiday/weekend) | outside_session | no_atr | no_bars
  scoring_status TEXT NOT NULL,
  atr_at_alert DECIMAL(12, 6),
  atr_timeframe TEXT, -- '5m'
  tp1_price DECIMAL(12, 4),
  tp2_price DECIMAL(12, 4),
  tp3_price DECIMAL(12, 4),
  stop_price DECIMAL(12, 4),
  window_end TIMESTAMPTZ,
  session_close TIMESTAMPTZ,
  outcome TEXT CHECK (outcome IN ('win', 'loss', 'no_result')),
  -- 'session_close' = Koala's no-result (window ran past the close);
  -- 'window_end' = 30 minutes ran out before the close with neither hit
  no_result_reason TEXT,
  max_tp_reached SMALLINT,
  time_to_outcome_sec INT,
  mfe_atr DECIMAL(10, 4),
  mae_atr DECIMAL(10, 4),
  r_multiple_scaled DECIMAL(10, 4),
  r_multiple_flat DECIMAL(10, 4),
  same_bar_tie BOOLEAN NOT NULL DEFAULT false,
  bars_in_window SMALLINT,
  -- First row of a chain of same type+symbol+direction alerts less than
  -- SCORING.setupGapMin apart. Reports count setups, not rows.
  is_setup_start BOOLEAN NOT NULL DEFAULT true,
  scorer_version SMALLINT NOT NULL,
  scored_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source, source_id)
);

CREATE INDEX atr_outcomes_type_time_idx ON atr_outcomes (alert_type, alert_time);
CREATE INDEX atr_outcomes_time_idx ON atr_outcomes (alert_time);

ALTER TABLE atr_outcomes ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Anyone can read atr outcomes" ON atr_outcomes FOR SELECT USING (true);

-- Alerts from outside this app (first: the user's Grok scan), imported by
-- scripts/importExternalAlerts.ts and scored into atr_outcomes.
CREATE TABLE external_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source TEXT NOT NULL,
  alert_time TIMESTAMPTZ NOT NULL,
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('bullish', 'bearish')),
  condition TEXT,
  price DECIMAL(12, 4) NOT NULL,
  atr_external DECIMAL(12, 6), -- the source's own ATR, kept for comparison only
  rsi JSONB, -- e.g. {"1m": 28.1, "3m": 27.4, "5m": 29.9}
  confluence JSONB, -- flag name -> boolean
  raw JSONB NOT NULL, -- the original CSV row
  import_file TEXT,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source, symbol, alert_time, direction)
);

ALTER TABLE external_alerts ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Anyone can read external alerts" ON external_alerts FOR SELECT USING (true);

-- Nightly per-contract snapshot for SPY/QQQ/IWM, all expirations within 30
-- days (server/scoring/oiSnapshot.ts). OI comes from Alpaca's contracts
-- endpoint and lags: open_interest_date is the session it describes (usually
-- the prior session). IV/greeks/quotes come from Alpaca's option snapshots
-- (indicative feed) at snapshot time. Can't be backfilled.
CREATE TABLE oi_snapshots (
  id BIGSERIAL PRIMARY KEY,
  snapshot_date DATE NOT NULL, -- NY date the snapshot was taken
  underlying TEXT NOT NULL,
  underlying_price DECIMAL(12, 4),
  option_symbol TEXT NOT NULL,
  expiration_date DATE NOT NULL,
  strike DECIMAL(12, 2) NOT NULL,
  contract_type TEXT NOT NULL CHECK (contract_type IN ('call', 'put')),
  open_interest INT,
  open_interest_date DATE,
  close_price DECIMAL(12, 4),
  close_price_date DATE,
  implied_volatility DECIMAL(10, 6),
  delta DECIMAL(10, 6),
  gamma DECIMAL(12, 8),
  bid DECIMAL(12, 4),
  ask DECIMAL(12, 4),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (snapshot_date, option_symbol)
);

CREATE INDEX oi_snapshots_underlying_date_idx ON oi_snapshots (underlying, snapshot_date);

ALTER TABLE oi_snapshots ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Anyone can read oi snapshots" ON oi_snapshots FOR SELECT USING (true);
