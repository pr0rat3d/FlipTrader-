-- Phase 2 (2026-12-05). Additive only.

-- Shadow variants: logged and scored, never alerted, never traded. Kept out of
-- day_trade_alerts/profit_targets on purpose - execute-alerts reads those.
-- First variant: A5, DIV decided on closed 5m bars (server/signals/divClosedBarShadow.ts).
CREATE TABLE shadow_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  variant TEXT NOT NULL,
  symbol TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('bullish', 'bearish')),
  alert_time TIMESTAMPTZ NOT NULL,
  entry_price DECIMAL(12, 4) NOT NULL,
  confidence DECIMAL(6, 4),
  adx DECIMAL(8, 3),
  indices_triggered TEXT[],
  live_div_fired BOOLEAN, -- did live DIV fire the same direction in the same run
  details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX shadow_alerts_variant_time_idx ON shadow_alerts (variant, alert_time);

ALTER TABLE shadow_alerts ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Anyone can read shadow alerts" ON shadow_alerts FOR SELECT USING (true);

-- Scoreboard aggregate for the app (reads atr_outcomes, which is already
-- publicly readable). One row per source + alert type since p_since.
CREATE OR REPLACE FUNCTION atr_scoreboard(p_since TIMESTAMPTZ, p_setups_only BOOLEAN DEFAULT true)
RETURNS TABLE (
  source TEXT,
  alert_type TEXT,
  n BIGINT,
  wins BIGINT,
  losses BIGINT,
  no_result BIGINT,
  no_result_close BIGINT,
  tp1 BIGINT,
  tp2 BIGINT,
  tp3 BIGINT,
  ties BIGINT,
  sum_r_flat NUMERIC,
  sum_r_scaled NUMERIC,
  sum_win_r_scaled NUMERIC
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    o.source,
    o.alert_type,
    count(*),
    count(*) FILTER (WHERE o.outcome = 'win'),
    count(*) FILTER (WHERE o.outcome = 'loss'),
    count(*) FILTER (WHERE o.outcome = 'no_result'),
    count(*) FILTER (WHERE o.no_result_reason = 'session_close'),
    count(*) FILTER (WHERE o.max_tp_reached >= 1),
    count(*) FILTER (WHERE o.max_tp_reached >= 2),
    count(*) FILTER (WHERE o.max_tp_reached >= 3),
    count(*) FILTER (WHERE o.same_bar_tie),
    coalesce(sum(o.r_multiple_flat), 0),
    coalesce(sum(o.r_multiple_scaled), 0),
    coalesce(sum(o.r_multiple_scaled) FILTER (WHERE o.outcome = 'win'), 0)
  FROM atr_outcomes o
  WHERE o.scoring_status = 'scored'
    AND o.alert_time >= p_since
    AND (NOT p_setups_only OR o.is_setup_start)
  GROUP BY o.source, o.alert_type
$$;

GRANT EXECUTE ON FUNCTION atr_scoreboard(TIMESTAMPTZ, BOOLEAN) TO anon, authenticated;
