-- Phase 4 (2026-12-06): HA-RSI TTF (copy of the Koala TTF bot).
-- Written by the scan-ha-rsi cron (feed iex, live), the nightly official
-- replay (feed sip) and scripts/haRsiBackfill.ts (feed sip, source backfill).
-- Never read by execution. Scored into atr_outcomes as
-- source 'ha_rsi:<feed>:<mode>:<candles>', alert_type HARSI / HARSI_UP.

create table if not exists ha_rsi_alerts (
  id uuid primary key default gen_random_uuid(),
  alert_key text not null unique,
  kind text not null check (kind in ('entry', 'upgrade')),
  setup_key text not null,
  source text not null check (source in ('live', 'official', 'backfill')),
  symbol text not null,
  feed text not null check (feed in ('iex', 'sip')),
  mode text not null check (mode in ('closed', 'repaint')),
  candles text not null check (candles in ('ha', 'regular')),
  is_alert_variant boolean not null, -- the variant that pushes (others are shadow)
  direction text not null check (direction in ('bullish', 'bearish')),
  alert_time timestamptz not null, -- close of the 1m bar that triggered
  entry_price numeric not null,
  rsi_ha_1m numeric, rsi_ha_3m numeric, rsi_ha_5m numeric,
  rsi_reg_1m numeric, rsi_reg_3m numeric, rsi_reg_5m numeric,
  f_divergence boolean not null,
  f_horizontal boolean not null,
  f_diagonal boolean not null,
  f_diagonal_touch3 boolean not null,
  f_diagonal_two_point boolean not null,
  f_whole_dollar boolean not null,
  f_gex boolean not null, -- false until Phase 5
  f_ha_flip boolean not null,
  f_ha_flip_1m boolean not null, f_ha_flip_3m boolean not null, f_ha_flip_5m boolean not null,
  koala_score int not null, -- divergence + horizontal + whole dollar + gex + ha flip
  factor_count int not null, -- koala_score + diagonal
  high_confluence boolean not null, -- koala_score >= 3
  grok_high boolean not null, -- divergence + trendline
  details jsonb not null,
  atr_5m numeric, tp1 numeric, tp2 numeric, tp3 numeric, stop numeric,
  context jsonb not null,
  chart jsonb not null,
  option_symbol text,
  option jsonb, -- quote/IV/volume/OI at alert + Black-Scholes sim at TP1/2/3/stop
  option_entry numeric,
  option_r_tp1 numeric, option_r_tp2 numeric, option_r_tp3 numeric,
  sr_stale boolean not null default false,
  pushed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists ha_rsi_alerts_time on ha_rsi_alerts (alert_time desc);
create index if not exists ha_rsi_alerts_variant on ha_rsi_alerts (feed, mode, candles, kind, alert_time);

create table if not exists ha_rsi_state_log (
  id bigserial primary key,
  state_key text not null unique,
  source text not null,
  symbol text not null,
  feed text not null,
  mode text not null,
  candles text not null,
  t timestamptz not null,
  from_dir text,
  to_dir text,
  setup_key text,
  created_at timestamptz not null default now()
);
create index if not exists ha_rsi_state_log_t on ha_rsi_state_log (symbol, t);

alter table ha_rsi_alerts enable row level security;
alter table ha_rsi_state_log enable row level security;
drop policy if exists ha_rsi_alerts_read on ha_rsi_alerts;
create policy ha_rsi_alerts_read on ha_rsi_alerts for select using (true);
drop policy if exists ha_rsi_state_log_read on ha_rsi_state_log;
create policy ha_rsi_state_log_read on ha_rsi_state_log for select using (true);

-- All-time win rate / avg R per confluence factor (entries of one variant,
-- scored by the Phase 1 scorer). Every rate comes with its n.
create or replace function ha_rsi_factor_stats(p_feed text default 'sip', p_mode text default 'closed', p_candles text default 'ha')
returns table (factor text, present boolean, n bigint, wins bigint, losses bigint, no_result bigint, tp1 bigint, tp2 bigint, tp3 bigint, sum_r_flat numeric, sum_r_scaled numeric)
language sql stable as $$
  select f.factor, f.present, count(*), count(*) filter (where o.outcome = 'win'), count(*) filter (where o.outcome = 'loss'),
         count(*) filter (where o.outcome = 'no_result'),
         count(*) filter (where o.max_tp_reached >= 1), count(*) filter (where o.max_tp_reached >= 2), count(*) filter (where o.max_tp_reached >= 3),
         coalesce(sum(o.r_multiple_flat), 0), coalesce(sum(o.r_multiple_scaled), 0)
  from ha_rsi_alerts a
  join atr_outcomes o on o.source = 'ha_rsi:' || a.feed || ':' || a.mode || ':' || a.candles and o.source_id = a.id and o.scoring_status = 'scored'
  cross join lateral (values
    ('all', true), ('divergence', a.f_divergence), ('horizontal', a.f_horizontal), ('diagonal', a.f_diagonal),
    ('whole_dollar', a.f_whole_dollar), ('gex', a.f_gex), ('ha_flip', a.f_ha_flip), ('high_confluence', a.high_confluence), ('grok_high', a.grok_high)
  ) as f(factor, present)
  where a.kind = 'entry' and a.feed = p_feed and a.mode = p_mode and a.candles = p_candles
  group by f.factor, f.present
$$;
grant execute on function ha_rsi_factor_stats(text, text, text) to anon, authenticated;

-- scripts/haRsiBackfill.ts --reset: drop backfilled rows and their scores (service role only).
create or replace function ha_rsi_reset_backfill() returns void language sql as $$
  delete from atr_outcomes o using ha_rsi_alerts a where a.source = 'backfill' and o.source_id = a.id and o.source like 'ha_rsi:%';
  delete from ha_rsi_alerts where source = 'backfill';
  delete from ha_rsi_state_log where source = 'backfill';
$$;
revoke execute on function ha_rsi_reset_backfill() from public, anon, authenticated;
