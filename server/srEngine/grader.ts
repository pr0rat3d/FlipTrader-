// Grades every test of one level (or one diagonal line) on one timeframe.
// Same rules for horizontal zones, whole dollars, 3-touch and 2-point lines,
// 5m and daily bars. Thresholds: SR in server/config.ts.
//
// A TEST starts on a bar whose range enters the band [L - band, L + band]
// while the grader is ARMED (price has closed outside the band since the
// last test; a new level starts disarmed so the bar that created it is not
// its own first test). ROLE = side price came from: previous close >= L ->
// support, else resistance.
//
// Working in "x" = +price for support and -price for resistance, so one set
// of rules covers both roles:
//   BREAK CLOSE: close beyond the level by more than `brk` (x_c < x_L - brk).
//   BROKE:   the break bar and the next (holdBars - 1) bars all close beyond
//            the level (x_c < x_L).
//   FAKEOUT: after a break close, a close back on the original side
//            (x_c > x_L) within those holdBars bars.
//   HELD:    before any break close, price reverses >= rev x ATR off the test
//            extreme. The reversal is measured with highs of LATER bars (and
//            the close of the extreme bar itself), never the extreme bar's own
//            high, since within one bar we don't know which came first. If a
//            bar both reverses and closes beyond, the break wins.
//   UNRESOLVED: none of the above within `windowBars` bars (a pending break
//            gets up to holdBars more bars to settle), or the series ended
//            (5m tests never cross a session boundary - see endSeries).
// REACTION (ATR units, at the test's ATR): held = max favorable excursion off
// the extreme until the window ends or a break close; broke/fakeout = deepest
// close-or-wick beyond the level before resolution.
//
// FLIP: a test whose role is opposite to the role of the most recent BROKE
// (the first retest from the other side) is flagged isFlipTest.

export type Role = 'support' | 'resistance'
export type Outcome = 'held' | 'broke' | 'fakeout' | 'unresolved'

export interface GradeBar {
  t: number // bar open time (ms)
  o: number
  h: number
  l: number
  c: number
  session: number // session index, for recency weighting
}

export interface BarContext {
  level: number // level/line value at this bar
  band: number // test proximity (price units)
  brk: number // break threshold (price units)
  atr: number // reversal/reaction ATR known before this bar (price units)
}

export interface GradedTest {
  startT: number
  startSession: number
  resolvedT: number
  role: Role
  outcome: Outcome
  reactionAtr: number
  levelAtStart: number
  atr: number
  isFlipTest: boolean
}

interface OpenTest {
  startT: number
  startSession: number
  startCount: number
  role: Role
  levelAtStart: number
  atr: number
  isFlipTest: boolean
  xExtreme: number
  bestFav: number // best favorable x seen after the extreme (or extreme bar close)
  breakAt: number | null // bar count of the break close
  beyondCount: number
  xDeepest: number // deepest x beyond the level since the break
  outcome: Outcome | null
  resolvedT: number
}

export interface GraderParams {
  reversalAtr: number
  holdBars: number
  windowBars: number
}

// Plain-JSON state so it can be stored between nightly runs.
export interface GraderState {
  armed: boolean
  prevClose: number | null
  count: number // bars seen
  lastBrokeRole: Role | null
  flippedAt: number | null
  open: OpenTest | null
}

export const newGraderState = (): GraderState => ({ armed: false, prevClose: null, count: 0, lastBrokeRole: null, flippedAt: null, open: null })

const finish = (o: OpenTest): GradedTest => ({
  startT: o.startT,
  startSession: o.startSession,
  resolvedT: o.resolvedT,
  role: o.role,
  outcome: o.outcome ?? 'unresolved',
  reactionAtr: o.outcome === 'held' || o.outcome === null || o.outcome === 'unresolved'
    ? Math.max(0, o.bestFav - o.xExtreme) / o.atr
    : Math.max(0, (o.role === 'support' ? o.levelAtStart : -o.levelAtStart) - o.xDeepest) / o.atr,
  levelAtStart: o.levelAtStart,
  atr: o.atr,
  isFlipTest: o.isFlipTest
})

