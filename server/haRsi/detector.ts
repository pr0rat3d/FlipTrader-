// HA-RSI TTF detector (Phase 4, copy of the Koala TTF bot). One pure function
// replays a session minute by minute; the live job (IEX bars, day so far), the
// nightly official record (SIP bars, full day) and the historical backfill all
// call it. Thresholds: HA_RSI in server/config.ts.
//
// Trigger, evaluated at every 1m close T inside the regular session:
//   RSI(14) on 1m, 3m and 5m (3m/5m built from 1m bars on the session grid),
//   all < 30 -> long, all > 70 -> short (2 of 3 does not count).
//   Source candles: Heikin Ashi or regular (both computed every time).
//   Modes, matching TradingView's "[PX] MTF RSI":
//     closed  - each timeframe's last CLOSED bar (Pine rsi[1], lookahead_on).
//     repaint - the still-forming 3m/5m bar, built from the 1m bars so far
//               (the 1m value is the minute that just closed in both modes).
// Debounce per (symbol, variant): an alert when the condition is NEWLY
// entered; the state clears when it is left, so a re-entry fires fresh. One
// extra "upgrade" alert if a setup that started below high confluence
// reaches it while still in the condition. Every state change is logged.
//
// Confluence (closed 5m bars; 3m also accepted), each stored as a boolean:
//   divergence  pivot divergence (N=3, last 30 bars): regular-candle price
//               swings vs the SOURCE-candle RSI at those bars
//   horizontal  entry within 0.1 x dATR of a Phase 3 zone known at T
//   diagonal    at a live Phase 3 line (3-touch and 2-point stored apart)
//   wholeDollar held a whole dollar and bounced / rejected (HA_RSI.wholeDollar)
//   gex         entry within HA_RSI.gexProximityDollars of a top-5 estimated net GEX strike (Phase 5; false when no profile)
//   haFlip      last closed HA candle turned to the setup's colour
// Koala score = divergence + horizontal + wholeDollar + gex + haFlip (0-5),
// high confluence = score >= HA_RSI.highConfluenceScore (2 since 2026-12-08). Grok's "high" = divergence + a trendline.
// ATR/TP/stop: Phase 1 rules (atrAtAlert on REGULAR 5m bars).
import { GexNode, nodeNear } from '../gex/profile.js'
import { HA_RSI, SR, SCORING } from '../config.js'
import { OhlcBar, resampleBars } from '../../shared/indicators/atrTradingView.js'
import { heikinAshi } from '../../shared/indicators/heikinAshi.js'
import { pineRsiState, rsiWithNext, RsiState } from '../../shared/indicators/pineRsi.js'
import { pivotDivergence, DivergenceResult } from '../../shared/indicators/divergence.js'
import { atrAtAlert } from '../scoring/atrScorer.js'
import { SrEngine, EngineState, lineValue, strengthOf, Bar5 } from '../srEngine/engine.js'

const MIN = 60_000
export type Dir = 'bullish' | 'bearish'
export type Mode = 'closed' | 'repaint' | 'closed5'
export type Candles = 'ha' | 'regular'
export interface Variant { mode: Mode; candles: Candles }
export type Feed = 'sip' | 'iex'

export interface DayInput {
  symbol: string
  feed: Feed
  date: string
  openMs: number
  closeMs: number
  bars1m: OhlcBar[] // regular-session 1m bars: warm-up sessions + this day, sorted
  pmHigh: number | null
  pmLow: number | null
  srState: EngineState | null // S/R engine state as of the previous session's close
  untilMs?: number // evaluate minutes with T <= untilMs (live: now)
  gexTop?: GexNode[] | null // Phase 5: estimated top-N net GEX strikes for this session (null = none built)
}

export interface RsiTriple { m1: number; m3: number; m5: number }

export interface Factors {
  divergence: boolean
  horizontal: boolean
  diagonal: boolean
  diagonalTouch3: boolean
  diagonalTwoPoint: boolean
  wholeDollar: boolean
  gex: boolean
  haFlip: boolean
  haFlip1m: boolean
  haFlip3m: boolean
  haFlip5m: boolean
}

