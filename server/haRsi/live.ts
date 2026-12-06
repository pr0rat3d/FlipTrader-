// Live HA-RSI TTF job (every minute in the session): replays today so far on
// IEX 1m bars (the free real-time feed; SIP is refused for the last 15 min),
// stores events not stored before, and pushes the alert variant's new ones.
// IEX RSI differs from SIP/TradingView (checked 2026-12-06 over 9 sessions:
// 1m median 0.6-0.9 pts, p90 2-3 pts; 3m/5m median 0.2-0.5) - the official
// record is the nightly SIP replay (official.ts); both are scored.
import { HA_RSI } from '../config.js'
import { alpacaGet, getSession, priorSessions, getSessionBars, nyDate, nyToMs } from '../scoring/marketData.js'
import { OhlcBar } from '../../shared/indicators/atrTradingView.js'
import { loadEngineState } from '../srEngine/store.js'
import { replayDay, HaRsiEvent } from './detector.js'
import { liveOption, OptionPick } from './options.js'
import { alertRow, stateRow, insertAlerts, insertStates, existingAlertKeys, isAlertVariant, lastPushMs } from './store.js'
import { pushEligible } from './pushPolicy.js'
import { loadProfile } from '../gex/store.js'
import { recordKingTouches } from '../gex/touches.js'

// Same topic as the DIV alerts (api/register-token.ts ALERTS_TOPIC). Kept as a
// literal so this server module doesn't import from an API route file.
const ALERTS_TOPIC = 'all-alerts'
const dataBase = () => process.env.ALPACA_DATA_BASE_URL || 'https://data.alpaca.markets'
const MIN = 60_000

const ctTime = (ms: number) => new Date(ms).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' })

export const pushText = (e: HaRsiEvent) => {
  const r = e.candles === 'ha' ? e.rsi.ha : e.rsi.regular
  const side = e.direction === 'bullish' ? 'LONG (oversold)' : 'SHORT (overbought)'
  const title = `${e.kind === 'upgrade' ? 'HA-RSI upgraded to HIGH: ' : 'HA-RSI TTF: '}${e.symbol} ${side}`
  const body = `RSI 1m/3m/5m ${r.m1.toFixed(0)}/${r.m3.toFixed(0)}/${r.m5.toFixed(0)} · confluence ${e.koalaScore}/5${e.highConfluence ? ' HIGH' : ''} · $${e.entry.toFixed(2)}` +
    (e.tp && e.stop !== null ? ` · TP1 ${e.tp[0].toFixed(2)} stop ${e.stop.toFixed(2)}` : '') + ` · ${ctTime(e.alertMs)} CT`
  return { title, body }
}

// IEX 1m bars from 04:00 ET to now; closed minutes only. Missing regular-
// session minutes (no IEX trade) are filled flat at the previous close.
const iexDay = async (symbol: string, date: string, openMs: number, nowMs: number) => {
  const raw: any[] = []
  let tok: string | undefined
  do {
    const p: Record<string, string | number> = { timeframe: '1Min', start: new Date(nyToMs(date, '04:00')).toISOString(), end: new Date(nowMs).toISOString(), feed: 'iex', adjustment: 'raw', limit: 10000 }
    if (tok) p.page_token = tok
    const r = await alpacaGet(`${dataBase()}/v2/stocks/${symbol}/bars`, p)
    raw.push(...(r.bars ?? []))
    tok = r.next_page_token ?? undefined
  } while (tok)
  const bars: OhlcBar[] = raw.map(b => ({ t: Date.parse(b.t), o: b.o, h: b.h, l: b.l, c: b.c })).filter(b => b.t + MIN <= nowMs).sort((a, b) => a.t - b.t)
  const pm = bars.filter(b => b.t < openMs)
  const reg = bars.filter(b => b.t >= openMs)
  const filled: OhlcBar[] = []
  for (const b of reg) {
    const prev = filled[filled.length - 1]
    if (prev) for (let t = prev.t + MIN; t < b.t; t += MIN) filled.push({ t, o: prev.c, h: prev.c, l: prev.c, c: prev.c })
    filled.push(b)
  }
  return { reg: filled, pmHigh: pm.length ? Math.max(...pm.map(b => b.h)) : null, pmLow: pm.length ? Math.min(...pm.map(b => b.l)) : null }
}

