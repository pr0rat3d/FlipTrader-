// HA-RSI TTF report (Phase 4). Reads ha_rsi_alerts + their Phase 1 ATR
// outcomes and writes report_out/ha_rsi_report.md. Every rate has its n.
//   npx tsx --env-file=.env.local scripts/haRsiReport.ts [--feed sip] [--from 2026-05-01]
// Unit: entries (one per newly-entered triple condition). Upgrades are listed
// separately. "flat" R: TP1 +0.5R / stop -1R; "scaled": thirds at TP1/2/3 with
// breakeven after TP1 (server/scoring/atrScorer.ts).
import fs from 'fs'
import { supabase } from '../server/supabaseAdmin.js'
import { HA_RSI, FLAT_BREAKEVEN_WIN_RATE } from '../server/config.js'

const arg = (n: string) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined }
const feed = arg('--feed') ?? 'sip'
const from = arg('--from') ?? '2026-01-01'
const PAGE = 1000

const fetchAll = async (table: string, cols: string, filter: (q: any) => any) => {
  const out: any[] = []
  for (let off = 0; ; off += PAGE) {
    const { data, error } = await filter(supabase.from(table).select(cols)).order('id', { ascending: true }).range(off, off + PAGE - 1)
    if (error) throw new Error(`${table}: ${error.message}`)
    out.push(...(data ?? []))
    if (!data || data.length < PAGE) break
  }
  return out
}

interface Row { a: any; o: any | null }

const stats = (rows: Row[]) => {
  const s = rows.filter(r => r.o && r.o.scoring_status === 'scored')
  const n = s.length
  const k = (f: (r: Row) => boolean) => s.filter(f).length
  const flat = s.map(r => Number(r.o.r_multiple_flat))
  const scaled = s.map(r => Number(r.o.r_multiple_scaled))
  const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN)
  const se = (v: number[]) => { if (v.length < 2) return NaN; const m = mean(v); return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1) / v.length) }
  // Option R (flat, simulated): win -> option R at TP1, loss -> -1, no result -> 0.
  const opt = s.filter(r => r.a.option_r_tp1 != null).map(r => (r.o.outcome === 'win' ? Number(r.a.option_r_tp1) : r.o.outcome === 'loss' ? -1 : 0))
  return {
    n, unscored: rows.length - n,
    win: k(r => r.o.outcome === 'win'), loss: k(r => r.o.outcome === 'loss'), nr: k(r => r.o.outcome === 'no_result'),
    tp1: k(r => r.o.max_tp_reached >= 1), tp2: k(r => r.o.max_tp_reached >= 2), tp3: k(r => r.o.max_tp_reached >= 3),
    tie: k(r => r.o.same_bar_tie),
    flat: mean(flat), flatSe: se(flat), sumFlat: flat.reduce((a, b) => a + b, 0), scaled: mean(scaled), sumScaled: scaled.reduce((a, b) => a + b, 0),
    optN: opt.length, opt: mean(opt)
  }
}

