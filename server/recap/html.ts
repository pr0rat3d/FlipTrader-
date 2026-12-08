// Recap HTML (email-safe: tables + inline styles, light background, PNG
// images) and the alerts CSV. One renderer for both outputs: the email
// references images by cid:, the app page embeds them as data URIs.
import { RECAP, SCORING } from '../config.js'
import type { RecapData, AlertLine, StatRow } from './model.js'
import { sparklinePng, ringsPng, SPARK, RING, C } from './charts.js'

export interface InlineImage { cid: string; filename: string; png: Buffer }

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const f2 = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '-' : v.toFixed(2))
const fR = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '-' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}R`)
const pct = (k: number, n: number) => (n ? `${Math.round((100 * k) / n)}%` : '-')
export const ctTime = (ms: number) => new Date(ms).toLocaleTimeString('en-US', { timeZone: RECAP.timeZone, hour: 'numeric', minute: '2-digit' })
const ctDay = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-US', { timeZone: RECAP.timeZone, month: 'numeric', day: 'numeric' }) : null)
const longDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
const gexAmt = (v: number) => { const a = Math.abs(v); return `${v < 0 ? '−' : '+'}$${a >= 1e9 ? `${(a / 1e9).toFixed(2)}B` : `${(a / 1e6).toFixed(0)}M`}` }

const FONT = "font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif"
const TH = `style="text-align:left;padding:4px 6px;border-bottom:1px solid #d1d5db;font-size:12px;color:#374151;white-space:nowrap"`
const TD = `style="padding:4px 6px;border-bottom:1px solid #f3f4f6;font-size:12px;color:#111827;white-space:nowrap"`
const TDR = `style="padding:4px 6px;border-bottom:1px solid #f3f4f6;font-size:12px;color:#111827;text-align:right;white-space:nowrap"`
const H2 = `style="${FONT};font-size:16px;color:#111827;margin:22px 0 6px"`
const NOTE = `style="${FONT};font-size:11px;color:#6b7280;margin:4px 0"`

const outcomeText = (a: AlertLine) => {
  if (a.outcome === 'win') return `<b style="color:#15803d">WIN</b> · TP${a.maxTp ?? 1}`
  if (a.outcome === 'loss') return `<b style="color:#b91c1c">LOSS</b>`
  if (a.outcome === 'no_result') return `<b style="color:#4b5563">NO RESULT</b>`
  return `<span style="color:#6b7280">not scored${a.scoringStatus ? ` (${esc(a.scoringStatus)})` : ''}</span>`
}

const statTable = (rows: StatRow[]) => {
  if (!rows.length) return `<p ${NOTE}>No scored alerts.</p>`
  const head = ['Signal', 'n', 'Wins', 'Losses', 'No result', 'Win % (W/(W+L))', 'Avg R flat', 'Avg R scaled', 'Total R flat', 'Total R scaled'].map((h, i) => `<th ${i ? TH.replace('text-align:left', 'text-align:right') : TH}>${h}</th>`).join('')
  const body = rows.map(r => `<tr><td ${TD}>${esc(r.label)}</td><td ${TDR}>${r.n}</td><td ${TDR}>${r.wins}</td><td ${TDR}>${r.losses}</td><td ${TDR}>${r.noResult}</td>` +
    `<td ${TDR}>${pct(r.wins, r.wins + r.losses)} (${r.wins}/${r.wins + r.losses})</td><td ${TDR}>${fR(r.n ? r.sumFlat / r.n : null)}</td><td ${TDR}>${fR(r.n ? r.sumScaled / r.n : null)}</td>` +
    `<td ${TDR}>${fR(r.sumFlat)}</td><td ${TDR}>${fR(r.sumScaled)}</td></tr>`).join('')
  return `<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;${FONT}"><tr>${head}</tr>${body}</table>`
}

