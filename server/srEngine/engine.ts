// Historical support/resistance engine (Phase 3). Pure and deterministic: it
// walks sessions in order and only ever uses data that was known at the time
// (levels exist from the moment their source was confirmed; ATRs come from
// bars closed before the bar being graded). The same code runs the one-time
// backfill, the nightly incremental update (state stored as JSON between
// runs) and the in-memory report/sensitivity runs.
//
// Levels (horizontal):
//   zone          clustered candidates: daily/weekly/5m swing highs+lows,
//                 PDH/PDL/PDC, premarket high/low. A candidate within
//                 clusterAtr x dATR of an existing zone joins it (price stays
//                 the zone's first price so past grades never move; zone
//                 low/high widen), else it starts a new zone.
//   whole_dollar  integers near price, never merged (see SR.wholeDollarRangeAtr).
// Lines (diagonal, 5m only):
//   touch3        TrendlineEngine (any slope) lines with >= 3 swing touches,
//                 recorded the bar they reach 3; graded for lifetimeSessions.
//   two_point     the line through the two most recent swing lows (or
//                 highs); replaced when a newer swing confirms.
// Every level/line is graded on 5m bars (and levels also on daily bars) with
// server/srEngine/grader.ts.
import { SR } from '../config.js'
import { wilderAtr } from '../../shared/indicators/atrTradingView.js'
import { isStrictPivot } from '../../shared/indicators/swingPoints.js'
import { TrendlineEngine, EngineBar } from '../../shared/indicators/trendlines.js'
import { gradeStep, endSeries, newGraderState, GraderState, GradedTest, GraderParams, Outcome, Role } from './grader.js'

export type SrConfig = typeof SR
export type Timeframe = '5m' | '1d'

export interface DayBar { date: string; o: number; h: number; l: number; c: number; closeMs: number }
export interface Bar5 { t: number; o: number; h: number; l: number; c: number }
export interface SessionData {
  date: string
  openMs: number
  closeMs: number
  bars5m: Bar5[] // regular session only
  pmHigh: number | null // 04:00 to the open
  pmLow: number | null
  daily: DayBar // official daily bar (close = closing auction)
}

interface Bar5g extends Bar5 { g: number; session: number; datr: number }

export interface Level {
  key: string
  kind: 'zone' | 'whole_dollar'
  price: number
  zoneLow: number
  zoneHigh: number
  sources: string[]
  sourceTfs: string[]
  createdAt: number
  lastSourceAt: number
  datrAtCreation: number
  graders: Record<Timeframe, GraderState>
  // Compact counted-test history for strength: [session, outcome code].
  hist: Record<Timeframe, Array<[number, OutcomeCode]>>
  lastTestAt: number | null
  testsSeen: Record<Timeframe, number>
}

export interface Trendline {
  key: string
  kind: 'touch3' | 'two_point'
  role: Role // support = built from swing lows, resistance = from swing highs
  aG: number; aT: number; aPrice: number
  bG: number; bT: number; bPrice: number
  touches: number
  confirmedAt: number
  confirmedSession: number
  retiredAt: number | null
  grader: GraderState
  hist: Array<[number, OutcomeCode]>
  testsSeen: number
}

export type OutcomeCode = 'H' | 'B' | 'F'
const CODE: Partial<Record<Outcome, OutcomeCode>> = { held: 'H', broke: 'B', fakeout: 'F' }

export interface TestRecord extends GradedTest {
  targetType: 'level' | 'trendline'
  targetKey: string
  targetKind: string
  timeframe: Timeframe
  sessionDate: string
  testNumber: number // 1-based count of graded tests (incl. unresolved) on this target+timeframe
}

export interface EngineState {
  symbol: string
  version: number
  sessionIdx: number // index of the NEXT session to process
  sessionDates: string[] // processed session dates, by index
  lastDate: string | null
  g: number // global 5m bar counter
  daily: DayBar[]
  recent5m: Bar5g[]
  atr5: { atr: number | null; prevClose: number | null; trs: number[] }
  levels: Level[]
  lines: Trendline[]
  lastLows: Array<{ g: number; t: number; price: number }>
  lastHighs: Array<{ g: number; t: number; price: number }>
}

const MIN5 = 5 * 60_000

