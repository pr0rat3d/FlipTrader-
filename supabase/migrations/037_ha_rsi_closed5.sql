-- HA-RSI shadow variant 'closed5' (2026-12-08): closed bars, checked only every
-- 5 minutes on the session grid, like the Koala bot's scan cadence.
alter table ha_rsi_alerts drop constraint if exists ha_rsi_alerts_mode_check;
alter table ha_rsi_alerts add constraint ha_rsi_alerts_mode_check check (mode in ('closed', 'repaint', 'closed5'));
