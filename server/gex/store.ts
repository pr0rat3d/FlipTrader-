// Build and store estimated GEX profiles from oi_snapshots, and read them back
// (Phase 5). Read-only towards trading.
import { supabase } from '../supabaseAdmin.js'
import { GEX } from '../config.js'
import { getSessions, nyDate } from '../scoring/marketData.js'
import { wilderAtr } from '../../shared/indicators/atrTradingView.js'
import { loadDailyBars, shiftDate } from '../srEngine/data.js'
import { buildProfile, GexNode, GexProfile, OiRow } from './profile.js'
import { KingTouch } from './kingTouch.js'

const PAGE = 1000

export const loadOiRows = async (underlying: string, snapshotDate: string): Promise<{ rows: OiRow[]; spot: number | null }> => {
  const rows: any[] = []
  for (let off = 0; ; off += PAGE) {
    const { data, error } = await supabase.from('oi_snapshots')
      .select('option_symbol, expiration_date, strike, contract_type, open_interest, open_interest_date, close_price, implied_volatility, gamma, bid, ask, underlying_price')
      .eq('underlying', underlying).eq('snapshot_date', snapshotDate).order('option_symbol').range(off, off + PAGE - 1)
    if (error) throw error
    rows.push(...(data ?? []))
    if (!data || data.length < PAGE) break
  }
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v))
  return {
    spot: rows.length ? Number(rows[0].underlying_price) : null,
    rows: rows.map(r => ({
      option_symbol: r.option_symbol, expiration_date: r.expiration_date, strike: Number(r.strike), contract_type: r.contract_type,
      open_interest: n(r.open_interest), open_interest_date: r.open_interest_date, close_price: n(r.close_price),
      implied_volatility: n(r.implied_volatility), gamma: n(r.gamma), bid: n(r.bid), ask: n(r.ask)
    }))
  }
}

// The session a snapshot taken at nowMs on snapshotDate is for: that same day
// if taken before its open, otherwise the next session.
export const sessionFor = async (snapshotDate: string, nowMs: number) => {
  const s = await getSessions(snapshotDate, shiftDate(snapshotDate, 10))
  return s.find(x => x.date > snapshotDate || (x.date === snapshotDate && nowMs < x.openMs)) ?? null
}

export const buildAndStoreProfiles = async (snapshotDate: string, nowMs = Date.now(), symbols: readonly string[] = GEX.symbols) => {
  const target = await sessionFor(snapshotDate, nowMs)
  if (!target) throw new Error(`no session after ${snapshotDate}`)
  const out: Record<string, unknown> = {}
  for (const symbol of symbols) {
    const { rows, spot } = await loadOiRows(symbol, snapshotDate)
    if (!rows.length || spot === null) { out[symbol] = { error: `no oi_snapshots rows for ${snapshotDate}` }; continue }
    const p = buildProfile(rows, spot, target.openMs)
    let datr: number | null = null
    try {
      const daily = await loadDailyBars(symbol, shiftDate(snapshotDate, -60), snapshotDate)
      datr = wilderAtr(daily.map(d => ({ h: d.h, l: d.l, c: d.c })), GEX.dailyAtrPeriod)
    } catch (e) { console.error(`GEX ${symbol}: daily ATR failed:`, e instanceof Error ? e.message : e) }
    const { error } = await supabase.from('gex_profiles').upsert({
      applies_to: target.date, underlying: symbol, snapshot_date: snapshotDate, computed_at: new Date(nowMs).toISOString(),
      ref_time: new Date(p.refMs).toISOString(), spot, oi_date: p.oiDate, convention: GEX.convention, daily_atr: datr,
      total_net_gex: p.totalNetGex, king_strike: p.king?.strike ?? null, king_net_gex: p.king?.netGex ?? null,
      king_strike_alpaca: p.kingAlpaca, top_nodes: p.top, strikes: p.strikes, stats: p.stats
    }, { onConflict: 'applies_to,underlying' })
    if (error) throw new Error(`gex_profiles upsert failed: ${error.message}`)
    out[symbol] = { appliesTo: target.date, oiDate: p.oiDate, king: p.king?.strike ?? null, kingAlpaca: p.kingAlpaca, top: p.top.map(t => t.strike), used: p.stats.used, noOi: p.stats.noOi, noIv: p.stats.noIv }
  }
  return out
}

export interface StoredProfile { appliesTo: string; underlying: string; king: GexNode | null; top: GexNode[]; dailyAtr: number | null; oiDate: string | null; spot: number }

export const loadProfile = async (underlying: string, sessionDate: string): Promise<StoredProfile | null> => {
  const { data, error } = await supabase.from('gex_profiles')
    .select('applies_to, underlying, top_nodes, daily_atr, oi_date, spot')
    .eq('underlying', underlying).eq('applies_to', sessionDate).maybeSingle()
  if (error) throw error
  if (!data) return null
  const top = (data.top_nodes ?? []) as GexNode[]
  return { appliesTo: data.applies_to, underlying: data.underlying, king: top[0] ?? null, top, dailyAtr: data.daily_atr === null ? null : Number(data.daily_atr), oiDate: data.oi_date, spot: Number(data.spot) }
}

export const touchRow = (t: KingTouch, source: 'live' | 'official', pushedAt: string | null = null) => ({
  touch_key: t.key, source, feed: t.feed, underlying: t.symbol, session_date: t.date, touch_time: new Date(t.alertMs).toISOString(),
  king_strike: t.king.strike, king_net_gex: t.king.netGex, king_sign: t.king.sign, approach: t.approach, entry_price: t.entry,
  atr_5m: t.atr5m, fade_direction: t.fadeDir, break_direction: t.breakDir, expected: t.expected, expected_direction: t.expectedDir,
  tp1: t.tp?.[0] ?? null, tp2: t.tp?.[1] ?? null, tp3: t.tp?.[2] ?? null, stop: t.stop, pushed_at: pushedAt
})

export const insertTouches = async (rows: object[]) => {
  if (!rows.length) return
  const { error } = await supabase.from('gex_king_touches').upsert(rows, { onConflict: 'touch_key', ignoreDuplicates: true })
  if (error) throw new Error(`gex_king_touches insert failed: ${error.message}`)
}

export const existingTouchKeys = async (keys: string[]): Promise<Set<string>> => {
  if (!keys.length) return new Set()
  const { data, error } = await supabase.from('gex_king_touches').select('touch_key').in('touch_key', keys)
  if (error) throw error
  return new Set((data ?? []).map(r => r.touch_key))
}

export { nyDate }