export interface HaRsiEvent {
  key: string
  kind: 'entry' | 'upgrade'
  setupKey: string
  symbol: string
  feed: Feed
  mode: Mode
  candles: Candles
  direction: Dir
  alertMs: number
  entry: number
  rsi: { ha: RsiTriple; regular: RsiTriple }
  factors: Factors
  details: Record<string, unknown>
  koalaScore: number
  factorCount: number
  highConfluence: boolean
  grokHigh: boolean
  atr5m: number | null
  tp: [number, number, number] | null
  stop: number | null
  context: Record<string, unknown>
  chart: Record<string, unknown>
  srStale: boolean
}

export interface StateEvent {
  key: string
  symbol: string
  feed: Feed
  mode: Mode
  candles: Candles
  t: number
  from: Dir | null
  to: Dir | null
  setupKey: string | null
}

interface TfSeries {
  span: number
  reg: OhlcBar[]
  ha: Array<{ open: number; high: number; low: number; close: number }>
  src: Record<Candles, number[]>
  rsi: Record<Candles, RsiState>
  closedIdx: (T: number) => number
}

const buildTf = (bars1m: OhlcBar[], minutes: number, len: number): TfSeries => {
  const reg = minutes === 1 ? bars1m : resampleBars(bars1m, minutes)
  const ha = heikinAshi(reg.map(b => ({ open: b.o, high: b.h, low: b.l, close: b.c })))
  const src = { regular: reg.map(b => b.c), ha: ha.map(h => h.close) }
  const rsi = { regular: pineRsiState(src.regular, len), ha: pineRsiState(src.ha, len) }
  const span = minutes * MIN
  // Bars are sorted; T only moves forward within a replay, so a moving pointer works.
  let ptr = -1
  const closedIdx = (T: number) => {
    while (ptr + 1 < reg.length && reg[ptr + 1].t + span <= T) ptr++
    while (ptr >= 0 && reg[ptr].t + span > T) ptr--
    return ptr
  }
  return { span, reg, ha, src, rsi, closedIdx }
}

const r2 = (v: number) => Math.round(v * 100) / 100