export const renderRecap = (d: RecapData, mode: 'email' | 'app'): { html: string; images: InlineImage[]; alertRows: number } => {
  const images: InlineImage[] = []
  const img = (cid: string, png: Buffer, w: number, h: number, alt: string) => {
    images.push({ cid, filename: `${cid}.png`, png })
    const src = mode === 'email' ? `cid:${cid}` : `data:image/png;base64,${png.toString('base64')}`
    return `<img src="${src}" width="${w}" height="${h}" alt="${esc(alt)}" style="display:block;border:0">`
  }
  const P: string[] = []
  P.push(`<div style="${FONT};max-width:760px;margin:0 auto;padding:12px;background:#ffffff;color:#111827">`)
  P.push(`<h1 style="${FONT};font-size:20px;margin:0 0 2px">FlipTrader recap · ${esc(longDate(d.date))}</h1>`)
  P.push(`<p ${NOTE}>Times in Central. Every alert scored the same way: ATR(14) on 5m regular candles at the alert, TP1/2/3 = ${SCORING.tpAtr.join('/')} ATR, stop ${SCORING.stopAtr} ATR, ${SCORING.windowMin}-minute window. Flat R closes all at TP1 (+0.5R) or the stop (−1R); breakeven win rate 66.7%.</p>`)

  // Index cards
  P.push(`<h2 ${H2}>Indexes</h2><table cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>`)
  for (const x of d.indices) {
    const up = x.changePct !== null && x.changePct >= 0
    const ch = x.changePct === null ? '-' : `<span style="color:${up ? C.up : C.down};font-weight:bold">${up ? '▲' : '▼'} ${x.changePct >= 0 ? '+' : ''}${x.changePct.toFixed(2)}%</span>`
    const king = x.king ? `King ${x.king.strike} (est. ${x.king.sign > 0 ? '+' : '−'}GEX) · touched: <b>${x.kingTouched ? 'yes' : 'no'}</b>${x.kingTouches ? ` · ${x.kingTouches} live touch${x.kingTouches > 1 ? 'es' : ''}` : ''}` : 'King node: no GEX profile'
    P.push(`<td style="vertical-align:top;padding:8px;border:1px solid #e5e7eb;${FONT}">` +
      `<div style="font-size:15px;font-weight:bold">${x.symbol} <span style="font-weight:normal">${f2(x.c)}</span> ${ch}</div>` +
      `<div style="font-size:11px;color:#4b5563">O ${f2(x.o)} · H ${f2(x.h)} · L ${f2(x.l)} · C ${f2(x.c)}</div>` +
      img(`spark-${x.symbol.toLowerCase()}`, sparklinePng(x.closes, x.prevClose, x.king?.strike ?? null), SPARK.w, SPARK.h, `${x.symbol} intraday 5-minute closes`) +
      `<div style="font-size:11px;color:#374151">${king}</div></td>`)
  }
  P.push(`</tr></table><p ${NOTE}>Line: 5m closes (green = closed above the prior close). Dashed gray: prior close. Orange: king node, if inside the day's range. GEX is estimated from open interest.</p>`)

  // Scoreboard
  P.push(`<h2 ${H2}>Scoreboard · today</h2>${statTable(d.today)}`)
  const allLabels = new Set([...d.today.map(r => r.label), ...d.rings.map(r => r.label)])
  P.push(`<h2 ${H2}>Scoreboard · all time</h2>${statTable(d.allTime.filter(r => allLabels.has(r.label)))}`)
  P.push(`<p ${NOTE}>Every alert counted (repeats of a setup included). Win % excludes no-results. Signals marked shadow or official are recorded and scored but never sent.</p>`)

  // Rings
  P.push(`<h2 ${H2}>TP hit rates</h2><table cellpadding="0" cellspacing="0" style="border-collapse:collapse">`)
  const ringW = 3 * RING.size + 2 * RING.gap
  const ringCell = (r: StatRow | null, cid: string, alt: string) => {
    const fr = r && r.n ? [r.tp1 / r.n, r.tp2 / r.n, r.tp3 / r.n] : [null, null, null]
    const cap = r && r.n ? `TP1 ${pct(r.tp1, r.n)} (${r.tp1}/${r.n}) · TP2 ${pct(r.tp2, r.n)} (${r.tp2}/${r.n}) · TP3 ${pct(r.tp3, r.n)} (${r.tp3}/${r.n})` : 'n=0'
    return `<td style="padding:6px 12px 6px 0;vertical-align:top;${FONT}">${img(cid, ringsPng(fr), ringW, RING.size, alt)}<div style="font-size:11px;color:#374151;margin-top:3px">${cap}</div></td>`
  }
  d.rings.forEach((r, i) => {
    P.push(`<tr><td colspan="2" style="${FONT};font-size:13px;font-weight:bold;padding-top:8px">${esc(r.label)}</td></tr>`)
    P.push(`<tr><td style="${FONT};font-size:11px;color:#6b7280">Today</td><td style="${FONT};font-size:11px;color:#6b7280">All time</td></tr><tr>` +
      ringCell(r.today, `rings-${i}-today`, `${r.label} TP1, TP2, TP3 hit rates today`) + ringCell(r.allTime, `rings-${i}-all`, `${r.label} TP1, TP2, TP3 hit rates all time`) + `</tr>`)
  })
  P.push(`</table><p ${NOTE}>Rings left to right: TP1, TP2, TP3, each the share of all alerts (n) that reached it.</p>`)

  // Every alert
  P.push(`<h2 ${H2}>Every alert today (${d.alerts.length})</h2>`)
  if (!d.alerts.length) P.push(`<p ${NOTE}>No alerts fired today.</p>`)
  else {
    const head = ['Time', 'Signal', 'Symbol', 'Side', 'Entry', 'TP1', 'Stop', 'Outcome', 'R flat', 'R scaled', 'Detail'].map(h => `<th ${TH}>${h}</th>`).join('')
    const body = d.alerts.map(a => `<tr data-alert-row="1"><td ${TD}>${ctTime(a.timeMs)}</td><td ${TD}>${esc(a.signal)}</td><td ${TD}>${esc(a.symbol)}</td>` +
      `<td ${TD}>${a.direction === 'bullish' ? 'LONG' : a.direction === 'bearish' ? 'SHORT' : '-'}</td><td ${TDR}>${f2(a.entry)}</td><td ${TDR}>${f2(a.tp1)}</td><td ${TDR}>${f2(a.stop)}</td>` +
      `<td ${TD}>${outcomeText(a)}</td><td ${TDR}>${fR(a.rFlat)}</td><td ${TDR}>${fR(a.rScaled)}</td><td ${TD}>${esc(a.detail)}</td></tr>`).join('')
    P.push(`<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;${FONT}"><tr>${head}</tr>${body}</table>`)
  }

  // Key levels for tomorrow
  P.push(`<h2 ${H2}>Key levels for ${d.nextSession ? esc(longDate(d.nextSession)) : 'the next session'}</h2>`)
  if (d.part === 'day') P.push(`<p ${NOTE}>Tomorrow's levels and estimated GEX come in the evening email (about 9:00 PM ET), after the nightly S/R update and open-interest snapshot.</p>`)
  else P.push(levelsHtml(d))
  P.push(`<p ${NOTE}>High-strength = recency-weighted (holds+1)/(tests+2) on 5m tests. Phase 3 found these levels give no measurable edge to alerts; they are context.</p>`)

  // Count check
  const c = d.counts
  P.push(`<p ${NOTE}>Alert count check (table / database): day-trade alerts ${c.divAlerts.table}/${c.divAlerts.db} · day-trade legs ${c.divLegs.table}/${c.divLegs.db} · HA-RSI ${c.haRsi.table}/${c.haRsi.db} · king touches ${c.kingTouches.table}/${c.kingTouches.db}. Generated ${esc(new Date(d.generatedAt).toLocaleString('en-US', { timeZone: RECAP.timeZone }))} CT.</p>`)
  P.push(`</div>`)
  const html = P.join('\n')
  return { html: `<!DOCTYPE html><html><head><meta charset="utf-8"><title>FlipTrader recap ${esc(d.date)}</title></head><body style="margin:0;background:#ffffff">${html}</body></html>`, images, alertRows: (html.match(/data-alert-row="1"/g) ?? []).length }
}