const weekKey = (date: string): string => {
  const d = new Date(`${date}T12:00:00Z`)
  const dow = (d.getUTCDay() + 6) % 7 // Monday = 0
  return new Date(d.getTime() - dow * 86_400_000).toISOString().slice(0, 10)
}

export const lineValue = (ln: { aG: number; aPrice: number; bG: number; bPrice: number }, g: number): number =>
  ln.aPrice + ((ln.bPrice - ln.aPrice) * (g - ln.aG)) / (ln.bG - ln.aG)

export class SrEngine {
  state: EngineState
  readonly cfg: SrConfig
  // Emitted since construction / last drain.
  tests: TestRecord[] = []
  private byKey = new Map<string, Level>()

  constructor(symbol: string, cfg: SrConfig = SR, state?: EngineState) {
    this.cfg = cfg
    this.state = state ?? {
      symbol, version: cfg.engineVersion, sessionIdx: 0, sessionDates: [], lastDate: null, g: 0, daily: [], recent5m: [],
      atr5: { atr: null, prevClose: null, trs: [] }, levels: [], lines: [], lastLows: [], lastHighs: []
    }
    for (const l of this.state.levels) this.byKey.set(l.key, l)
  }

  private params(tf: Timeframe): GraderParams {
    return { reversalAtr: this.cfg.reversalAtr, holdBars: this.cfg.holdBars, windowBars: this.cfg.testWindowBars[tf] }
  }

  private datrBefore(daily: DayBar[]): number | null {
    return wilderAtr(daily.slice(-(this.cfg.dailyAtrPeriod * 10)), this.cfg.dailyAtrPeriod)
  }

  // ---- level discovery ----------------------------------------------------
  private addCandidate(price: number, source: string, tf: string, createdAt: number, datr: number) {
    const radius = this.cfg.clusterAtr * datr
    let best: Level | null = null
    for (const l of this.state.levels) {
      if (l.kind !== 'zone' || l.createdAt > createdAt) continue
      const d = Math.abs(l.price - price)
      if (d <= radius && (!best || d < Math.abs(best.price - price))) best = l
    }
    if (best) {
      if (!best.sources.includes(source)) best.sources.push(source)
      if (!best.sourceTfs.includes(tf)) best.sourceTfs.push(tf)
      best.zoneLow = Math.min(best.zoneLow, price)
      best.zoneHigh = Math.max(best.zoneHigh, price)
      best.lastSourceAt = Math.max(best.lastSourceAt, createdAt)
      return
    }
    this.newLevel('zone', price, source, tf, createdAt, datr)
  }

  private newLevel(kind: Level['kind'], price: number, source: string, tf: string, createdAt: number, datr: number): Level {
    const key = kind === 'whole_dollar' ? `${this.state.symbol}:wd:${price}` : `${this.state.symbol}:zone:${createdAt}:${price.toFixed(4)}`
    const l: Level = {
      key, kind, price, zoneLow: price, zoneHigh: price, sources: [source], sourceTfs: [tf], createdAt, lastSourceAt: createdAt, datrAtCreation: datr,
      graders: { '5m': newGraderState(), '1d': newGraderState() }, hist: { '5m': [], '1d': [] }, lastTestAt: null, testsSeen: { '5m': 0, '1d': 0 }
    }
    this.state.levels.push(l)
    this.byKey.set(key, l)
    return l
  }

  private addWholeDollars(refPrice: number, datr: number, createdAt: number) {
    const r = this.cfg.wholeDollarRangeAtr * datr
    for (let d = Math.ceil(refPrice - r); d <= Math.floor(refPrice + r); d++) {
      const key = `${this.state.symbol}:wd:${d}`
      const l = this.byKey.get(key)
      if (l) l.lastSourceAt = Math.max(l.lastSourceAt, createdAt)
      else this.newLevel('whole_dollar', d, 'whole_dollar', 'price', createdAt, datr)
    }
  }

  // Daily swing at index p of `daily` (confirmed by bar p + N).
  private dailySwingCandidates(daily: DayBar[], p: number, datr: number) {
    const N = this.cfg.swingN
    if (p - N < 0 || p + N >= daily.length) return
    const at = daily[p + N].closeMs
    if (isStrictPivot(i => daily[i].l, p, N)) this.addCandidate(daily[p].l, 'swing_1d_low', '1d', at, datr)
    if (isStrictPivot(i => -daily[i].h, p, N)) this.addCandidate(daily[p].h, 'swing_1d_high', '1d', at, datr)
  }

