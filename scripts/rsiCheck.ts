// RSI accuracy check vs TradingView (Phase 4). Our RSI must match Pine's rsi()
// (Wilder/RMA, SMA-seeded) within 0.3 on 1m, 3m and 5m.
//   npx tsx --env-file=.env.local scripts/rsiCheck.ts [backtest_in/tv_rsi_values.csv] [--warmup 3]
// CSV columns (header row): symbol,time,timeframe,candles,rsi
//   time      bar OPEN time, New York, "YYYY-MM-DD HH:MM" (as TradingView shows it in ET)
//   timeframe 1, 3 or 5;  candles ha or regular;  rsi the value TradingView shows for that CLOSED bar
// Assumes a regular-session-only chart (TradingView's default for SPY/QQQ/IWM);
// values from a chart with extended hours on will not match.
import fs from 'fs'
import { HA_RSI } from '../server/config.js'
import { getSession, priorSessions, getSessionBars, nyToMs } from '../server/scoring/marketData.js'
import { resampleBars } from '../shared/indicators/atrTradingView.js'
import { heikinAshi } from '../shared/indicators/heikinAshi.js'
import { pineRsi } from '../shared/indicators/pineRsi.js'

const file = process.argv.slice(2).find(a => !a.startsWith('--') && a.endsWith('.csv')) ?? 'backtest_in/tv_rsi_values.csv'
const wi = process.argv.indexOf('--warmup')
const warmup = wi >= 0 ? Number(process.argv[wi + 1]) : HA_RSI.warmupSessions

const main = async () => {
  if (!fs.existsSync(file)) { console.error(`No ${file}. Expected header: symbol,time,timeframe,candles,rsi`); process.exit(1) }
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(l => l.trim())
  const head = lines[0].split(',').map(s => s.trim().toLowerCase())
  const col = (n: string) => { const i = head.indexOf(n); if (i < 0) throw new Error(`missing column ${n}`); return i }
  console.log(`| Symbol | Bar (ET) | TF | Candles | TradingView | Ours | Diff | Pass (< 0.3) |\n|---|---|---|---|---|---|---|---|`)
  let pass = 0, n = 0
  for (const line of lines.slice(1)) {
    const c = line.split(',').map(s => s.trim())
    const symbol = c[col('symbol')].toUpperCase(), time = c[col('time')], tf = Number(c[col('timeframe')]), candles = c[col('candles')].toLowerCase(), tv = Number(c[col('rsi')])
    const [date, hhmm] = time.split(/[ T]/)
    const session = await getSession(date)
    if (!session) { console.log(`| ${symbol} | ${time} | ${tf}m | ${candles} | ${tv} | - | no session | - |`); continue }
    const warm = await priorSessions(date, warmup)
    const bars = (await Promise.all([...warm, session].map(s => getSessionBars(symbol, s)))).flat()
    const series = tf === 1 ? bars : resampleBars(bars, tf)
    const src = candles === 'ha' ? heikinAshi(series.map(b => ({ open: b.o, high: b.h, low: b.l, close: b.c }))).map(h => h.close) : series.map(b => b.c)
    const rsi = pineRsi(src, HA_RSI.rsiLen)
    const t = nyToMs(date, hhmm.slice(0, 5))
    const idx = series.findIndex(b => b.t === t)
    const ours = idx >= 0 ? rsi[idx] : NaN
    const diff = Math.abs(ours - tv)
    n++; if (diff < 0.3) pass++
    console.log(`| ${symbol} | ${time} | ${tf}m | ${candles} | ${tv.toFixed(2)} | ${Number.isFinite(ours) ? ours.toFixed(2) : 'bar not found'} | ${Number.isFinite(diff) ? diff.toFixed(2) : '-'} | ${diff < 0.3 ? 'yes' : 'NO'} |`)
  }
  console.log(`\n${pass}/${n} within 0.3 (warm-up ${warmup} sessions).`)
}
main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
