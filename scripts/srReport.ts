// Phase 3 report: do graded S/R levels say anything about alert outcomes?
//   npx tsx --env-file=.env.local scripts/srReport.ts [--grade-start 2026-04-01] [--no-sensitivity]
// Writes report_out/sr_report.md.
//
// Runs the S/R engine in memory (same code as the DB backfill/nightly) from
// --grade-start, so every scored alert since July has level history. Each
// alert is judged ONLY on what was known when it fired: levels created before
// the alert, and tests resolved before it. Alerts = Phase 1 ATR outcomes
// (source day_trade_leg, setups only, all signal types, SPY/QQQ/IWM).
// "At a level" = entry within the test band (0.1 x dATR) of the level price;
// if several, the nearest. Every rate shows its n.
import fs from 'fs'
import { SR } from '../server/config.js'
import { supabase } from '../server/supabaseAdmin.js'
import { nyDate } from '../server/scoring/marketData.js'
import { wilderAtr } from '../shared/indicators/atrTradingView.js'
import { loadSymbolData, runEngine, SymbolData } from '../server/srEngine/run.js'
import { SrEngine, TestRecord, strengthOf, lineValue, OutcomeCode, SrConfig } from '../server/srEngine/engine.js'

const arg = (n: string) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined }
const gradeStart = arg('--grade-start') ?? '2026-04-01'
const doSensitivity = !process.argv.includes('--no-sensitivity')
const CODE: Record<string, OutcomeCode | undefined> = { held: 'H', broke: 'B', fakeout: 'F' }

interface Alert { type: string; symbol: string; dir: 'bullish' | 'bearish'; t: number; entry: number; outcome: 'win' | 'loss' | 'no_result'; rFlat: number; rScaled: number }

const loadAlerts = async (): Promise<Alert[]> => {
  const out: Alert[] = []
  for (let off = 0; ; off += 1000) {
    const { data, error } = await supabase.from('atr_outcomes')
      .select('alert_type, symbol, direction, alert_time, entry_price, outcome, r_multiple_flat, r_multiple_scaled')
      .eq('source', 'day_trade_leg').eq('scoring_status', 'scored').eq('is_setup_start', true).in('symbol', [...SR.symbols])
      .order('id').range(off, off + 999)
    if (error) throw error
    for (const r of data ?? []) out.push({ type: r.alert_type, symbol: r.symbol, dir: r.direction, t: Date.parse(r.alert_time), entry: Number(r.entry_price), outcome: r.outcome, rFlat: Number(r.r_multiple_flat), rScaled: Number(r.r_multiple_scaled) })
    if (!data || data.length < 1000) break
  }
  return out
}

// ---- table helpers ----------------------------------------------------------
type Row = { bucket: string; xs: Alert[] }
const pct = (k: number, n: number) => (n ? `${(100 * k / n).toFixed(1)}% (${k}/${n})` : '- (0/0)')
const sgn = (v: number, d = 3) => (Number.isFinite(v) ? (v >= 0 ? '+' : '') + v.toFixed(d) : '-')
const alertTable = (rows: Row[]) => {
  const head = '| Bucket | n | Win % (W/(W+L)) | Avg R flat ± SE | Avg R scaled | Total R flat |\n|---|---|---|---|---|---|'
  return head + '\n' + rows.map(({ bucket, xs }) => {
    const n = xs.length
    const w = xs.filter(a => a.outcome === 'win').length, l = xs.filter(a => a.outcome === 'loss').length
    const m = n ? xs.reduce((s, a) => s + a.rFlat, 0) / n : NaN
    const sd = n > 1 ? Math.sqrt(xs.reduce((s, a) => s + (a.rFlat - m) ** 2, 0) / (n - 1)) : NaN
    const ms = n ? xs.reduce((s, a) => s + a.rScaled, 0) / n : NaN
    return `| ${bucket} | ${n} | ${pct(w, w + l)} | ${sgn(m)} ± ${Number.isFinite(sd) ? (sd / Math.sqrt(n)).toFixed(3) : '-'} | ${sgn(ms)} | ${sgn(n ? m * n : NaN, 1)} |`
  }).join('\n')
}

// ---- per-symbol context -----------------------------------------------------
interface Ctx {
  data: SymbolData
  engine: SrEngine
  testsByTarget: Map<string, TestRecord[]>
  sessionIdx: Map<string, number>
  datr: Map<string, number>
  barG: Array<{ t: number; g: number }>
}