  private weeklyBars(daily: DayBar[]): DayBar[] {
    const out: DayBar[] = []
    for (const d of daily) {
      const wk = weekKey(d.date)
      const last = out[out.length - 1]
      if (last && last.date === wk) { last.h = Math.max(last.h, d.h); last.l = Math.min(last.l, d.l); last.c = d.c; last.closeMs = d.closeMs }
      else out.push({ date: wk, o: d.o, h: d.h, l: d.l, c: d.c, closeMs: d.closeMs })
    }
    return out
  }

  private weeklySwingCandidates(weeks: DayBar[], p: number, datr: number) {
    const N = this.cfg.swingN
    if (p - N < 0 || p + N >= weeks.length) return
    const at = weeks[p + N].closeMs
    if (isStrictPivot(i => weeks[i].l, p, N)) this.addCandidate(weeks[p].l, 'swing_1w_low', '1w', at, datr)
    if (isStrictPivot(i => -weeks[i].h, p, N)) this.addCandidate(weeks[p].h, 'swing_1w_high', '1w', at, datr)
  }

  // Backfill start: daily bars before the first session, plus the daily and
  // weekly swing levels confirmed within the lookback.
  seedDaily(dailyBefore: DayBar[]) {
    this.state.daily = dailyBefore.slice()
    const lb = this.cfg.dailyWeeklyLookbackSessions
    const N = this.cfg.swingN
    const n = dailyBefore.length
    for (let p = Math.max(0, n - lb); p + N < n; p++) {
      const datr = this.datrBefore(dailyBefore.slice(0, p + N + 1))
      if (datr) this.dailySwingCandidates(dailyBefore, p, datr)
    }
    const weeks = this.weeklyBars(dailyBefore)
    // Only weeks complete before the first session (the last week may be partial).
    const complete = weeks.slice(0, -1)
    const firstWeekDate = dailyBefore[Math.max(0, n - lb)]?.date ?? ''
    for (let p = 0; p + N < complete.length; p++) {
      if (complete[p].date < weekKey(firstWeekDate)) continue
      const datr = this.datrBefore(dailyBefore.filter(d => d.closeMs <= complete[p + N].closeMs))
      if (datr) this.weeklySwingCandidates(complete, p, datr)
    }
  }

  // ---- per-session walk ---------------------------------------------------
  // processSession = beginSession + stepBar for every 5m bar + endSession. The
  // split lets the live HA-RSI job and replays ask what was known mid-session.
  processSession(sd: SessionData, opts: { grade: boolean }) {
    this.beginSession(sd, opts)
    for (const raw of sd.bars5m) this.stepBar(raw)
    this.endSession(sd)
  }

  private cur: null | {
    k: number; date: string; openMs: number; grade: boolean; datr: number; band: number; brk: number; p5: GraderParams
    engines: Record<Role, TrendlineEngine>; fedG: number[]; recorded: Record<Role, Set<number>>; lastBarT: number | null
  } = null