const pct = (k: number, n: number) => (n ? `${((100 * k) / n).toFixed(1)}% (${k}/${n})` : '-')
const r = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(3)}` : '-')
const HEAD = '| Group | n | Win % | Loss % | No result % | TP1 / TP2 / TP3 hit % | Avg R flat (±SE) | Avg R scaled | Total R flat | Option R flat (n) |\n|---|---|---|---|---|---|---|---|---|---|'
const line = (label: string, rows: Row[]) => {
  const s = stats(rows)
  if (!s.n) return `| ${label} | 0 | - | - | - | - | - | - | - | - |`
  return `| ${label} | ${s.n} | ${pct(s.win, s.n)} | ${pct(s.loss, s.n)} | ${pct(s.nr, s.n)} | ${((100 * s.tp1) / s.n).toFixed(0)} / ${((100 * s.tp2) / s.n).toFixed(0)} / ${((100 * s.tp3) / s.n).toFixed(0)}% | ${r(s.flat)} (±${s.flatSe.toFixed(3)}) | ${r(s.scaled)} | ${r(s.sumFlat)} | ${s.optN ? `${r(s.opt)} (${s.optN})` : '-'} |`
}

const main = async () => {
  const alerts = await fetchAll('ha_rsi_alerts', 'id, kind, symbol, feed, mode, candles, direction, alert_time, setup_key, f_divergence, f_horizontal, f_diagonal, f_diagonal_touch3, f_diagonal_two_point, f_whole_dollar, f_gex, f_ha_flip, f_ha_flip_1m, koala_score, factor_count, high_confluence, grok_high, option_r_tp1, sr_stale, source',
    q => q.eq('feed', feed).gte('alert_time', `${from}T00:00:00Z`))
  const outcomes = await fetchAll('atr_outcomes', 'id, source, source_id, scoring_status, outcome, max_tp_reached, r_multiple_flat, r_multiple_scaled, same_bar_tie, is_setup_start',
    q => q.like('source', `ha_rsi:${feed}:%`))
  const oById = new Map(outcomes.map(o => [o.source_id, o]))
  const rows: Row[] = alerts.map(a => ({ a, o: oById.get(a.id) ?? null }))
  const states = await fetchAll('ha_rsi_state_log', 'id, symbol, mode, candles, t, from_dir, to_dir', q => q.eq('feed', feed).gte('t', `${from}T00:00:00Z`))

  const variant = (mode: string, candles: string) => rows.filter(x => x.a.mode === mode && x.a.candles === candles)
  const av = HA_RSI.alertVariant
  const main = variant(av.mode, av.candles).filter(x => x.a.kind === 'entry')
  const days = new Set(main.map(x => x.a.alert_time.slice(0, 10))).size
  const out: string[] = []
  out.push(`# HA-RSI TTF report (Phase 4)\n\nGenerated ${new Date().toISOString().slice(0, 16)}Z · feed **${feed}** · alerts since ${from} · scorer: Phase 1 ATR (TP 0.5/1/1.5 × 5m ATR, stop 1 × ATR, 30 min).`)
  out.push(`Alert variant: **${av.mode} bars, ${av.candles === 'ha' ? 'Heikin Ashi' : 'regular'} candles** - ${main.length} entries over ${days} sessions (${(main.length / Math.max(1, days)).toFixed(1)}/session across ${HA_RSI.symbols.join('/')}). Flat breakeven win rate ${(FLAT_BREAKEVEN_WIN_RATE * 100).toFixed(1)}%. Option R is simulated (Black-Scholes from the 1m trade price at the alert; win = option R at TP1, loss = -1, no result = 0) and only covers the alert variant.`)

  out.push(`\n## 1. Alert variant by confluence score (Koala 5-point)\n\n${HEAD}`)
  out.push(line('All entries', main))
  for (let k = 0; k <= 5; k++) out.push(line(`Score ${k}`, main.filter(x => x.a.koala_score === k)))
  out.push(line('High (score ≥ 3)', main.filter(x => x.a.high_confluence)))
  out.push(line('Not high', main.filter(x => !x.a.high_confluence)))

  out.push(`\n## 2. By factor (present vs absent)\n\n${HEAD}`)
  const F: Array<[string, string]> = [['f_divergence', 'Divergence'], ['f_horizontal', 'Horizontal S/R level'], ['f_diagonal', 'Diagonal (any)'], ['f_diagonal_touch3', 'Diagonal 3-touch'], ['f_diagonal_two_point', 'Diagonal 2-point'], ['f_whole_dollar', 'Whole dollar'], ['f_gex', 'GEX (Phase 5; always off)'], ['f_ha_flip', 'HA flip (5m/3m)'], ['f_ha_flip_1m', 'HA flip 1m (not scored)'], ['grok_high', 'Grok high (divergence + trendline)']]
  for (const [f, label] of F) { out.push(line(`${label}: yes`, main.filter(x => x.a[f]))); out.push(line(`${label}: no`, main.filter(x => !x.a[f]))) }

  out.push(`\n## 3. Direction and symbol (alert variant)\n\n${HEAD}`)
  for (const d of ['bullish', 'bearish']) out.push(line(d === 'bullish' ? 'Long (oversold)' : 'Short (overbought)', main.filter(x => x.a.direction === d)))
  for (const s of HA_RSI.symbols) out.push(line(s, main.filter(x => x.a.symbol === s)))

  out.push(`\n## 4. Heikin Ashi vs regular candles, closed vs repainting\n\nEach variant runs its own debounce, so n differs. Repaint = the still-forming 3m/5m bar (shadow only, never alerted).\n\n${HEAD}`)
  for (const m of ['closed', 'closed5', 'repaint']) for (const c of ['ha', 'regular']) out.push(line(`${m} · ${c === 'ha' ? 'Heikin Ashi' : 'regular'}`, variant(m, c).filter(x => x.a.kind === 'entry')))
  out.push(`\nUpgrade alerts (setup reached high confluence after entry):\n\n${HEAD}`)
  for (const m of ['closed', 'closed5', 'repaint']) for (const c of ['ha', 'regular']) out.push(line(`upgrade · ${m} · ${c}`, variant(m, c).filter(x => x.a.kind === 'upgrade')))

  // Repaint setups that never qualified on closed bars: no closed-mode entry
  // (same symbol, candles, direction) from the repaint entry until 5 minutes
  // after the repaint setup cleared (time for the forming bar to close).
  out.push(`\n## 5. Repainting alerts that never qualified on a closed bar\n`)
  out.push(`| Candles | Repaint entries | Never confirmed on closed bars | Confirmed | Avg R flat, never-confirmed | Avg R flat, confirmed |\n|---|---|---|---|---|---|`)
  for (const c of ['ha', 'regular']) {
    const rep = variant('repaint', c).filter(x => x.a.kind === 'entry')
    const closedEntries = variant('closed', c).filter(x => x.a.kind === 'entry')
    const repStates = states.filter(s => s.mode === 'repaint' && s.candles === c).sort((a, b) => a.t.localeCompare(b.t))
    const never: Row[] = [], conf: Row[] = []
    for (const x of rep) {
      const t0 = Date.parse(x.a.alert_time)
      const exit = repStates.find(s => s.symbol === x.a.symbol && s.from_dir === x.a.direction && Date.parse(s.t) > t0)
      const t1 = (exit ? Date.parse(exit.t) : t0 + 6.5 * 3600_000) + 5 * 60_000
      const ok = closedEntries.some(y => y.a.symbol === x.a.symbol && y.a.direction === x.a.direction && Date.parse(y.a.alert_time) >= t0 && Date.parse(y.a.alert_time) <= t1)
      ;(ok ? conf : never).push(x)
    }
    const sn = stats(never), sc = stats(conf)
    out.push(`| ${c === 'ha' ? 'Heikin Ashi' : 'regular'} | ${rep.length} | ${pct(never.length, rep.length)} | ${conf.length} | ${r(sn.flat)} (n=${sn.n}) | ${r(sc.flat)} (n=${sc.n}) |`)
  }

  out.push(`\n## 6. Setup counting\n\nEntries are already one per newly-entered condition. The Phase 1 15-minute setup chain (is_setup_start) collapses entries that re-fire within 15 minutes of each other:\n\n${HEAD}`)
  out.push(line('Alert variant, setup starts only', main.filter(x => x.o?.is_setup_start)))
  out.push(line('Alert variant, re-entries within 15 min', main.filter(x => x.o && !x.o.is_setup_start)))

  // Grok comparison (scripts/importExternalAlerts.ts scores into atr_outcomes source 'grok').
  out.push(`
## 7. Grok scan comparison
`)
  const gRows = await fetchAll('atr_outcomes', 'id, source, source_id, scoring_status, outcome, max_tp_reached, r_multiple_flat, r_multiple_scaled, same_bar_tie, is_setup_start', q => q.eq('source', 'grok'))
  if (gRows.length) { out.push(HEAD); out.push(line('Grok alerts', gRows.map(o => ({ a: {}, o })))); out.push(line('HA-RSI alert variant', main)); out.push(line('HA-RSI Grok-high (divergence + trendline)', main.filter(x => x.a.grok_high))) }
  else out.push('No imported Grok alerts yet. Import with scripts/importExternalAlerts.ts, then rerun this report.')

  const unscored = rows.filter(x => !x.o || x.o.scoring_status !== 'scored')
  out.push(`\n## Data notes\n\n- Rows read: ${rows.length} alerts, ${outcomes.length} outcomes, ${states.length} state changes. Not scored: ${unscored.length} (${[...new Set(unscored.map(x => x.o?.scoring_status ?? 'no outcome row'))].join(', ') || '-'}).`)
  out.push(`- Same-bar ties (TP1 and stop in one 1m candle, counted as loss): ${stats(main).tie} of ${stats(main).n} alert-variant entries.`)
  out.push(`- S/R state missing (level factors forced off): ${main.filter(x => x.a.sr_stale).length} entries.`)
  fs.mkdirSync('report_out', { recursive: true })
  fs.writeFileSync('report_out/ha_rsi_report.md', out.join('\n') + '\n')
  console.log(out.join('\n'))
}
main().catch(e => { console.error(e instanceof Error ? e.stack : e); process.exit(1) })
