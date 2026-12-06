// Nightly official HA-RSI record (Phase 4): the finished session replayed on
// SIP 1m bars - the data TradingView/Koala see. Runs from the nightly S/R
// update, BEFORE the S/R engine processes the same session, so the replay sees
// exactly the levels that existed during the day.
import { HA_RSI } from '../config.js'
import { getSession, getSessionBars, priorSessions } from '../scoring/marketData.js'
import { EngineState, SessionData } from '../srEngine/engine.js'
import { replayDay } from './detector.js'
import { historicalOption, OptionPick } from './options.js'
import { alertRow, stateRow, insertAlerts, insertStates, isAlertVariant, AlertSource } from './store.js'

export const recordHaRsiDay = async (symbol: string, sd: SessionData, srStateBefore: EngineState | null, source: AlertSource = 'official') => {
  const session = await getSession(sd.date)
  if (!session) return { skipped: 'not a session' }
  const warm = await priorSessions(sd.date, HA_RSI.warmupSessions)
  const bars = (await Promise.all([...warm, session].map(s => getSessionBars(symbol, s)))).flat()
  const { events, states } = replayDay({ symbol, feed: 'sip', date: sd.date, openMs: session.openMs, closeMs: session.closeMs, bars1m: bars, pmHigh: sd.pmHigh, pmLow: sd.pmLow, srState: srStateBefore })
  const rows = []
  for (const e of events) {
    let option: OptionPick | null = null
    if (isAlertVariant(e)) {
      try { option = await historicalOption(e, sd.date) } catch (err) { console.error(`HA-RSI ${symbol} ${sd.date}: option bars failed:`, err instanceof Error ? err.message : err) }
    }
    rows.push(alertRow(e, source, option))
  }
  await insertAlerts(rows)
  await insertStates(states.map(s => stateRow(s, source)))
  return { events: events.length, states: states.length }
}
