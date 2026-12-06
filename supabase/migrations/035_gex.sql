-- Phase 5 (2026-12-06): ESTIMATED gamma exposure (GEX) and king nodes for
-- SPY/QQQ/IWM, built from oi_snapshots (server/gex). Dealer positioning is not
-- public: every number here applies a fixed convention to public open interest.
-- King node touches are scored into atr_outcomes as source
-- 'gex_king:<feed>:fade' and 'gex_king:<feed>:break', alert_type GEXK.
-- Never read by execution.

create table if not exists gex_profiles (
  id bigserial primary key,
  applies_to date not null, -- the session this profile is for
  underlying text not null,
  snapshot_date date not null, -- oi_snapshots.snapshot_date it was built from
  computed_at timestamptz not null default now(),
  ref_time timestamptz not null, -- gamma evaluated at this instant (the session open)
  spot numeric not null,
  oi_date date, -- newest open_interest_date used (Alpaca's OI lags)
  convention text not null,
  daily_atr numeric, -- 14-day ATR at build time (for the 0.25 x dATR level overlay)
  total_net_gex numeric not null,
  king_strike numeric,
  king_net_gex numeric,
  king_strike_alpaca numeric, -- king if Alpaca's own gamma were used (sanity check)
  top_nodes jsonb not null, -- [{rank, strike, netGex, sign}]
  strikes jsonb not null, -- [{strike, callGex, putGex, netGex, callOi, putOi, netGexAlpaca}]
  stats jsonb not null,
  unique (applies_to, underlying)
);
create index if not exists gex_profiles_underlying_idx on gex_profiles (underlying, applies_to desc);

create table if not exists gex_king_touches (
  id uuid primary key default gen_random_uuid(),
  touch_key text not null unique,
  source text not null check (source in ('live', 'official')),
  feed text not null check (feed in ('iex', 'sip')),
  underlying text not null,
  session_date date not null,
  touch_time timestamptz not null, -- close of the touching 1m bar
  king_strike numeric not null,
  king_net_gex numeric not null,
  king_sign int not null check (king_sign in (-1, 1)),
  approach text not null check (approach in ('from_below', 'from_above')),
  entry_price numeric not null,
  atr_5m numeric,
  fade_direction text not null check (fade_direction in ('bullish', 'bearish')),
  break_direction text not null check (break_direction in ('bullish', 'bearish')),
  expected text not null check (expected in ('fade', 'break')),
  expected_direction text not null check (expected_direction in ('bullish', 'bearish')),
  tp1 numeric, tp2 numeric, tp3 numeric, stop numeric, -- expected direction, Phase 1 rules
  pushed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists gex_king_touches_time_idx on gex_king_touches (touch_time);

alter table gex_profiles enable row level security;
alter table gex_king_touches enable row level security;
drop policy if exists "Anyone can read gex profiles" on gex_profiles;
create policy "Anyone can read gex profiles" on gex_profiles for select using (true);
drop policy if exists "Anyone can read gex king touches" on gex_king_touches;
create policy "Anyone can read gex king touches" on gex_king_touches for select using (true);