const buildCtx = (data: SymbolData, cfg: SrConfig = SR): Ctx => {
  const engine = runEngine(data, gradeStart, cfg)
  const testsByTarget = new Map<string, TestRecord[]>()
  for (const t of engine.drainTests()) {
    const k = `${t.targetKey}|${t.timeframe}`
    if (!testsByTarget.has(k)) testsByTarget.set(k, [])
    testsByTarget.get(k)!.push(t)
  }
  const sessionIdx = new Map<string, number>()
  const datr = new Map<string, number>()
  const barG: Array<{ t: number; g: number }> = []
  const daily = data.dailyBefore.slice()
  let g = 0
  data.sessions.forEach((s, i) => {
    sessionIdx.set(s.date, i)
    datr.set(s.date, wilderAtr(daily.slice(-(SR.dailyAtrPeriod * 10)), SR.dailyAtrPeriod) ?? NaN)
    for (const b of s.bars5m) barG.push({ t: b.t, g: g++ })
    daily.push(s.daily)
  })
  return { data, engine, testsByTarget, sessionIdx, datr, barG }
}

const histBefore = (tests: TestRecord[] | undefined, T: number) => (tests ?? []).filter(t => t.resolvedT < T)

interface AlertFeatures {
  zone: null | { dist: number; strength: number; counted: number; holds: number; flipped: boolean; flippedRecent: boolean; recentFakeout: boolean; aligned: boolean }
  wholeDollar: boolean
  touch3: boolean
  twoPoint: boolean
}

const features = (c: Ctx, a: Alert): AlertFeatures | null => {
  const date = nyDate(a.t)
  const k = c.sessionIdx.get(date)
  const datr = c.datr.get(date)
  if (k === undefined || !datr || !Number.isFinite(datr)) return null
  if (date < gradeStart) return null
  const band = SR.testBandAtr * datr
  let best: AlertFeatures['zone'] = null
  let wholeDollar = false
  for (const l of c.engine.state.levels) {
    if (l.createdAt > a.t) continue
    const dist = Math.abs(a.entry - l.price)
    if (dist > band) continue
    if (l.kind === 'whole_dollar') { wholeDollar = true; continue }
    if (best && dist >= best.dist) continue
    const h = histBefore(c.testsByTarget.get(`${l.key}|5m`), a.t)
    const counted = h.filter(t => CODE[t.outcome]).map(t => [t.startSession, CODE[t.outcome]!] as [number, OutcomeCode])
    const s = strengthOf(counted, k)
    const lastCounted = [...h].reverse().find(t => CODE[t.outcome])
    best = {
      dist, strength: s.strength, counted: s.tests, holds: s.holds,
      flipped: h.some(t => t.isFlipTest && t.startT < a.t),
      flippedRecent: h.some(t => t.isFlipTest && k - t.startSession <= SR.recentFakeoutSessions),
      recentFakeout: !!lastCounted && lastCounted.outcome === 'fakeout' && k - lastCounted.startSession <= SR.recentFakeoutSessions,
      aligned: a.dir === 'bullish' ? a.entry >= l.price : a.entry <= l.price
    }
  }
  // Diagonal lines live at the alert's 5m bar.
  const bar = c.barG.filter(b => b.t <= a.t).pop()
  let touch3 = false, twoPoint = false
  if (bar && a.t < bar.t + 5 * 60_000) {
    for (const ln of c.engine.state.lines) {
      if (ln.confirmedAt > a.t || (ln.retiredAt !== null && ln.retiredAt <= a.t)) continue
      const v = lineValue(ln, bar.g)
      const tol = ln.kind === 'two_point' ? SR.twoPoint.touchPct * v : SR.touch3.touchTolDailyAtr * datr
      if (Math.abs(a.entry - v) <= tol) { if (ln.kind === 'touch3') touch3 = true; else twoPoint = true }
    }
  }
  return { zone: best, wholeDollar, touch3, twoPoint }
}

