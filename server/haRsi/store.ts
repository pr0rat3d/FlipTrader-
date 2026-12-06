// ha_rsi_alerts / ha_rsi_state_log writes (service role). Keys are
// deterministic, so re-running a replay never duplicates rows.
import { supabase } from '../supabaseAdmin.js'
import { HA_RSI } from '../config.js'
import { HaRsiEvent, StateEvent } from './detector.js'
import { OptionPick } from './options.js'

export type AlertSource = 'live' | 'official' | 'backfill'

const num = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : v)

export const isAlertVariant = (e: { mode: string; candles: string }) =>
  e.mode === HA_RSI.alertVariant.mode && e.candles === HA_RSI.alertVariant.candles

export const alertRow = (e: HaRsiEvent, source: AlertSource, option: OptionPick | null, pushedAt: string | null = null) => ({
  alert_key: e.key, kind: e.kind, setup_key: e.setupKey, source, symbol: e.symbol, feed: e.feed, mode: e.mode, candles: e.candles,
  is_alert_variant: isAlertVariant(e), direction: e.direction, alert_time: new Date(e.alertMs).toISOString(), entry_price: e.entry,
  rsi_ha_1m: num(e.rsi.ha.m1), rsi_ha_3m: num(e.rsi.ha.m3), rsi_ha_5m: num(e.rsi.ha.m5),
  rsi_reg_1m: num(e.rsi.regular.m1), rsi_reg_3m: num(e.rsi.regular.m3), rsi_reg_5m: num(e.rsi.regular.m5),
  f_divergence: e.factors.divergence, f_horizontal: e.factors.horizontal, f_diagonal: e.factors.diagonal,
  f_diagonal_touch3: e.factors.diagonalTouch3, f_diagonal_two_point: e.factors.diagonalTwoPoint, f_whole_dollar: e.factors.wholeDollar,
  f_gex: e.factors.gex, f_ha_flip: e.factors.haFlip, f_ha_flip_1m: e.factors.haFlip1m, f_ha_flip_3m: e.factors.haFlip3m, f_ha_flip_5m: e.factors.haFlip5m,
  koala_score: e.koalaScore, factor_count: e.factorCount, high_confluence: e.highConfluence, grok_high: e.grokHigh,
  details: e.details, atr_5m: num(e.atr5m), tp1: e.tp?.[0] ?? null, tp2: e.tp?.[1] ?? null, tp3: e.tp?.[2] ?? null, stop: e.stop,
  context: e.context, chart: e.chart,
  option_symbol: option?.contract ?? null, option: option ?? null, option_entry: num(option?.entry),
  option_r_tp1: num(option?.optionR?.[0]), option_r_tp2: num(option?.optionR?.[1]), option_r_tp3: num(option?.optionR?.[2]),
  sr_stale: e.srStale, pushed_at: pushedAt
})

// Last push for this symbol + direction (live alerts), for the cooldown.
export const lastPushMs = async (symbol: string, direction: string): Promise<number | null> => {
  const { data, error } = await supabase.from('ha_rsi_alerts').select('pushed_at').eq('symbol', symbol).eq('direction', direction)
    .not('pushed_at', 'is', null).order('pushed_at', { ascending: false }).limit(1)
  if (error) throw new Error(`last push lookup failed: ${error.message}`)
  return data?.[0]?.pushed_at ? Date.parse(data[0].pushed_at) : null
}

export const stateRow = (s: StateEvent, source: AlertSource) => ({
  state_key: s.key, source, symbol: s.symbol, feed: s.feed, mode: s.mode, candles: s.candles, t: new Date(s.t).toISOString(),
  from_dir: s.from, to_dir: s.to, setup_key: s.setupKey
})

const insertIgnore = async (table: string, rows: object[], onConflict: string) => {
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from(table).upsert(rows.slice(i, i + 500), { onConflict, ignoreDuplicates: true })
    if (error) throw new Error(`${table} insert failed: ${error.message}`)
  }
}

export const insertAlerts = (rows: ReturnType<typeof alertRow>[]) => insertIgnore('ha_rsi_alerts', rows, 'alert_key')
export const insertStates = (rows: ReturnType<typeof stateRow>[]) => insertIgnore('ha_rsi_state_log', rows, 'state_key')

export const existingAlertKeys = async (keys: string[]): Promise<Set<string>> => {
  const out = new Set<string>()
  for (let i = 0; i < keys.length; i += 200) {
    const { data, error } = await supabase.from('ha_rsi_alerts').select('alert_key').in('alert_key', keys.slice(i, i + 200))
    if (error) throw new Error(`ha_rsi_alerts lookup failed: ${error.message}`)
    for (const r of data ?? []) out.add(r.alert_key)
  }
  return out
}
