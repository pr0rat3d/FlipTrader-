// Nightly incremental S/R update: process only the session(s) closed since the
// stored state's last session (normally just today; catches up after missed
// nights). Read-only towards trading.
import { SR } from '../config.js'
import { getSessions, nyDate } from '../scoring/marketData.js'
import { SrEngine } from './engine.js'
import { loadDailyBars, loadSessionData, shiftDate } from './data.js'
import { loadEngineState, saveEngine } from './store.js'
import { recordHaRsiDay } from '../haRsi/official.js'

// Sessions whose bars are final (close + 20 min, the SIP delay) up to now.
export const closedSessionsSince = async (afterDate: string, nowMs = Date.now()) => {
  const sessions = await getSessions(shiftDate(afterDate, 1), nyDate(nowMs))
  return sessions.filter(s => s.date > afterDate && s.closeMs + 20 * 60_000 <= nowMs)
}

export const updateSrLevels = async (symbols: readonly string[] = SR.symbols) => {
  const out: Record<string, unknown> = {}
  for (const symbol of symbols) {
    const state = await loadEngineState(symbol)
    if (!state || !state.lastDate) { out[symbol] = { error: 'no stored state - run scripts/srBackfill.ts' }; continue }
    const todo = await closedSessionsSince(state.lastDate)
    if (!todo.length) { out[symbol] = { upToDate: state.lastDate }; continue }
    const first = todo[0].date, last = todo[todo.length - 1].date
    const daily = await loadDailyBars(symbol, first, last)
    const sessions = await loadSessionData(symbol, first, last, daily)
    const engine = new SrEngine(symbol, SR, state)
    const haRsi: Record<string, unknown> = {}
    for (const sd of sessions) {
      // Phase 4: official HA-RSI replay of this session on SIP bars, against
      // the S/R state from BEFORE the session (isolated: a failure here never
      // stops the levels update).
      try { haRsi[sd.date] = await recordHaRsiDay(symbol, sd, engine.state) } catch (e) { haRsi[sd.date] = { error: e instanceof Error ? e.message : String(e) }; console.error(`HA-RSI official ${symbol} ${sd.date} failed:`, e) }
      engine.processSession(sd, { grade: true })
    }
    const tests = engine.drainTests()
    await saveEngine(engine, tests, { allLines: false, sinceMs: todo[0].openMs })
    out[symbol] = { sessions: sessions.map(s => s.date), tests: tests.length, levels: engine.state.levels.length, haRsi }
  }
  return out
}