  beginSession(sd: { date: string; openMs: number; pmHigh: number | null; pmLow: number | null }, opts: { grade: boolean }) {
    const st = this.state
    if (this.cur) throw new Error(`${st.symbol}: session ${this.cur.date} still open`)
    if (st.lastDate && sd.date <= st.lastDate) throw new Error(`${st.symbol}: session ${sd.date} already processed (last ${st.lastDate})`)
    const k = st.sessionIdx
    const N = this.cfg.swingN
    const datr = this.datrBefore(st.daily)
    if (!datr) throw new Error(`${st.symbol}: not enough daily bars before ${sd.date} for dATR`)
    const prevDay = st.daily[st.daily.length - 1]

    // Weekly swing: the previous week just completed if this session starts a new week.
    if (prevDay && weekKey(prevDay.date) !== weekKey(sd.date)) {
      const weeks = this.weeklyBars(st.daily)
      this.weeklySwingCandidates(weeks, weeks.length - 1 - N, datr)
    }
    // Known at the open.
    if (prevDay) {
      this.addCandidate(prevDay.h, 'pdh', '1d', prevDay.closeMs, datr)
      this.addCandidate(prevDay.l, 'pdl', '1d', prevDay.closeMs, datr)
      this.addCandidate(prevDay.c, 'pdc', '1d', prevDay.closeMs, datr)
      this.addWholeDollars(prevDay.c, datr, prevDay.closeMs)
    }
    if (sd.pmHigh != null) this.addCandidate(sd.pmHigh, 'pmh', 'pm', sd.openMs, datr)
    if (sd.pmLow != null) this.addCandidate(sd.pmLow, 'pml', 'pm', sd.openMs, datr)

    // 3-touch line engines: replay the last lifetime window, then go live.
    const t3 = this.cfg.touch3
    const mkEngine = (dir: 'bullish' | 'bearish') => new TrendlineEngine(dir, { pivotStrength: N, touchTolAtr: t3.touchTolDailyAtr, minAnchorSpacing: t3.minAnchorSpacing, slope: 'any' })
    const engines = { support: mkEngine('bullish'), resistance: mkEngine('bearish') }
    const fedG: number[] = []
    const windowStartSession = k - this.cfg.fiveMinLookbackSessions
    for (const b of st.recent5m) {
      if (b.session < windowStartSession) continue
      const eb: EngineBar = { t: b.t, high: b.h, low: b.l, close: b.c, atr: b.datr }
      engines.support.step(eb); engines.resistance.step(eb); fedG.push(b.g)
    }
    const recordedEngineLines = { support: new Set<number>(), resistance: new Set<number>() }
    // A line already active (>= minTouches) at the end of the replay was
    // recorded in an earlier session.
    for (const role of ['support', 'resistance'] as const) { const a = engines[role].active; if (a && a.touches >= t3.minTouches) recordedEngineLines[role].add(a.id) }

    this.cur = {
      k, date: sd.date, openMs: sd.openMs, grade: opts.grade, datr, band: this.cfg.testBandAtr * datr, brk: this.cfg.breakAtr * datr,
      p5: this.params('5m'), engines, fedG, recorded: recordedEngineLines, lastBarT: null
    }
  }

  stepBar(raw: Bar5) {
    const st = this.state
    const c = this.cur
    if (!c) throw new Error(`${st.symbol}: stepBar outside a session`)
    const { k, datr, band, brk, p5, engines, fedG } = c
    const recordedEngineLines = c.recorded
    const N = this.cfg.swingN
    const t3 = this.cfg.touch3
    const sd = { date: c.date }
    const opts = { grade: c.grade }
    c.lastBarT = raw.t
    const bar: Bar5g = { ...raw, g: st.g++, session: k, datr }
    const atr5 = st.atr5.atr
    const gb = { t: bar.t, o: bar.o, h: bar.h, l: bar.l, c: bar.c, session: k }

    const gAtr = this.cfg.reversalAtrBasis === 'daily' ? datr : atr5
    if (opts.grade && gAtr != null) {
      for (const l of st.levels) {
        if (l.createdAt > bar.t) continue
        for (const t of gradeStep(l.graders['5m'], gb, { level: l.price, band, brk, atr: gAtr }, p5)) this.recordLevelTest(l, '5m', t, sd.date)
      }
      for (const ln of st.lines) {
        // A replaced/expired line finishes a test already in progress but
        // starts no new ones.
        if (ln.confirmedAt > bar.t || (ln.retiredAt !== null && (ln.retiredAt <= bar.t && !ln.grader.open))) continue
        const v = lineValue(ln, bar.g)
        const tol = ln.kind === 'two_point' ? this.cfg.twoPoint.touchPct * v : this.cfg.touch3.touchTolDailyAtr * datr
        const brkL = ln.kind === 'two_point' ? this.cfg.twoPoint.touchPct * v : brk
        for (const t of gradeStep(ln.grader, gb, { level: v, band: tol, brk: brkL, atr: gAtr }, p5)) this.recordLineTest(ln, t, sd.date)
      }
    }

    // 5m ATR (Wilder, TradingView seeding) - updated AFTER grading this bar.
    const a = st.atr5
    const tr = a.prevClose == null ? bar.h - bar.l : Math.max(bar.h - bar.l, Math.abs(bar.h - a.prevClose), Math.abs(bar.l - a.prevClose))
    const P = this.cfg.timeframeAtrPeriod
    if (a.atr == null) { a.trs.push(tr); if (a.trs.length === P) { a.atr = a.trs.reduce((x, y) => x + y, 0) / P; a.trs = [] } }
    else a.atr = (a.atr * (P - 1) + tr) / P
    a.prevClose = bar.c

    st.recent5m.push(bar)
    const confirmT = bar.t + MIN5 // known at this bar's close
    // 5m swing confirmed by this bar.
    const R = st.recent5m
    const p = R.length - 1 - N
    if (p - N >= 0) {
      if (isStrictPivot(i => R[i].l, p, N)) {
        this.addCandidate(R[p].l, 'swing_5m_low', '5m', confirmT, datr)
        this.twoPointSwing('support', { g: R[p].g, t: R[p].t, price: R[p].l }, confirmT, k)
      }
      if (isStrictPivot(i => -R[i].h, p, N)) {
        this.addCandidate(R[p].h, 'swing_5m_high', '5m', confirmT, datr)
        this.twoPointSwing('resistance', { g: R[p].g, t: R[p].t, price: R[p].h }, confirmT, k)
      }
    }

    // 3-touch lines reaching minTouches on this bar.
    const eb: EngineBar = { t: bar.t, high: bar.h, low: bar.l, close: bar.c, atr: datr }
    fedG.push(bar.g)
    for (const role of ['support', 'resistance'] as const) {
      const eng = engines[role]
      eng.step(eb)
      const act = eng.active
      if (act && act.valid && act.touches >= t3.minTouches && !recordedEngineLines[role].has(act.id)) {
        recordedEngineLines[role].add(act.id)
        this.addTouch3({ aG: fedG[act.a.idx], aT: act.a.t, aPrice: act.a.price, bG: fedG[act.b.idx], bT: act.b.t, bPrice: act.b.price }, role, act.touches, confirmT, k)
      }
    }
  }