// dryRun: compute everything, look up options, but never push or write (testing on a past session).
export const runHaRsiLive = async (nowMs = Date.now(), opts: { dryRun?: boolean } = {}) => {
  const today = nyDate(nowMs)
  const session = await getSession(today)
  if (!session) return { skipped: `${today} is not a trading day` }
  if (nowMs < session.openMs + 2 * MIN || nowMs > session.closeMs + 5 * MIN) return { skipped: 'outside the session' }
  const warm = await priorSessions(today, HA_RSI.warmupSessions)
  const out: Record<string, unknown> = {}
  for (const symbol of HA_RSI.symbols) {
    try {
      const warmBars = (await Promise.all(warm.map(s => getSessionBars(symbol, s)))).flat()
      const day = await iexDay(symbol, today, session.openMs, nowMs)
      let srState = null
      try { srState = await loadEngineState(symbol) } catch (e) { console.error(`HA-RSI ${symbol}: S/R state unavailable:`, e instanceof Error ? e.message : e) }
      if (srState && srState.lastDate && srState.lastDate >= today) srState = null // never use a state that already includes today
      let gexTop = null
      try { gexTop = (await loadProfile(symbol, today))?.top ?? null } catch (e) { console.error(`HA-RSI ${symbol}: GEX profile unavailable:`, e instanceof Error ? e.message : e) }
      const { events, states } = replayDay({ symbol, feed: 'iex', date: today, openMs: session.openMs, closeMs: session.closeMs, bars1m: [...warmBars, ...day.reg], pmHigh: day.pmHigh, pmLow: day.pmLow, srState, untilMs: nowMs, gexTop })
      const have = await existingAlertKeys(events.map(e => e.key))
      const fresh = events.filter(e => !have.has(e.key))
      const rows = []
      let pushed = 0
      const lastPushed = new Map<string, number>() // pushes made in this run
      for (const e of fresh) {
        const recent = e.alertMs >= nowMs - HA_RSI.maxPushLagMin * MIN
        let option: OptionPick | null = null
        let pushedAt: string | null = null
        if (isAlertVariant(e) && recent) {
          try { option = await liveOption(e, today) } catch (err) { console.error(`HA-RSI ${symbol}: option lookup failed:`, err instanceof Error ? err.message : err) }
          // Push only upgrades / high-confluence entries, one per symbol +
          // direction per cooldown (HA_RSI.pushOnlyHighConfluence, pushCooldownMin).
          let send = pushEligible(e)
          if (send && HA_RSI.pushCooldownMin > 0) {
            const prev = lastPushed.get(`${e.symbol}|${e.direction}`) ?? (opts.dryRun ? null : await lastPushMs(e.symbol, e.direction))
            if (prev !== null && nowMs - prev < HA_RSI.pushCooldownMin * MIN) send = false
          }
          if (send) {
            const { title, body } = pushText(e)
            if (opts.dryRun) console.log(`[dry run] push: ${title} | ${body}`)
            else {
              // Lazy: firebase-notify parses its credentials on import.
              const { sendToTopic } = await import('../firebase-notify.js')
              await sendToTopic(ALERTS_TOPIC, title, body); pushedAt = new Date().toISOString() }
            lastPushed.set(`${e.symbol}|${e.direction}`, nowMs)
            pushed++
          }
        }
        rows.push(alertRow(e, 'live', option, pushedAt))
      }
      if (!opts.dryRun) {
        await insertAlerts(rows)
        await insertStates(states.map(s => stateRow(s, 'live')))
      }
      // Phase 5: king node touches on the same IEX bars (isolated).
      let gexKing: unknown = null
      try {
        gexKing = await recordKingTouches({
          symbol, feed: 'iex', date: today, openMs: session.openMs, closeMs: session.closeMs, bars1m: [...warmBars, ...day.reg],
          untilMs: nowMs, source: 'live', dryRun: opts.dryRun,
          push: async (title, body) => { const { sendToTopic } = await import('../firebase-notify.js'); await sendToTopic(ALERTS_TOPIC, title, body) }
        })
      } catch (e) { gexKing = { error: e instanceof Error ? e.message : String(e) }; console.error(`GEX king ${symbol} failed:`, e) }
      out[symbol] = { gexKing, gex: gexTop ? gexTop.map(n => n.strike) : null, lastMinute: day.reg.length ? new Date(day.reg[day.reg.length - 1].t).toISOString() : null, events: events.length, new: fresh.length, pushed, srStale: !srState }
    } catch (e) {
      console.error(`HA-RSI live ${symbol} failed:`, e)
      out[symbol] = { error: e instanceof Error ? e.message : String(e) }
    }
  }
  return out
}