export const replayDay = (inp: DayInput, cfg = HA_RSI): { events: HaRsiEvent[]; states: StateEvent[] } => {
  const len = cfg.rsiLen
  const bars = inp.bars1m
  const dayStart = bars.findIndex(b => b.t >= inp.openMs)
  if (dayStart < 0) return { events: [], states: [] }
  const tf = { 1: buildTf(bars, 1, len), 3: buildTf(bars, 3, len), 5: buildTf(bars, 5, len) } as Record<1 | 3 | 5, TfSeries>

  // S/R engine copy, stepped through this day's 5m bars as they close.
  const sr = inp.srState ? new SrEngine(inp.symbol, SR, JSON.parse(JSON.stringify(inp.srState)) as EngineState) : null
  let srStale = false
  if (sr) {
    if (sr.state.lastDate && sr.state.lastDate >= inp.date) throw new Error(`${inp.symbol}: S/R state already includes ${inp.date}`)
    sr.beginSession({ date: inp.date, openMs: inp.openMs, pmHigh: inp.pmHigh, pmLow: inp.pmLow }, { grade: true })
  } else srStale = true
  const day5 = tf[5].reg.filter(b => b.t >= inp.openMs && b.t < inp.closeMs)
  let stepped5 = 0
  const pdc = inp.srState?.daily[inp.srState.daily.length - 1]?.c ?? null

  // Debounce state per variant.
  const vk = (v: Variant) => `${v.mode}:${v.candles}`
  const st = new Map<string, { dir: Dir | null; setupKey: string | null; entryHigh: boolean; upgraded: boolean }>()
  for (const v of cfg.variants) st.set(vk(v), { dir: null, setupKey: null, entryHigh: false, upgraded: false })
  const events: HaRsiEvent[] = []
  const states: StateEvent[] = []

  for (let i = dayStart; i < bars.length; i++) {
    const T = bars[i].t + MIN // this minute just closed
    if (T >= inp.closeMs) break
    if (inp.untilMs !== undefined && T > inp.untilMs) break
    // Step the S/R engine through every 5m bar closed by T.
    while (sr && stepped5 < day5.length && day5[stepped5].t + 5 * MIN <= T) {
      const b = day5[stepped5++]
      sr.stepBar({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c } as Bar5)
    }
    const entry = bars[i].c

    // RSI per candles x mode.
    const rsiAt = (candles: Candles, mode: Mode): RsiTriple => {
      const one = tf[1].rsi[candles].rsi[tf[1].closedIdx(T)]
      const at = (m: 3 | 5) => {
        const s = tf[m]
        const ci = s.closedIdx(T)
        if (mode !== 'repaint') return s.rsi[candles].rsi[ci]
        // Forming bar: 1m bars from its start through this minute.
        const start = Math.floor((T - MIN) / s.span) * s.span
        if (start + s.span <= T) return s.rsi[candles].rsi[ci] // just completed: same as closed
        let o = NaN, h = -Infinity, l = Infinity, c = NaN
        for (let j = i; j >= 0 && bars[j].t >= start; j--) { o = bars[j].o; h = Math.max(h, bars[j].h); l = Math.min(l, bars[j].l); if (Number.isNaN(c)) c = bars[j].c }
        const next = candles === 'regular' ? c : (o + h + l + c) / 4
        return rsiWithNext(s.rsi[candles], s.src[candles], ci, next, len)
      }
      return { m1: one, m3: at(3), m5: at(5) }
    }

    const factorMemo = new Map<Candles, ReturnType<typeof computeFactors>>()
    const factorsFor = (candles: Candles, dir: Dir) => {
      const k = candles
      if (!factorMemo.has(k)) factorMemo.set(k, computeFactors(candles, dir))
      return factorMemo.get(k)!
    }
    // Memo per candles; getFx recomputes if two variants on the same candles
    // disagree on direction in the same minute.
    const computeFactors = (candles: Candles, dir: Dir) => {
      const datr = sr?.sessionDatr ?? null
      const details: Record<string, unknown> = {}
      // Divergence on 5m then 3m.
      let divergence = false
      for (const m of cfg.confluenceTimeframes) {
        const s = tf[m]
        const ci = s.closedIdx(T)
        const res: DivergenceResult = pivotDivergence(s.reg, s.rsi[candles].rsi, ci, dir, cfg.divergence.swingN, cfg.divergence.lookbackBars)
        if (res.found) { divergence = true; details.divergence = { tf: `${m}m`, a: res.a, b: res.b }; break }
        if (!details.divergence && res.a) details.divergence = { tf: `${m}m`, a: res.a, b: res.b, found: false }
      }
      // HA flip on 1m/3m/5m (factor: 5m or 3m).
      const flip = (m: 1 | 3 | 5) => {
        const s = tf[m]
        const ci = s.closedIdx(T)
        if (ci < 1) return false
        const g = (k: number) => s.ha[k].close > s.ha[k].open
        return dir === 'bullish' ? g(ci) && !g(ci - 1) : !g(ci) && g(ci - 1)
      }
      const haFlip1m = flip(1), haFlip3m = flip(3), haFlip5m = flip(5)
      // Whole-dollar hold/rejection on 5m then 3m (regular candles).
      let wholeDollar = false
      if (datr) {
        const touch = cfg.wholeDollar.touchAtr * datr, bounce = cfg.wholeDollar.bounceAtr * datr
        for (const m of cfg.confluenceTimeframes) {
          const s = tf[m]
          const ci = s.closedIdx(T)
          const win = s.reg.slice(Math.max(0, ci - cfg.wholeDollar.lookbackBars + 1), ci + 1)
          if (!win.length) continue
          const last = win[win.length - 1].c
          for (const b of win) {
            const W = Math.round(dir === 'bullish' ? b.l : b.h)
            const near = Math.abs((dir === 'bullish' ? b.l : b.h) - W) <= touch
            const noCloseBeyond = win.every(x => (dir === 'bullish' ? x.c >= W - touch : x.c <= W + touch))
            const away = dir === 'bullish' ? last >= W + bounce : last <= W - bounce
            if (near && noCloseBeyond && away) { wholeDollar = true; details.wholeDollar = { tf: `${m}m`, level: W, barT: b.t }; break }
          }
          if (wholeDollar) break
        }
      }
      // Phase 3 levels and lines known at T.
      let horizontal = false, diagonalTouch3 = false, diagonalTwoPoint = false
      if (sr && datr) {
        const band = SR.testBandAtr * datr
        const k = sr.openSessionIdx ?? sr.state.sessionIdx
        let best: { key: string; price: number; dist: number } | null = null
        for (const l of sr.levelsKnownAt(T)) {
          if (l.kind !== 'zone') continue
          const d = Math.abs(entry - l.price)
          if (d <= band && (!best || d < best.dist)) best = { key: l.key, price: l.price, dist: d }
        }
        if (best) {
          horizontal = true
          const l = sr.state.levels.find(x => x.key === best!.key)!
          const s = strengthOf(l.hist['5m'], k)
          details.horizontal = { key: l.key, price: l.price, strength: Math.round(s.strength * 1000) / 1000, holds: s.holds, tests: s.tests, breaks: s.breaks, fakeouts: s.fakeouts, sources: l.sources }
        }
        const g = sr.formingBarG
        const lines: unknown[] = []
        for (const ln of sr.linesLiveAt(T)) {
          const v = lineValue(ln, g)
          const tol = ln.kind === 'two_point' ? SR.twoPoint.touchPct * v : SR.touch3.touchTolDailyAtr * datr
          if (Math.abs(entry - v) <= tol) {
            if (ln.kind === 'touch3') diagonalTouch3 = true; else diagonalTwoPoint = true
            lines.push({ key: ln.key, kind: ln.kind, role: ln.role, value: r2(v), touches: ln.touches })
          }
        }
        if (lines.length) details.diagonal = lines
      }
      const diagonal = diagonalTouch3 || diagonalTwoPoint
      // Phase 5: within ~$1 of a top-5 estimated net GEX strike.
      const node = inp.gexTop ? nodeNear(inp.gexTop, entry, cfg.gexProximityDollars) : null
      const gex = node !== null
      if (node) details.gex = { strike: node.strike, netGex: Math.round(node.netGex), sign: node.sign, rank: node.rank, estimated: true }
      const haFlip = haFlip5m || haFlip3m
      const f: Factors = { divergence, horizontal, diagonal, diagonalTouch3, diagonalTwoPoint, wholeDollar, gex, haFlip, haFlip1m, haFlip3m, haFlip5m }
      const koalaScore = [divergence, horizontal, wholeDollar, gex, haFlip].filter(Boolean).length
      const factorCount = koalaScore + (diagonal ? 1 : 0)
      return { f, details, koalaScore, factorCount, high: koalaScore >= cfg.highConfluenceScore, grokHigh: divergence && diagonal, dir }
    }

    for (const v of cfg.variants) {
      // closed5: only checked on the 5-minute session grid (Koala's scan cadence).
      if (v.mode === 'closed5' && (T - inp.openMs) % (5 * MIN) !== 0) continue
      const s = st.get(vk(v))!
      const r = rsiAt(v.candles, v.mode)
      const cond: Dir | null = [r.m1, r.m3, r.m5].every(x => x < cfg.oversold) ? 'bullish' : [r.m1, r.m3, r.m5].every(x => x > cfg.overbought) ? 'bearish' : null
      const emit = (kind: 'entry' | 'upgrade', fx: ReturnType<typeof computeFactors>) => {
        const both = { ha: rsiAt('ha', v.mode), regular: rsiAt('regular', v.mode) }
        events.push(buildEvent(inp, v, kind, s.setupKey!, cond!, T, entry, both, fx, bars, i, tf, sr, pdc, srStale, cfg))
      }
      const getFx = (dir: Dir) => { const fx = factorsFor(v.candles, dir); return fx.dir === dir ? fx : computeFactors(v.candles, dir) }
      if (cond !== s.dir) {
        const setupKey = cond ? `${inp.symbol}|${inp.feed}|${v.mode}|${v.candles}|${cond}|${T}` : null
        states.push({ key: `${inp.symbol}|${inp.feed}|${v.mode}|${v.candles}|${T}`, symbol: inp.symbol, feed: inp.feed, mode: v.mode, candles: v.candles, t: T, from: s.dir, to: cond, setupKey: cond ? setupKey : s.setupKey })
        if (cond) {
          const fx = getFx(cond)
          s.dir = cond; s.setupKey = setupKey; s.entryHigh = fx.high; s.upgraded = false
          emit('entry', fx)
        } else { s.dir = null; s.setupKey = null }
      } else if (cond && !s.entryHigh && !s.upgraded) {
        const fx = getFx(cond)
        if (fx.high) { s.upgraded = true; emit('upgrade', fx) }
      }
    }
  }
  return { events, states }
}

