import { createClient } from '@supabase/supabase-js'
import type { AtrOutcome, ScoreboardRow, SrLevel, HaRsiAlert, HaRsiFactorStat, GexProfileRow, GexKingTouch } from '../types'

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error('Missing Supabase credentials')
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey)

export const subscribeToAlerts = (callback: (alert: any) => void) => {
  return supabase
    .channel('day_trade_alerts')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'day_trade_alerts' }, callback)
    .subscribe()
}

export const subscribeToProfitTargets = (callback: (target: any) => void) => {
  return supabase
    .channel('profit_targets')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'profit_targets' }, callback)
    .subscribe()
}

export const getAlerts = async () => {
  const { data, error } = await supabase
    .from('day_trade_alerts')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(50)

  if (error) throw error
  return data
}

// Dashboard-only: scoped to today so the active-alerts view doesn't accumulate
// every alert ever fired - anything older belongs in the Alert History list
// under it (getAlerts()'s full unscoped list), not cluttering "what's
// live right now."
export const getTodayAlerts = async () => {
  const { data, error } = await supabase
    .from('day_trade_alerts')
    .select('*')
    .gte('timestamp', startOfTodayNY())
    .order('created_at', { ascending: false })
    .limit(50)

  if (error) throw error
  return data
}

// Lightweight - just enough for the Dashboard to know whether each alert's
// legs are still live (at least one 'open') or fully resolved (stopped_out/
// expired/target_hit), without pulling every profit_targets column.
export const getTodayLegStatuses = async (): Promise<{ id: string; day_trade_alert_id: string; status: string }[]> => {
  const { data, error } = await supabase
    .from('profit_targets')
    .select('id, day_trade_alert_id, status')
    .gte('entry_time', startOfTodayNY())

  if (error) throw error
  return data || []
}

export const getProfitTargetsForAlert = async (alertId: string) => {
  const { data, error } = await supabase
    .from('profit_targets')
    .select('*')
    .eq('day_trade_alert_id', alertId)

  if (error) throw error
  return data
}

// Minutes a timezone is offset from UTC at a given instant (positive = ahead
// of UTC) - computed by rendering the instant's wall-clock time in that zone,
// re-interpreting those same numbers as if they were UTC, and diffing against
// the true UTC instant. Standard technique for converting a timezone's local
// midnight to a UTC instant without a date library.
const tzOffsetMinutes = (date: Date, timeZone: string): number => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(date)

  const get = (type: string) => Number(parts.find(p => p.type === type)?.value)
  const asUTC = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
  return (asUTC - date.getTime()) / 60_000
}

// Start of the current NY calendar day, expressed as a UTC ISO timestamp.
export const startOfTodayNY = (): string => {
  const now = new Date()
  const offsetMinutes = tzOffsetMinutes(now, 'America/New_York')

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now)
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value)

  const nyMidnightAsUTCNumbers = Date.UTC(get('year'), get('month') - 1, get('day'), 0, 0, 0)
  return new Date(nyMidnightAsUTCNumbers - offsetMinutes * 60_000).toISOString()
}

export const getLatestPrice = async (symbol: string, category: 'day_trade' | 'swing'): Promise<number | null> => {
  const { data, error } = await supabase
    .from('indicator_snapshots')
    .select('close_price')
    .eq('symbol', symbol)
    .eq('category', category)
    .order('timestamp', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) throw error
  return data?.close_price ?? null
}

export const subscribeToIndicatorSnapshots = (symbol: string, callback: (row: any) => void) => {
  return supabase
    .channel(`indicator_snapshots:${symbol}`)
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'indicator_snapshots', filter: `symbol=eq.${symbol}` },
      callback
    )
    .subscribe()
}

export const getExecutionSettings = async () => {
  const { data, error } = await supabase
    .from('execution_settings')
    .select('*')
    .eq('id', 1)
    .single()

  if (error) throw error
  return data
}

export const setExecutionEnabled = async (isEnabled: boolean) => {
  const { error } = await supabase
    .from('execution_settings')
    .update({ is_enabled: isEnabled, updated_at: new Date().toISOString() })
    .eq('id', 1)

  if (error) throw error
}


// Phase 1 ATR outcomes (publicly readable).
const ATR_OUTCOME_COLUMNS = 'source, source_id, alert_id, alert_type, symbol, direction, alert_time, entry_price, scoring_status, atr_at_alert, tp1_price, tp2_price, tp3_price, stop_price, outcome, no_result_reason, max_tp_reached, time_to_outcome_sec, r_multiple_flat, r_multiple_scaled, same_bar_tie, is_setup_start'

export const getAtrOutcomesForAlert = async (alertId: string): Promise<AtrOutcome[]> => {
  const { data, error } = await supabase.from('atr_outcomes').select(ATR_OUTCOME_COLUMNS).eq('alert_id', alertId)
  if (error) throw error
  return (data ?? []) as unknown as AtrOutcome[]
}

export const getRecentAtrOutcomes = async (opts: { alertType?: string; setupsOnly?: boolean; limit?: number } = {}): Promise<AtrOutcome[]> => {
  let q = supabase.from('atr_outcomes').select(ATR_OUTCOME_COLUMNS).eq('scoring_status', 'scored').order('alert_time', { ascending: false }).limit(opts.limit ?? 200)
  if (opts.alertType) q = q.eq('alert_type', opts.alertType)
  if (opts.setupsOnly) q = q.eq('is_setup_start', true)
  const { data, error } = await q
  if (error) throw error
  return (data ?? []) as unknown as AtrOutcome[]
}