// ---- repeated tests ---------------------------------------------------------
const repeatedTestsTable = (ctxs: Ctx[], kind: string, tf: '5m' | '1d') => {
  const byN = new Map<string, { h: number; b: number; f: number; u: number }>()
  const byPrev = new Map<string, { h: number; b: number; f: number; u: number }>()
  const bump = (m: Map<string, any>, k: string, o: string) => {
    if (!m.has(k)) m.set(k, { h: 0, b: 0, f: 0, u: 0 })
    m.get(k)[o === 'held' ? 'h' : o === 'broke' ? 'b' : o === 'fakeout' ? 'f' : 'u']++
  }
  for (const c of ctxs) for (const [key, tests] of c.testsByTarget) {
    if (!key.endsWith(`|${tf}`)) continue
    if (tests[0]?.targetKind !== kind) continue
    let counted = 0, holds = 0, prev: string | null = null
    for (const t of tests) {
      const nth = counted + 1
      bump(byN, nth >= 6 ? '6+' : String(nth), t.outcome)
      bump(byPrev, `prior holds ${holds >= 4 ? '4+' : holds} / prev ${prev ?? 'none'}`, t.outcome)
      if (CODE[t.outcome]) { counted++; if (t.outcome === 'held') holds++; prev = t.outcome }
    }
  }
  const fmt = (label: string, m: Map<string, any>, order: string[]) => `| ${label} | n (counted) | Held | Broke | Fakeout | Unresolved (of all) |\n|---|---|---|---|---|---|\n` + order.filter(k => m.has(k)).map(k => {
    const v = m.get(k); const n = v.h + v.b + v.f
    return `| ${k} | ${n} | ${pct(v.h, n)} | ${pct(v.b, n)} | ${pct(v.f, n)} | ${pct(v.u, n + v.u)} |`
  }).join('\n')
  const prevOrder = [...byPrev.keys()].sort()
  return `**${kind} levels, ${tf} tests - by which counted test it is (1st, 2nd, ...)**\n\n` + fmt('Test #', byN, ['1', '2', '3', '4', '5', '6+']) +
    `\n\n**${kind}, ${tf} - by prior holds and the previous counted outcome**\n\n` + fmt('History before this test', byPrev, prevOrder)
}

// ---- sensitivity ------------------------------------------------------------
const spearman = (x: number[], y: number[]) => {
  const rank = (v: number[]) => { const idx = v.map((val, i) => [val, i] as const).sort((a, b) => a[0] - b[0]); const r = new Array(v.length); let i = 0
    while (i < idx.length) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; for (let q = i; q <= j; q++) r[idx[q][1]] = (i + j) / 2; i = j + 1 } return r }
  const rx = rank(x), ry = rank(y), n = x.length
  const mx = rx.reduce((a, b) => a + b, 0) / n, my = ry.reduce((a, b) => a + b, 0) / n
  let num = 0, dx = 0, dy = 0
  for (let i = 0; i < n; i++) { num += (rx[i] - mx) * (ry[i] - my); dx += (rx[i] - mx) ** 2; dy += (ry[i] - my) ** 2 }
  return num / Math.sqrt(dx * dy)
}

