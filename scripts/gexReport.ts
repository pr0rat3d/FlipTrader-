// Phase 5 report: estimated GEX / king nodes.
//   npx tsx --env-file=.env.local scripts/gexReport.ts [--force]
// Refuses to report until GEX.minSessionsForReport sessions have a profile
// (the plan: only after >= 20 sessions of snapshots); --force prints anyway,
// marked as too early. Official record only (SIP replay).
// Writes report_out/gex_report.md.
import fs from 'fs'
import { supabase } from '../server/supabaseAdmin.js'
import { GEX } from '../server/config.js'
import { groupStats, statsTable, ScoredRow } from '../server/scoring/report.js'

const PAGE = 1000
const fetchAll = async (table: string, cols: string, filter: (q: any) => any, orderCol = 'id') => {
  const out: any[] = []
  for (let off = 0; ; off += PAGE) {
    const { data, error } = await filter(supabase.from(table).select(cols)).order(orderCol, { ascending: true }).range(off, off + PAGE - 1)
    if (error) throw new Error(`${table}: ${error.message}`)
    out.push(...(data ?? []))
    if (!data || data.length < PAGE) break
  }
  return out
}
const pct = (k: number, n: number) => (n ? `${(100 * k / n).toFixed(1)}% (${k}/${n})` : '- (0/0)')

