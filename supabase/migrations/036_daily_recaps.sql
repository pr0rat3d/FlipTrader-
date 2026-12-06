-- Phase 6 (2026-12-06): nightly recap. One row per session, written by
-- nightly-snapshots?job=recap (server/recap). html is the app version (images
-- as data URIs); the email uses the same HTML with cid: images.

create table if not exists daily_recaps (
  session_date date primary key,
  generated_at timestamptz not null default now(),
  status text not null check (status in ('ok', 'count_mismatch', 'error')),
  html text, -- app version
  data jsonb, -- everything the recap shows
  counts jsonb, -- the alert count check: table rows vs database counts
  email_status text, -- sent / not_configured / failed / skipped
  email_id text,
  error text
);

alter table daily_recaps enable row level security;
drop policy if exists daily_recaps_read on daily_recaps;
create policy daily_recaps_read on daily_recaps for select using (true);

-- Scoreboard over [p_from, p_to): atr_scoreboard has no upper bound, which a
-- re-generated old recap needs for "all time as of that day".
create or replace function atr_scoreboard_range(p_from timestamptz, p_to timestamptz, p_setups_only boolean default false)
returns table (
  source text, alert_type text, n bigint, wins bigint, losses bigint, no_result bigint,
  tp1 bigint, tp2 bigint, tp3 bigint, ties bigint, sum_r_flat numeric, sum_r_scaled numeric
)
language sql stable as $$
  select o.source, o.alert_type, count(*),
    count(*) filter (where o.outcome = 'win'),
    count(*) filter (where o.outcome = 'loss'),
    count(*) filter (where o.outcome = 'no_result'),
    count(*) filter (where o.max_tp_reached >= 1),
    count(*) filter (where o.max_tp_reached >= 2),
    count(*) filter (where o.max_tp_reached >= 3),
    count(*) filter (where o.same_bar_tie),
    coalesce(sum(o.r_multiple_flat), 0),
    coalesce(sum(o.r_multiple_scaled), 0)
  from atr_outcomes o
  where o.scoring_status = 'scored' and o.alert_time >= p_from and o.alert_time < p_to
    and (not p_setups_only or o.is_setup_start)
  group by o.source, o.alert_type
$$;
grant execute on function atr_scoreboard_range(timestamptz, timestamptz, boolean) to anon, authenticated;