const main = async () => {
  const t0 = Date.now()
  const datas: SymbolData[] = []
  const end = nyDate(Date.now())
  for (const s of SR.symbols) datas.push(await loadSymbolData(s, gradeStart, end))
  const ctxs = datas.map(d => buildCtx(d))
  const bySym = new Map(ctxs.map(c => [c.data.symbol, c]))
  const alerts = await loadAlerts()
  const lines: string[] = []
  const P = (s = '') => lines.push(s)

  P(`# Phase 3 report: graded S/R levels vs alert outcomes`)
  P(`Generated ${new Date().toISOString().slice(0, 16)}Z. Engine v${SR.engineVersion}, grading from ${gradeStart} (in memory, same code as the DB). Alerts: Phase 1 ATR outcomes, setups only, all signals, SPY/QQQ/IWM. n = setups.`)
  P()
  P(`Grading rules: test = within ${SR.testBandAtr} x dATR; HELD = reversal >= ${SR.reversalAtr} x dATR off the extreme with no close beyond by > ${SR.breakAtr} x dATR; BROKE = ${SR.holdBars} closes beyond; FAKEOUT = reclaimed within ${SR.holdBars}. Strength = (holds+1)/(tests+2), half-life ${SR.strengthHalfLifeSessions} sessions, 5m tests. High strength = >= ${SR.highStrength} with >= ${SR.highStrengthMinTests} tests.`)
  P()

  // Level inventory
  P(`## Levels found`)
  P(`| Symbol | Zones | Whole dollars | 3-touch lines | 2-point lines | 5m tests (counted / all) | Daily tests (counted / all) |`)
  P(`|---|---|---|---|---|---|---|`)
  for (const c of ctxs) {
    const st = c.engine.state
    const all = [...c.testsByTarget.values()].flat()
    const m5 = all.filter(t => t.timeframe === '5m' && t.targetType === 'level'), d1 = all.filter(t => t.timeframe === '1d')
    P(`| ${st.symbol} | ${st.levels.filter(l => l.kind === 'zone').length} | ${st.levels.filter(l => l.kind === 'whole_dollar').length} | ${st.lines.filter(l => l.kind === 'touch3').length} | ${st.lines.filter(l => l.kind === 'two_point').length} | ${m5.filter(t => CODE[t.outcome]).length} / ${m5.length} | ${d1.filter(t => CODE[t.outcome]).length} / ${d1.length} |`)
  }
  P()
  P(`### Outcome mix of all tests`)
  P(`| Target / timeframe | n (all) | Held | Broke | Fakeout | Unresolved |`)
  P(`|---|---|---|---|---|---|`)
  for (const kind of ['zone', 'whole_dollar', 'touch3', 'two_point']) for (const tf of ['5m', '1d'] as const) {
    const ts = ctxs.flatMap(c => [...c.testsByTarget.values()].flat()).filter(t => t.targetKind === kind && t.timeframe === tf)
    if (!ts.length) continue
    const n = ts.length, k = (o: string) => ts.filter(t => t.outcome === o).length
    P(`| ${kind} / ${tf} | ${n} | ${pct(k('held'), n)} | ${pct(k('broke'), n)} | ${pct(k('fakeout'), n)} | ${pct(k('unresolved'), n)} |`)
  }
  P()

  // Alerts
  const feats: Array<{ a: Alert; f: AlertFeatures }> = []
  let skipped = 0
  for (const a of alerts) {
    const c = bySym.get(a.symbol)
    const f = c ? features(c, a) : null
    if (f) feats.push({ a, f }); else skipped++
  }
  const sel = (pred: (f: AlertFeatures, a: Alert) => boolean, src = feats) => src.filter(x => pred(x.f, x.a)).map(x => x.a)
  const hi = (f: AlertFeatures) => !!f.zone && f.zone.counted >= SR.highStrengthMinTests && f.zone.strength >= SR.highStrength
  const lo = (f: AlertFeatures) => !!f.zone && f.zone.counted >= SR.highStrengthMinTests && f.zone.strength < SR.highStrength
  const sectionA = (src: typeof feats): Row[] => [
    { bucket: 'All alerts', xs: sel(() => true, src) },
    { bucket: 'Not at a zone', xs: sel(f => !f.zone, src) },
    { bucket: 'At a zone (any)', xs: sel(f => !!f.zone, src) },
    { bucket: `At a HIGH-strength zone (>= ${SR.highStrength}, >= ${SR.highStrengthMinTests} tests)`, xs: sel(hi, src) },
    { bucket: 'At a LOW-strength zone', xs: sel(lo, src) },
    { bucket: `At a zone with < ${SR.highStrengthMinTests} prior counted tests`, xs: sel(f => !!f.zone && f.zone.counted < SR.highStrengthMinTests, src) },
    ...[0, 1, 2, 3].map(h => ({ bucket: `At a zone with ${h} prior holds`, xs: sel(f => !!f.zone && f.zone.holds === h, src) })),
    { bucket: 'At a zone with 4+ prior holds', xs: sel(f => !!f.zone && f.zone.holds >= 4, src) },
    { bucket: 'At a FLIPPED zone', xs: sel(f => !!f.zone && f.zone.flipped, src) },
    { bucket: 'At a zone, not flipped', xs: sel(f => !!f.zone && !f.zone.flipped, src) },
    { bucket: `At a zone FLIPPED in the last ${SR.recentFakeoutSessions} sessions`, xs: sel(f => !!f.zone && f.zone.flippedRecent, src) },
    { bucket: `At a zone whose last test was a FAKEOUT (<= ${SR.recentFakeoutSessions} sessions)`, xs: sel(f => !!f.zone && f.zone.recentFakeout, src) },
    { bucket: 'At a zone, aligned (bullish at/above it, bearish at/below)', xs: sel(f => !!f.zone && f.zone.aligned, src) },
    { bucket: 'At a zone, against it', xs: sel(f => !!f.zone && !f.zone.aligned, src) },
    { bucket: 'At a whole dollar', xs: sel(f => f.wholeDollar, src) },
    { bucket: 'Not at a whole dollar', xs: sel(f => !f.wholeDollar, src) }
  ]
  P(`## Alerts at graded levels (all signals)`)
  P(`${feats.length} setups scored against levels (${skipped} skipped: before ${gradeStart} or no data).`)
  P()
  P(alertTable(sectionA(feats)))
  P()
  P(`## Horizontal vs diagonal (all signals)`)
  P()
  P(alertTable([
    { bucket: 'At a horizontal zone only', xs: sel(f => !!f.zone && !f.touch3 && !f.twoPoint) },
    { bucket: 'At a diagonal only (either kind)', xs: sel(f => !f.zone && (f.touch3 || f.twoPoint)) },
    { bucket: 'At both', xs: sel(f => !!f.zone && (f.touch3 || f.twoPoint)) },
    { bucket: 'At a >= 3-touch line', xs: sel(f => f.touch3) },
    { bucket: 'At a 2-point line', xs: sel(f => f.twoPoint) },
    { bucket: 'At a 2-point line, not a 3-touch line', xs: sel(f => f.twoPoint && !f.touch3) },
    { bucket: 'At neither line', xs: sel(f => !f.touch3 && !f.twoPoint) }
  ]))
  P()
  P(`## DIV only (the one live signal)`)
  P()
  const div = feats.filter(x => x.a.type === 'DIV')
  P(alertTable(sectionA(div).filter(r => /All|Not at a zone|At a zone \(any\)|HIGH|LOW|FLIPPED|not flipped|FAKEOUT|aligned|against|whole dollar$/.test(r.bucket))))
  P()

  // Repeated tests
  P(`## Do repeated tests make a level stronger or weaker?`)
  P(`Each test is classified by the level's history BEFORE it. "Counted" = held + broke + fakeout. Caveat: levels that keep getting tested are the ones price keeps returning to, so later tests come from a selected set of levels.`)
  P()
  P(repeatedTestsTable(ctxs, 'zone', '5m'))
  P()
  P(repeatedTestsTable(ctxs, 'zone', '1d'))
  P()
  P(repeatedTestsTable(ctxs, 'whole_dollar', '5m'))
  P()

  // Sensitivity
  if (doSensitivity) {
    P(`## Sensitivity: reversal threshold x hold bars`)
    P(`Rankings compared on zones with >= 3 counted 5m tests under the default (${SR.reversalAtr} / ${SR.holdBars}). Spearman = rank correlation of final raw strength with the default; top-20% overlap = share of the default's strongest fifth that stays in the strongest fifth.`)
    P()
    P(`| Reversal x dATR | Hold bars | Zones compared | Spearman vs default | Top-20% overlap | Held / Broke / Fakeout / Unresolved (zone 5m, all tests) |`)
    P(`|---|---|---|---|---|---|`)
    const finalStrength = (c: Ctx) => new Map(c.engine.state.levels.filter(l => l.kind === 'zone').map(l => [l.key, { s: strengthOf(l.hist['5m'], c.engine.state.sessionIdx - 1).strengthRaw, n: l.hist['5m'].length }]))
    const base = ctxs.map(finalStrength)
    for (const rev of SR.sensitivity.reversalAtr) for (const hb of SR.sensitivity.holdBars) {
      const cfg = { ...SR, reversalAtr: rev, holdBars: hb }
      const cs = rev === SR.reversalAtr && hb === SR.holdBars ? ctxs : datas.map(d => buildCtx(d, cfg))
      const xs: number[] = [], ys: number[] = []
      const mix = { held: 0, broke: 0, fakeout: 0, unresolved: 0 }
      cs.forEach((c, i) => {
        const fs2 = finalStrength(c)
        for (const [k, b] of base[i]) if (b.n >= 3 && fs2.has(k)) { xs.push(b.s); ys.push(fs2.get(k)!.s) }
        for (const t of [...c.testsByTarget.values()].flat()) if (t.targetKind === 'zone' && t.timeframe === '5m') mix[t.outcome]++
      })
      const q = Math.max(1, Math.round(xs.length * 0.2))
      const top = (v: number[]) => new Set(v.map((s, i) => [s, i] as const).sort((a, b) => b[0] - a[0]).slice(0, q).map(p => p[1]))
      const tb = top(xs), tc = top(ys)
      const overlap = [...tb].filter(i => tc.has(i)).length
      const n = mix.held + mix.broke + mix.fakeout + mix.unresolved
      P(`| ${rev} | ${hb} | ${xs.length} | ${spearman(xs, ys).toFixed(3)} | ${pct(overlap, q)} | ${(100 * mix.held / n).toFixed(1)}% / ${(100 * mix.broke / n).toFixed(1)}% / ${(100 * mix.fakeout / n).toFixed(1)}% / ${(100 * mix.unresolved / n).toFixed(1)}% (n=${n}) |`)
    }
    P()
  }
  P(`_Runtime ${((Date.now() - t0) / 1000).toFixed(0)} s._`)

  fs.mkdirSync('report_out', { recursive: true })
  fs.writeFileSync('report_out/sr_report.md', lines.join('\n') + '\n')
  console.log(lines.join('\n'))
}

main().catch(e => { console.error(e instanceof Error ? e.stack : e); process.exit(1) })