// Feed one bar; returns tests that completed on this bar (0 or 1).
export const gradeStep = (s: GraderState, bar: GradeBar, ctx: BarContext, p: GraderParams): GradedTest[] => {
  const done: GradedTest[] = []
  s.count++
  const { level: L, band, brk, atr } = ctx

  if (s.open) {
    const o = s.open
    const sg = o.role === 'support' ? 1 : -1
    const xL = sg * L
    const xc = sg * bar.c
    const xLow = sg === 1 ? bar.l : -bar.h
    const xHigh = sg === 1 ? bar.h : -bar.l
    const n = s.count - o.startCount + 1 // bars in this test, this bar included

    if (o.outcome === null) {
      if (o.breakAt === null) {
        // Reversal candidate uses the state BEFORE this bar's extreme update.
        let fav: number
        if (xLow < o.xExtreme) { o.xExtreme = xLow; o.bestFav = xc; fav = xc } else { fav = xHigh; o.bestFav = Math.max(o.bestFav, xHigh) }
        if (xc < xL - brk) {
          o.breakAt = s.count; o.beyondCount = 1; o.xDeepest = Math.min(xLow, xc)
          if (p.holdBars <= 1) { o.outcome = 'broke'; o.resolvedT = bar.t }
        } else if (fav - o.xExtreme >= p.reversalAtr * o.atr) {
          o.outcome = 'held'; o.resolvedT = bar.t
        } else if (n >= p.windowBars) {
          o.outcome = 'unresolved'; o.resolvedT = bar.t
        }
      } else {
        o.xDeepest = Math.min(o.xDeepest, xLow)
        if (xc > xL) { o.outcome = 'fakeout'; o.resolvedT = bar.t }
        else {
          if (xc < xL) o.beyondCount++
          if (o.beyondCount >= p.holdBars || s.count - o.breakAt + 1 >= p.holdBars) { o.outcome = 'broke'; o.resolvedT = bar.t }
        }
      }
      if (o.outcome === 'broke') { s.lastBrokeRole = o.role }
      if (o.outcome !== null && o.outcome !== 'held') { done.push(finish(o)); s.open = null }
    } else {
      // HELD: keep measuring the reaction until the window ends or a break close.
      if (xc < xL - brk) { done.push(finish(o)); s.open = null }
      else {
        o.bestFav = Math.max(o.bestFav, xHigh)
        if (n >= p.windowBars) { done.push(finish(o)); s.open = null }
      }
    }
    if (s.open === null) s.armed = Math.abs(bar.c - L) > band
    s.prevClose = bar.c
    return done
  }

  if (!s.armed) {
    if (Math.abs(bar.c - L) > band) s.armed = true
    s.prevClose = bar.c
    return done
  }

  if (bar.l <= L + band && bar.h >= L - band) {
    const prev = s.prevClose ?? bar.o
    const role: Role = prev >= L ? 'support' : 'resistance'
    const isFlipTest = s.lastBrokeRole !== null && s.lastBrokeRole !== role
    if (isFlipTest) { s.lastBrokeRole = null; if (s.flippedAt === null) s.flippedAt = bar.t }
    s.open = {
      startT: bar.t, startSession: bar.session, startCount: s.count, role, levelAtStart: L, atr: Math.max(atr, 1e-9), isFlipTest,
      xExtreme: Infinity, bestFav: -Infinity, breakAt: null, beyondCount: 0, xDeepest: 0 /* set at the break close */, outcome: null, resolvedT: bar.t
    }
    s.armed = false
    s.count-- // re-run this bar as the test's first bar
    return gradeStep(s, bar, ctx, p)
  }
  s.prevClose = bar.c
  return done
}

// End of a series (5m: session close). An unresolved open test is closed as
// unresolved; a HELD one still measuring is emitted as held.
export const endSeries = (s: GraderState, lastT: number): GradedTest[] => {
  if (!s.open) return []
  const o = s.open
  s.open = null
  if (o.outcome === null) { o.outcome = 'unresolved'; o.resolvedT = lastT }
  return [finish(o)]
}
