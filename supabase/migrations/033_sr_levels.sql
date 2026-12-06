-- Phase 3 (2026-12-06): historical support/resistance engine.
-- Written by scripts/srBackfill.ts (once) and the nightly-snapshots cron
-- (one session per night). Engine: server/srEngine. Thresholds: SR in
-- server/config.ts.

-- Horizontal levels: clustered zones and whole dollars.
create table if not exists sr_levels (
  id bigserial primary key,
  level_key text not null unique,
  symbol text not null,
  kind text not null check (kind in ('zone', 'whole_dollar')),
  price numeric not null,
  zone_low numeric not null,
  zone_high numeric not null,
  zone_width numeric generated always as (zone_high - zone_low) stored,
  sources text[] not null, -- swing_1d_high, swing_1w_low, swing_5m_low, pdh, pdl, pdc, pmh, pml, whole_dollar
  source_timeframes text[] not null, -- 1w, 1d, 5m, pm, price
  created_at timestamptz not null, -- when the level became known (no lookahead)
  last_source_at timestamptz not null,
  datr_at_creation numeric not null,
  -- 5m grading (strength basis) and daily grading. tests = held+broke+fakeout.
  tests_5m int not null default 0,
  holds_5m int not null default 0,
  breaks_5m int not null default 0,
  fakeouts_5m int not null default 0,
  graded_5m int not null default 0, -- incl. unresolved
  tests_1d int not null default 0,
  holds_1d int not null default 0,
  breaks_1d int not null default 0,
  fakeouts_1d int not null default 0,
  strength numeric, -- recency-weighted (holds+1)/(tests+2), 5m, as of last_session
  strength_raw numeric, -- unweighted
  strength_1d numeric,
  last_test_at timestamptz,
  flipped_at timestamptz,
  active boolean not null default true,
  last_session date not null,
  engine_version int not null,
  updated_at timestamptz not null default now()
);
create index if not exists sr_levels_symbol_active on sr_levels (symbol, active, price);

-- Diagonal lines on 5m bars.
create table if not exists sr_trendlines (
  id bigserial primary key,
  line_key text not null unique,
  symbol text not null,
  kind text not null check (kind in ('touch3', 'two_point')),
  role text not null check (role in ('support', 'resistance')), -- built from lows / highs
  a_time timestamptz not null,
  a_price numeric not null,
  a_bar bigint not null, -- engine's global regular-session 5m bar index
  b_time timestamptz not null,
  b_price numeric not null,
  b_bar bigint not null,
  touches int not null,
  confirmed_at timestamptz not null,
  retired_at timestamptz,
  tests int not null default 0,
  holds int not null default 0,
  breaks int not null default 0,
  fakeouts int not null default 0,
  engine_version int not null,
  updated_at timestamptz not null default now()
);
create index if not exists sr_trendlines_symbol on sr_trendlines (symbol, kind, confirmed_at);

-- Every graded test of every level / line.
create table if not exists sr_tests (
  id bigserial primary key,
  test_key text not null unique,
  symbol text not null,
  target_type text not null check (target_type in ('level', 'trendline')),
  target_key text not null, -- sr_levels.level_key or sr_trendlines.line_key
  target_kind text not null, -- zone, whole_dollar, touch3, two_point
  timeframe text not null check (timeframe in ('5m', '1d')),
  session_date date not null,
  test_start timestamptz not null,
  resolved_at timestamptz not null,
  role text not null check (role in ('support', 'resistance')),
  outcome text not null check (outcome in ('held', 'broke', 'fakeout', 'unresolved')),
  reaction_atr numeric not null,
  level_price numeric not null,
  atr_used numeric not null,
  is_flip_test boolean not null,
  test_number int not null,
  engine_version int not null,
  created_at timestamptz not null default now()
);
create index if not exists sr_tests_target on sr_tests (target_key, test_start);
create index if not exists sr_tests_symbol_date on sr_tests (symbol, session_date);

-- Engine state between nightly runs (server-only).
create table if not exists sr_engine_state (
  symbol text primary key,
  last_session date not null,
  engine_version int not null,
  state jsonb not null,
  updated_at timestamptz not null default now()
);

alter table sr_levels enable row level security;
alter table sr_trendlines enable row level security;
alter table sr_tests enable row level security;
alter table sr_engine_state enable row level security;
drop policy if exists sr_levels_read on sr_levels;
create policy sr_levels_read on sr_levels for select using (true);
drop policy if exists sr_trendlines_read on sr_trendlines;
create policy sr_trendlines_read on sr_trendlines for select using (true);
drop policy if exists sr_tests_read on sr_tests;
create policy sr_tests_read on sr_tests for select using (true);
-- sr_engine_state: no policies -> service role only.