const levelsHtml = (d: RecapData): string => d.tomorrow.map(t => {
  const lvl = (l: RecapData['tomorrow'][number]['above'][number]) => `<li>${f2(l.price)} · held ${l.holds} of ${l.tests} · broke ${l.breaks} · fakeout ${l.fakeouts}${l.lastTest ? ` · last test ${ctDay(l.lastTest)}` : ''}${l.flipped ? ` · flipped ${ctDay(l.flipped)}` : ''}</li>`
  return `<div style="${FONT};font-size:12px;margin:8px 0"><b>${t.symbol}</b> (close ${f2(t.close)})` +
    `<div style="color:#374151">Above: ${t.above.length ? `<ul style="margin:2px 0 2px 18px;padding:0">${t.above.map(lvl).join('')}</ul>` : 'no high-strength level'}</div>` +
    `<div style="color:#374151">Below: ${t.below.length ? `<ul style="margin:2px 0 2px 18px;padding:0">${t.below.map(lvl).join('')}</ul>` : 'no high-strength level'}</div>` +
    `<div style="color:#374151">Estimated GEX: ${t.gex ? `${t.gex.top.map(n => `${n.strike} (${gexAmt(n.netGex)}, ${n.sign > 0 ? 'pin' : 'accel'})`).join(' · ')} <span style="color:#6b7280">· OI as of ${esc(t.gex.oiDate ?? '-')}</span>` : 'not built yet'}</div></div>`
}).join('\n')