  endSession(sd: SessionData) {
    const st = this.state
    const c = this.cur
    if (!c || c.date !== sd.date) throw new Error(`${st.symbol}: endSession(${sd.date}) without beginSession`)
    const { k, datr, band, brk } = c
    const N = this.cfg.swingN
    const opts = { grade: c.grade }
    // Session close: 5m tests never span sessions.
    const lastT = c.lastBarT ?? sd.closeMs
    for (const l of st.levels) for (const t of endSeries(l.graders['5m'], lastT)) this.recordLevelTest(l, '5m', t, sd.date)
    for (const ln of st.lines) for (const t of endSeries(ln.grader, lastT)) this.recordLineTest(ln, t, sd.date)

    // Daily bar: graded against levels that existed before the open.
    if (opts.grade) {
      const db = sd.daily
      const pd = this.params('1d')
      for (const l of st.levels) {
        if (l.createdAt > sd.openMs) continue
        for (const t of gradeStep(l.graders['1d'], { t: sd.openMs, o: db.o, h: db.h, l: db.l, c: db.c, session: k }, { level: l.price, band, brk, atr: datr }, pd)) this.recordLevelTest(l, '1d', t, sd.date)
      }
    }
    st.daily.push(sd.daily)
    if (st.daily.length > 300) st.daily = st.daily.slice(-300)
    // Daily swing confirmed by today's close.
    const datrAfter = this.datrBefore(st.daily) ?? datr
    this.dailySwingCandidates(st.daily, st.daily.length - 1 - N, datrAfter)

    // Retire expired lines; keep only the 5m bars the next session needs.
    for (const ln of st.lines) {
      const life = ln.kind === 'two_point' ? this.cfg.twoPoint.lifetimeSessions : this.cfg.touch3.lifetimeSessions
      if (ln.retiredAt === null && k - ln.confirmedSession + 1 >= life) ln.retiredAt = sd.closeMs
    }
    st.recent5m = st.recent5m.filter(b => b.session > k - this.cfg.fiveMinLookbackSessions)
    st.sessionDates.push(sd.date)
    st.sessionIdx = k + 1
    st.lastDate = sd.date
    this.cur = null
  }