const buildEvent = (
  inp: DayInput, v: Variant, kind: 'entry' | 'upgrade', setupKey: string, dir: Dir, T: number, entry: number,
  rsi: { ha: RsiTriple; regular: RsiTriple }, fx: { f: Factors; details: Record<string, unknown>; koalaScore: number; factorCount: number; high: boolean; grokHigh: boolean },
  bars: OhlcBar[], i: number, tf: Record<1 | 3 | 5, TfSeries>, sr: SrEngine | null, pdc: number | null, srStale: boolean, cfg: typeof HA_RSI
): HaRsiEvent => {
  const atr = atrAtAlert(bars.slice(0, i + 1), T, SCORING)
  const s = dir === 'bullish' ? 1 : -1
  const tp = atr ? (SCORING.tpAtr.map(k => r2(entry + s * k * atr)) as [number, number, number]) : null
  const stop = atr ? r2(entry - s * SCORING.stopAtr * atr) : null
  const day = bars.slice(bars.findIndex(b => b.t >= inp.openMs), i + 1)
  // Nearest Phase 3 zones known at T.
  let nearest: unknown[] = []
  if (sr) {
    const k = sr.openSessionIdx ?? sr.state.sessionIdx
    const zones = sr.levelsKnownAt(T).filter(l => l.kind === 'zone')
    const fmt = (l: typeof zones[number]) => { const st = strengthOf(l.hist['5m'], k); return { price: r2(l.price), strength: r2(st.strength), holds: st.holds, tests: st.tests } }
    nearest = [
      ...zones.filter(l => l.price > entry).sort((a, b) => a.price - b.price).slice(0, 3).map(fmt),
      ...zones.filter(l => l.price <= entry).sort((a, b) => b.price - a.price).slice(0, 3).map(fmt)
    ]
  }
  const context = {
    priorDayClose: pdc, todayOpen: day[0]?.o ?? null, premarketHigh: inp.pmHigh, premarketLow: inp.pmLow,
    sessionHigh: Math.max(...day.map(b => b.h)), sessionLow: Math.min(...day.map(b => b.l)),
    nearestWholeDollar: Math.round(entry), kingNode: inp.gexTop?.[0] ? { strike: inp.gexTop[0].strike, netGex: Math.round(inp.gexTop[0].netGex), sign: inp.gexTop[0].sign, estimated: true } : null, nearestLevels: nearest
  }
  // Chart: last N closed 5m bars (regular + HA + both RSIs), levels to draw.
  const s5 = tf[5]
  const ci = s5.closedIdx(T)
  const from = Math.max(0, ci - cfg.chartBars + 1)
  const lines: unknown[] = []
  if (sr) for (const ln of sr.linesLiveAt(T)) {
    const slope = (ln.bPrice - ln.aPrice) / (ln.bG - ln.aG)
    lines.push({ kind: ln.kind, role: ln.role, valueAtLastBar: r2(lineValue(ln, sr.formingBarG - 1)), slopePerBar: slope, startBarsAgo: sr.formingBarG - 1 - ln.aG })
  }
  const chart = {
    t: s5.reg.slice(from, ci + 1).map(b => b.t),
    o: s5.reg.slice(from, ci + 1).map(b => b.o), h: s5.reg.slice(from, ci + 1).map(b => b.h), l: s5.reg.slice(from, ci + 1).map(b => b.l), c: s5.reg.slice(from, ci + 1).map(b => b.c),
    haO: s5.ha.slice(from, ci + 1).map(b => r2(b.open)), haC: s5.ha.slice(from, ci + 1).map(b => r2(b.close)),
    rsiHa: s5.rsi.ha.rsi.slice(from, ci + 1).map(r2), rsiReg: s5.rsi.regular.rsi.slice(from, ci + 1).map(r2),
    lines
  }
  return {
    key: `${setupKey}|${kind}|${T}`, kind, setupKey, symbol: inp.symbol, feed: inp.feed, mode: v.mode, candles: v.candles, direction: dir, alertMs: T, entry,
    rsi: { ha: { m1: r2(rsi.ha.m1), m3: r2(rsi.ha.m3), m5: r2(rsi.ha.m5) }, regular: { m1: r2(rsi.regular.m1), m3: r2(rsi.regular.m3), m5: r2(rsi.regular.m5) } },
    factors: fx.f, details: fx.details, koalaScore: fx.koalaScore, factorCount: fx.factorCount, highConfluence: fx.high, grokHigh: fx.grokHigh,
    atr5m: atr, tp, stop, context, chart, srStale
  }
}
