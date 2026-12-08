// Alpaca market data for the scorer: SIP 1-minute bars per regular session and
// the trading calendar (holidays and early closes). SIP, not IEX: IEX sees a
// small slice of volume, so its highs/lows miss real TP/stop touches
// (checked 2026-12-05: SPY 12-03 09:30 bar high 734.11 SIP vs 733.97 IEX).
// Read-only data calls; nothing here touches orders or the trading account.
import axios from 'axios'
import { Bar1m } from './atrScorer.js'

const http = axios.create({ timeout: 20_000 })
const headers = () => ({
  'APCA-API-KEY-ID': process.env.ALPACA_API_KEY_ID || '',
  'APCA-API-SECRET-KEY': process.env.ALPACA_API_SECRET_KEY || ''
})
const tradingBase = () => process.env.ALPACA_API_BASE_URL || 'https://paper-api.alpaca.markets'
const dataBase = () => process.env.ALPACA_DATA_BASE_URL || 'https://data.alpaca.markets'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// Alpaca allows 200 requests/min; stay well under and back off on 429.
const MIN_GAP_MS = 350
let lastCall = 0
export const alpacaGet = async (url: string, params: Record<string, string | number>): Promise<any> => {
  for (let attempt = 0; ; attempt++) {
    const wait = lastCall + MIN_GAP_MS - Date.now()
    if (wait > 0) await sleep(wait)
    lastCall = Date.now()
    try {
      return (await http.get(url, { headers: headers(), params })).data
    } catch (e) {
      const status = axios.isAxiosError(e) ? e.response?.status : undefined
      if ((status === 429 || (status !== undefined && status >= 500)) && attempt < 4) {
        await sleep(2_000 * (attempt + 1))
        continue
      }
      // Short message only: the raw AxiosError carries the request config,
      // auth headers included, and would print them if logged.
      const body = axios.isAxiosError(e) ? JSON.stringify(e.response?.data ?? e.message) : String(e)
      throw new Error(`Alpaca GET ${new URL(url).pathname} failed (${status ?? 'no response'}): ${body}`)
    }
  }
}

// "YYYY-MM-DD" + "HH:MM" in New York -> epoch ms (tries EDT then EST and
// keeps the one that round-trips).
export const nyToMs = (date: string, hhmm: string): number => {
  for (const off of ['-04:00', '-05:00']) {
    const t = Date.parse(`${date}T${hhmm}:00${off}`)
    if (!Number.isFinite(t)) throw new Error(`invalid date/time ${date} ${hhmm}`)
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(t))
    const g = (k: string) => parts.find(p => p.type === k)?.value
    if (`${g('year')}-${g('month')}-${g('day')}` === date && `${g('hour') === '24' ? '00' : g('hour')}:${g('minute')}` === hhmm) return t
  }
  throw new Error(`not a New York local time: ${date} ${hhmm}`)
}

export const nyDate = (ms: number): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms))

export interface Session {
  date: string
  openMs: number
  closeMs: number
}

const calendarCache = new Map<string, Session>()
const calendarRanges: Array<[string, string]> = []

// Trading days in [start, end] (inclusive, NY dates). Holidays are absent;
// early closes come back with their real close time.
export const getSessions = async (start: string, end: string): Promise<Session[]> => {
  if (!calendarRanges.some(([a, b]) => a <= start && b >= end)) {
    const rows = await alpacaGet(`${tradingBase()}/v2/calendar`, { start, end })
    for (const r of rows) calendarCache.set(r.date, { date: r.date, openMs: nyToMs(r.date, r.open), closeMs: nyToMs(r.date, r.close) })
    calendarRanges.push([start, end])
  }
  return [...calendarCache.values()].filter(s => s.date >= start && s.date <= end).sort((a, b) => a.date.localeCompare(b.date))
}

export const getSession = async (date: string): Promise<Session | null> =>
  (await getSessions(date, date))[0] ?? null

// The `n` sessions strictly before `date`.
export const priorSessions = async (date: string, n: number): Promise<Session[]> => {
  const from = new Date(Date.parse(`${date}T12:00:00Z`) - (n * 2 + 7) * 86_400_000).toISOString().slice(0, 10)
  const all = await getSessions(from, date)
  return all.filter(s => s.date < date).slice(-n)
}

const barCache = new Map<string, Bar1m[]>()
const RECENT_SIP_BLOCK_MS = 16 * 60_000

// Regular-session SIP 1m bars for one session, sorted. Cached per process.
export const getSessionBars = async (symbol: string, session: Session): Promise<Bar1m[]> => {
  const key = `${symbol}|${session.date}`
  const hit = barCache.get(key)
  if (hit) return hit
  const bars: Bar1m[] = []
  if (Date.now() - RECENT_SIP_BLOCK_MS <= session.openMs) return bars // nothing old enough yet
  let pageToken: string | undefined
  do {
    const params: Record<string, string | number> = {
      timeframe: '1Min',
      start: new Date(session.openMs).toISOString(),
      // Our Alpaca plan refuses SIP bars from the last 15 minutes (403
      // "recent SIP data"), so during the session the request stops 16 minutes
      // back. The scorer only needs bars that old (SCORING.sipDelayMin).
      end: new Date(Math.min(session.closeMs - 1, Date.now() - RECENT_SIP_BLOCK_MS)).toISOString(),
      feed: 'sip',
      adjustment: 'raw',
      limit: 10000
    }
    if (pageToken) params.page_token = pageToken
    const data = await alpacaGet(`${dataBase()}/v2/stocks/${symbol}/bars`, params)
    for (const b of data.bars ?? []) {
      const t = Date.parse(b.t)
      if (t >= session.openMs && t < session.closeMs) bars.push({ t, o: b.o, h: b.h, l: b.l, c: b.c })
    }
    pageToken = data.next_page_token ?? undefined
  } while (pageToken)
  bars.sort((a, b) => a.t - b.t)
  // Only cache a session once its bars are final (SIP delay included) - a warm
  // serverless instance would otherwise reuse a half-day of bars later on.
  if (Date.now() > session.closeMs + 20 * 60_000) barCache.set(key, bars)
  return bars
}

export const clearBarCache = () => barCache.clear()