const main = async () => {
  const force = process.argv.includes('--force')
  const today = new Date().toISOString().slice(0, 10)
  const profiles = (await fetchAll('gex_profiles', 'id, applies_to, underlying, oi_date, daily_atr, king_strike, king_strike_alpaca, top_nodes', q => q.lte('applies_to', today)))
  const sessions = [...new Set(profiles.map(p => p.applies_to as string))].sort()
  const L: string[] = ['# Phase 5: estimated GEX / king nodes', '']
  L.push(`Generated ${new Date().toISOString()}. Sessions with a profile: **${sessions.length}** (${sessions[0] ?? '-'} to ${sessions[sessions.length - 1] ?? '-'}).`)
  L.push(`ESTIMATED: sign convention ${GEX.convention}; dealer positioning is assumed, not observed. Official record (SIP) only.`, '')
  if (sessions.length < GEX.minSessionsForReport) {
    L.push(`**Too early: ${sessions.length} of ${GEX.minSessionsForReport} sessions.** ${force ? 'Printed anyway (--force); do not draw conclusions.' : 'Run again later, or with --force.'}`, '')
    if (!force) { console.log(L.join('\n')); return }
  }

  // Data checks: OI lag and agreement with Alpaca's gamma.
  const agree = profiles.filter(p => p.king_strike != null && p.king_strike_alpaca != null)
  L.push('## Data checks', '')
  L.push(`- King node with our Black-Scholes gamma = king with Alpaca's gamma: ${pct(agree.filter(p => Number(p.king_strike) === Number(p.king_strike_alpaca)).length, agree.length)} of profiles.`)
  const lag: Record<string, number> = {}
  for (const p of profiles) { const k = p.oi_date ? `${Math.round((Date.parse(p.applies_to) - Date.parse(p.oi_date)) / 86_400_000)}d` : 'none'; lag[k] = (lag[k] ?? 0) + 1 }
  L.push(`- Calendar days from the OI date to the session it was used for: ${Object.entries(lag).sort().map(([k, v]) => `${k}: ${v}`).join(', ')} (n=${profiles.length}).`, '')

  // King node touches.
  const touches = await fetchAll('gex_king_touches', 'id, underlying, session_date, king_sign, approach, expected', q => q.eq('feed', 'sip'))
  const byId = new Map(touches.map(t => [t.id, t]))
  const outs = (await fetchAll('atr_outcomes', 'source, source_id, scoring_status, outcome, no_result_reason, max_tp_reached, r_multiple_flat, r_multiple_scaled, same_bar_tie',
    q => q.in('source', ['gex_king:sip:fade', 'gex_king:sip:break']), 'source_id')).filter(o => o.scoring_status === 'scored' && byId.has(o.source_id))
  const toRow = (o: any, group: string): ScoredRow => ({ group, outcome: o.outcome, noResultReason: o.no_result_reason, maxTp: o.max_tp_reached ?? 0, rFlat: Number(o.r_multiple_flat), rScaled: Number(o.r_multiple_scaled), tie: Boolean(o.same_bar_tie) })
  const play = (o: any) => (o.source.endsWith('fade') ? 'fade' : 'break')
  L.push('## King node touches', '', `Touches: n=${touches.length} over ${new Set(touches.map(t => t.session_date)).size} sessions. Each touch is scored as a fade and as a break.`, '')
  L.push('### The play the sign suggests (fade at +GEX, break at -GEX)', '')
  L.push(statsTable(groupStats(outs.filter(o => play(o) === byId.get(o.source_id)!.expected).map(o => toRow(o, byId.get(o.source_id)!.king_sign > 0 ? '+GEX, fade' : '-GEX, break'))), 'King touch'), '')
  L.push('### Both plays, by GEX sign', '')
  L.push(statsTable(groupStats(outs.map(o => toRow(o, `${byId.get(o.source_id)!.king_sign > 0 ? '+' : '-'}GEX, ${play(o)}`))), 'Sign, play'), '')
  L.push('### By symbol (suggested play)', '')
  L.push(statsTable(groupStats(outs.filter(o => play(o) === byId.get(o.source_id)!.expected).map(o => toRow(o, byId.get(o.source_id)!.underlying))), 'Symbol'), '')

  // S/R tests at levels that line up with a top-5 strike vs not.
  const prof = new Map(profiles.map(p => [`${p.underlying}|${p.applies_to}`, p]))
  const tests = !sessions.length ? [] : await fetchAll('sr_tests', 'id, symbol, session_date, outcome, level_price, target_kind, timeframe, role',
    q => q.eq('target_type', 'level').eq('target_kind', 'zone').eq('timeframe', '5m').in('session_date', sessions))
  const cell = new Map<string, { held: number; broke: number; fakeout: number; unresolved: number; n: number }>()
  for (const t of tests) {
    const p = prof.get(`${t.symbol}|${t.session_date}`)
    if (!p || p.daily_atr == null) continue
    const tol = GEX.levelOverlayDailyAtr * Number(p.daily_atr)
    const node = (p.top_nodes as any[]).filter(n => Math.abs(n.strike - Number(t.level_price)) <= tol).sort((a, b) => Math.abs(a.strike - t.level_price) - Math.abs(b.strike - t.level_price))[0]
    const key = node ? (node.sign > 0 ? 'at a +GEX strike' : 'at a -GEX strike') : 'no GEX strike nearby'
    const c = cell.get(key) ?? { held: 0, broke: 0, fakeout: 0, unresolved: 0, n: 0 }
    c[t.outcome as 'held' | 'broke' | 'fakeout' | 'unresolved']++; c.n++
    cell.set(key, c)
  }
  L.push('## Phase 3 S/R zone tests (5m) at GEX strikes vs not', '', `A level lines up with a strike when within ${GEX.levelOverlayDailyAtr} x daily ATR of one of that session's top-${GEX.topN} nodes.`, '')
  L.push('| Group | n | Held | Broke | Fakeout | Unresolved |', '|---|---|---|---|---|---|')
  for (const k of ['at a +GEX strike', 'at a -GEX strike', 'no GEX strike nearby']) {
    const c = cell.get(k) ?? { held: 0, broke: 0, fakeout: 0, unresolved: 0, n: 0 }
    L.push(`| ${k} | ${c.n} | ${pct(c.held, c.n)} | ${pct(c.broke, c.n)} | ${pct(c.fakeout, c.n)} | ${pct(c.unresolved, c.n)} |`)
  }
  L.push('')

  // HA-RSI GEX factor (official alert variant, sessions with a profile).
  const ha = await fetchAll('ha_rsi_alerts', 'id, symbol, alert_time, f_gex', q => q.eq('feed', 'sip').eq('mode', 'closed').eq('candles', 'ha').eq('kind', 'entry').eq('source', 'official').gte('alert_time', `${sessions[0] ?? today}T00:00:00Z`))
  const haIds = new Set(ha.map(a => a.id))
  const haGex = new Map(ha.map(a => [a.id, a.f_gex]))
  const haOut = (await fetchAll('atr_outcomes', 'source, source_id, scoring_status, outcome, no_result_reason, max_tp_reached, r_multiple_flat, r_multiple_scaled, same_bar_tie',
    q => q.eq('source', 'ha_rsi:sip:closed:ha').gte('alert_time', `${sessions[0] ?? today}T00:00:00Z`), 'source_id')).filter(o => o.scoring_status === 'scored' && haIds.has(o.source_id))
  L.push('## HA-RSI TTF GEX factor (official, alert variant)', '')
  L.push(statsTable(groupStats(haOut.map(o => toRow(o, haGex.get(o.source_id) ? 'GEX factor on' : 'GEX factor off'))), 'HA-RSI entries'), '')

  fs.mkdirSync('report_out', { recursive: true })
  fs.writeFileSync('report_out/gex_report.md', L.join('\n'))
  console.log(L.join('\n'))
}
main().catch(e => { console.error(e); process.exit(1) })