// The evening email after the early recap: tomorrow's key levels only. The
// full recap (with tonight's official HA-RSI replay) is on the Recap page.
export const renderLevelsEmail = (d: RecapData): string =>
  `<!DOCTYPE html><html><head><meta charset="utf-8"><title>FlipTrader key levels</title></head><body style="margin:0;background:#ffffff">` +
  `<div style="${FONT};max-width:760px;margin:0 auto;padding:12px;background:#ffffff;color:#111827">` +
  `<h1 style="${FONT};font-size:20px;margin:0 0 2px">FlipTrader key levels · ${d.nextSession ? esc(longDate(d.nextSession)) : 'next session'}</h1>` +
  `<p ${NOTE}>From the nightly S/R update and open-interest snapshot after ${esc(longDate(d.date))}. The day's full recap, now including tonight's official HA-RSI replay, is on the app's Recap page.</p>` +
  levelsHtml(d) +
  `<p ${NOTE}>High-strength = recency-weighted (holds+1)/(tests+2) on 5m tests. Phase 3 found these levels give no measurable edge to alerts; they are context. GEX is estimated.</p></div></body></html>`

export const alertsCsv = (d: RecapData): string => {
  const cols = ['time_ct', 'signal', 'symbol', 'side', 'entry', 'tp1', 'stop', 'outcome', 'max_tp', 'r_flat', 'r_scaled', 'detail', 'id']
  const q = (v: unknown) => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s }
  const rows = d.alerts.map(a => [ctTime(a.timeMs), a.signal, a.symbol, a.direction === 'bullish' ? 'long' : a.direction === 'bearish' ? 'short' : '', a.entry, a.tp1 === null ? null : a.tp1.toFixed(2), a.stop === null ? null : a.stop.toFixed(2), a.outcome ?? 'not_scored', a.maxTp, a.rFlat, a.rScaled, a.detail, a.id].map(q).join(','))
  return [cols.join(','), ...rows].join('\n') + '\n'
}