export const getScoreboard = async (since: Date, setupsOnly: boolean): Promise<ScoreboardRow[]> => {
  const { data, error } = await supabase.rpc('atr_scoreboard', { p_since: since.toISOString(), p_setups_only: setupsOnly })
  if (error) throw error
  return ((data ?? []) as any[]).map(r => ({ ...r, sum_r_flat: Number(r.sum_r_flat), sum_r_scaled: Number(r.sum_r_scaled), sum_win_r_scaled: Number(r.sum_win_r_scaled) }))
}

// Phase 3: active graded S/R levels for one symbol (publicly readable).
export const getSrLevels = async (symbol: string, includeWholeDollars: boolean): Promise<SrLevel[]> => {
  let q = supabase.from('sr_levels')
    .select('level_key, symbol, kind, price, zone_low, zone_high, sources, source_timeframes, tests_5m, holds_5m, breaks_5m, fakeouts_5m, strength, last_test_at, flipped_at, last_session')
    .eq('symbol', symbol).eq('active', true).order('price', { ascending: true }).limit(1000)
  if (!includeWholeDollars) q = q.eq('kind', 'zone')
  const { data, error } = await q
  if (error) throw error
  return ((data ?? []) as any[]).map(r => ({ ...r, price: Number(r.price), zone_low: Number(r.zone_low), zone_high: Number(r.zone_high), strength: r.strength == null ? null : Number(r.strength) }))
}

// Phase 4: latest HA-RSI TTF alerts of the alert variant (closed bars, HA).
export const getHaRsiAlerts = async (limit = 6): Promise<HaRsiAlert[]> => {
  const { data, error } = await supabase.from('ha_rsi_alerts').select('*')
    .eq('is_alert_variant', true).order('alert_time', { ascending: false }).limit(limit)
  if (error) throw error
  const num = (v: any) => (v == null ? null : Number(v))
  return ((data ?? []) as any[]).map(r => ({
    ...r, entry_price: Number(r.entry_price), atr_5m: num(r.atr_5m), tp1: num(r.tp1), tp2: num(r.tp2), tp3: num(r.tp3), stop: num(r.stop),
    rsi_ha_1m: num(r.rsi_ha_1m), rsi_ha_3m: num(r.rsi_ha_3m), rsi_ha_5m: num(r.rsi_ha_5m), rsi_reg_1m: num(r.rsi_reg_1m), rsi_reg_3m: num(r.rsi_reg_3m), rsi_reg_5m: num(r.rsi_reg_5m)
  }))
}

export const getHaRsiOutcomes = async (ids: string[]): Promise<AtrOutcome[]> => {
  if (!ids.length) return []
  const { data, error } = await supabase.from('atr_outcomes').select('*').in('source_id', ids)
  if (error) throw error
  return (data ?? []) as unknown as AtrOutcome[]
}

// All-time per-factor stats, official SIP record of the alert variant.
export const getHaRsiFactorStats = async (): Promise<HaRsiFactorStat[]> => {
  const { data, error } = await supabase.rpc('ha_rsi_factor_stats', { p_feed: 'sip', p_mode: 'closed', p_candles: 'ha' })
  if (error) throw error
  return ((data ?? []) as any[]).map(r => ({ ...r, n: Number(r.n), wins: Number(r.wins), losses: Number(r.losses), no_result: Number(r.no_result), tp1: Number(r.tp1), tp2: Number(r.tp2), tp3: Number(r.tp3), sum_r_flat: Number(r.sum_r_flat), sum_r_scaled: Number(r.sum_r_scaled) }))
}

// Phase 5: newest estimated GEX profile per underlying (the one for the
// current or next session).
export const getGexProfiles = async (): Promise<GexProfileRow[]> => {
  const { data, error } = await supabase.from('gex_profiles')
    .select('applies_to, underlying, snapshot_date, spot, oi_date, convention, daily_atr, total_net_gex, king_strike, king_net_gex, top_nodes')
    .order('applies_to', { ascending: false }).limit(15)
  if (error) throw error
  const latest = new Map<string, GexProfileRow>()
  for (const r of (data ?? []) as any[]) {
    if (latest.has(r.underlying)) continue
    latest.set(r.underlying, {
      ...r, spot: Number(r.spot), daily_atr: r.daily_atr == null ? null : Number(r.daily_atr), total_net_gex: Number(r.total_net_gex),
      king_strike: r.king_strike == null ? null : Number(r.king_strike), king_net_gex: r.king_net_gex == null ? null : Number(r.king_net_gex)
    })
  }
  return [...latest.values()]
}

export const getKingTouches = async (limit = 8): Promise<GexKingTouch[]> => {
  const { data, error } = await supabase.from('gex_king_touches')
    .select('id, source, feed, underlying, session_date, touch_time, king_strike, king_net_gex, king_sign, approach, entry_price, expected, expected_direction')
    .order('touch_time', { ascending: false }).limit(limit)
  if (error) throw error
  return ((data ?? []) as any[]).map(r => ({ ...r, king_strike: Number(r.king_strike), king_net_gex: Number(r.king_net_gex), entry_price: Number(r.entry_price) }))
}

// Phase 6: nightly recaps (same content as the email).
export const getRecapList = async (limit = 30): Promise<Array<{ session_date: string; status: string; email_status: string | null; error: string | null }>> => {
  const { data, error } = await supabase.from('daily_recaps').select('session_date, status, email_status, error').order('session_date', { ascending: false }).limit(limit)
  if (error) throw error
  return (data ?? []) as any[]
}

export const getRecapHtml = async (date: string): Promise<string | null> => {
  const { data, error } = await supabase.from('daily_recaps').select('html').eq('session_date', date).maybeSingle()
  if (error) throw error
  return (data?.html as string | null) ?? null
}