  // ---- mid-session queries (live job / replays) --------------------------
  // dATR of the open session; levels and lines known at time T; the global 5m
  // bar index of the bar forming at T (closed bars have all been stepped).
  get sessionDatr(): number | null { return this.cur?.datr ?? null }
  get openSessionIdx(): number | null { return this.cur?.k ?? null }
  get formingBarG(): number { return this.state.g }
  levelsKnownAt(T: number): Level[] { return this.state.levels.filter(l => l.createdAt <= T) }
  linesLiveAt(T: number): Trendline[] { return this.state.lines.filter(l => l.confirmedAt <= T && (l.retiredAt === null || l.retiredAt > T)) }

  private twoPointSwing(role: Role, sw: { g: number; t: number; price: number }, confirmT: number, k: number) {
    const list = role === 'support' ? this.state.lastLows : this.state.lastHighs
    const prev = list[list.length - 1]
    list.push(sw)
    if (list.length > 2) list.shift()
    if (!prev || prev.g === sw.g) return
    for (const ln of this.state.lines) if (ln.kind === 'two_point' && ln.role === role && ln.retiredAt === null) ln.retiredAt = confirmT
    this.state.lines.push({
      key: `${this.state.symbol}:2pt:${role}:${prev.t}:${sw.t}`, kind: 'two_point', role,
      aG: prev.g, aT: prev.t, aPrice: prev.price, bG: sw.g, bT: sw.t, bPrice: sw.price, touches: 2,
      confirmedAt: confirmT, confirmedSession: k, retiredAt: null, grader: newGraderState(), hist: [], testsSeen: 0
    })
  }

  private addTouch3(anch: { aG: number; aT: number; aPrice: number; bG: number; bT: number; bPrice: number }, role: Role, touches: number, confirmT: number, k: number) {
    const key = `${this.state.symbol}:t3:${role}:${anch.aT}:${anch.bT}`
    if (this.state.lines.some(l => l.key === key)) return
    for (const l of this.state.lines) if (l.kind === 'touch3' && l.role === role && l.retiredAt === null) l.retiredAt = confirmT
    this.state.lines.push({ key, kind: 'touch3', role, ...anch, touches, confirmedAt: confirmT, confirmedSession: k, retiredAt: null, grader: newGraderState(), hist: [], testsSeen: 0 })
  }

  private recordLevelTest(l: Level, tf: Timeframe, t: GradedTest, sessionDate: string) {
    l.testsSeen[tf]++
    const c = CODE[t.outcome]
    if (c) l.hist[tf].push([t.startSession, c])
    l.lastTestAt = Math.max(l.lastTestAt ?? 0, t.startT)
    this.tests.push({ ...t, targetType: 'level', targetKey: l.key, targetKind: l.kind, timeframe: tf, sessionDate, testNumber: l.testsSeen[tf] })
  }

  private recordLineTest(ln: Trendline, t: GradedTest, sessionDate: string) {
    ln.testsSeen++
    const c = CODE[t.outcome]
    if (c) ln.hist.push([t.startSession, c])
    this.tests.push({ ...t, targetType: 'trendline', targetKey: ln.key, targetKind: ln.kind, timeframe: '5m', sessionDate, testNumber: ln.testsSeen })
  }

  drainTests(): TestRecord[] {
    const out = this.tests
    this.tests = []
    return out
  }
}

// ---- strength ---------------------------------------------------------------
export interface StrengthSummary {
  tests: number
  holds: number
  breaks: number
  fakeouts: number
  strength: number // recency-weighted (holds + 1) / (tests + 2)
  strengthRaw: number // unweighted
}

// hist: counted tests [session, code]; asOfSession: weights are relative to it.
export const strengthOf = (hist: Array<[number, OutcomeCode]>, asOfSession: number, cfg: SrConfig = SR): StrengthSummary => {
  let w = 0, wh = 0, holds = 0, breaks = 0, fakeouts = 0
  for (const [s, c] of hist) {
    const wt = Math.pow(0.5, Math.max(0, asOfSession - s) / cfg.strengthHalfLifeSessions)
    const isHold = c === 'H' || (c === 'F' && cfg.fakeoutCountsAsHold)
    w += wt
    if (isHold) wh += wt
    if (c === 'H') holds++
    else if (c === 'B') breaks++
    else fakeouts++
  }
  const tests = hist.length
  const holdCount = holds + (cfg.fakeoutCountsAsHold ? fakeouts : 0)
  return { tests, holds, breaks, fakeouts, strength: (wh + 1) / (w + 2), strengthRaw: (holdCount + 1) / (tests + 2) }
}
