// Load data once, run the engine (backfill, report, sensitivity).
import { SR } from '../config.js'
import { priorSessions } from '../scoring/marketData.js'
import { SrEngine, SrConfig, DayBar, SessionData } from './engine.js'
import { loadDailyBars, loadSessionData, shiftDate } from './data.js'

export interface SymbolData {
  symbol: string
  dailyBefore: DayBar[] // daily bars before the first loaded session (seed)
  sessions: SessionData[] // 5m warm-up sessions + graded sessions
}

// Graded sessions start at gradeStart; the 10 sessions before it are fed for
// 5m swing/ATR/line warm-up without grading; daily/weekly swings seed from
// the daily bars before that.
export const loadSymbolData = async (symbol: string, gradeStart: string, end: string, cfg: SrConfig = SR): Promise<SymbolData> => {
  const warm = await priorSessions(gradeStart, cfg.fiveMinLookbackSessions)
  const first = warm[0]?.date ?? gradeStart
  const daily = await loadDailyBars(symbol, shiftDate(first, -400), end)
  const sessions = await loadSessionData(symbol, first, end, daily)
  return { symbol, dailyBefore: daily.filter(d => d.date < first), sessions }
}

export const runEngine = (data: SymbolData, gradeStart: string, cfg: SrConfig = SR, until?: string): SrEngine => {
  const engine = new SrEngine(data.symbol, cfg)
  engine.seedDaily(data.dailyBefore)
  for (const sd of data.sessions) {
    if (until && sd.date > until) break
    engine.processSession(sd, { grade: sd.date >= gradeStart })
  }
  return engine
}
