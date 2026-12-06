import React, { useEffect, useState } from 'react'
import { getHaRsiAlerts, getHaRsiFactorStats, getHaRsiOutcomes } from '../lib/supabase'
import { AtrOutcome, HaRsiAlert, HaRsiFactorStat } from '../types'
import { ctDateTime } from '../lib/time'
import { HaRsiChart } from './HaRsiChart'
import { AtrOutcomeRow } from './AtrOutcomeRow'

// Phase 4: HA-RSI TTF alert cards (copy of the Koala TTF bot). Alert-only:
// nothing here feeds execution. Stats are the official SIP record of the
// alert variant (closed bars, Heikin Ashi), entries only; every rate has its n.

const pct = (k: number, n: number) => (n ? `${Math.round((k / n) * 100)}%` : '-')
const avgR = (s: number, n: number) => (n ? `${s / n >= 0 ? '+' : ''}${(s / n).toFixed(2)}R` : '-')

const FACTORS: Array<{ key: string; label: string; field: keyof HaRsiAlert; koala: boolean }> = [
  { key: 'divergence', label: 'RSI divergence', field: 'f_divergence', koala: true },
  { key: 'horizontal', label: 'At an S/R level', field: 'f_horizontal', koala: true },
  { key: 'whole_dollar', label: 'Whole-dollar hold/rejection', field: 'f_whole_dollar', koala: true },
  { key: 'gex', label: 'GEX level (estimated)', field: 'f_gex', koala: true },
  { key: 'ha_flip', label: 'Heikin Ashi colour flip', field: 'f_ha_flip', koala: true },
  { key: 'diagonal', label: 'Diagonal trendline', field: 'f_diagonal', koala: false }
]

const RsiTile: React.FC<{ tf: string; ha: number | null; reg: number | null; dir: string }> = ({ tf, ha, reg, dir }) => {
  const hot = ha != null && (dir === 'bullish' ? ha < 30 : ha > 70)
  return (
    <div className="bg-gray-900 rounded px-3 py-2 flex-1 min-w-0">
      <div className="text-xs text-gray-400">RSI {tf}</div>
      <div className="text-xl font-semibold text-gray-100">{ha != null ? ha.toFixed(1) : '-'}</div>
      <div className="text-xs text-gray-500">{hot ? (dir === 'bullish' ? '▼ below 30' : '▲ above 70') : 'in range'} · reg {reg != null ? reg.toFixed(1) : '-'}</div>
    </div>
  )
}

const statFor = (stats: HaRsiFactorStat[], factor: string) => stats.find(s => s.factor === factor && s.present)

const HaRsiCard: React.FC<{ a: HaRsiAlert; stats: HaRsiFactorStat[]; outcome?: AtrOutcome }> = ({ a, stats, outcome }) => {
  const all = statFor(stats, 'all')
  const opt = a.option as any
  const long = a.direction === 'bullish'
  return (
    <div className="bg-gray-800 rounded-lg p-4 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <span className="text-lg font-bold text-gray-100">{a.symbol}</span>
          <span className={`ml-2 text-sm font-semibold ${long ? 'text-green-400' : 'text-red-400'}`}>{long ? '▲ LONG (oversold)' : '▼ SHORT (overbought)'}</span>
          {a.kind === 'upgrade' && <span className="ml-2 text-xs bg-yellow-600 text-gray-900 rounded px-1.5 py-0.5">UPGRADED</span>}
          <span className={`ml-2 text-xs rounded px-1.5 py-0.5 ${a.high_confluence ? 'bg-blue-600 text-white' : 'bg-gray-700 text-gray-300'}`}>
            Confluence {a.koala_score}/5{a.high_confluence ? ' · HIGH' : ''}
          </span>
          {a.grok_high && <span className="ml-2 text-xs bg-gray-700 text-gray-300 rounded px-1.5 py-0.5">div + trendline</span>}
        </div>
        <div className="text-xs text-gray-400">
          {ctDateTime(a.alert_time)} · ${a.entry_price.toFixed(2)} · {a.feed === 'iex' ? 'live (IEX)' : 'official (SIP)'}
        </div>
      </div>

      <HaRsiChart alert={a} />

      <div className="flex gap-2">
        <RsiTile tf="1m" ha={a.rsi_ha_1m} reg={a.rsi_reg_1m} dir={a.direction} />
        <RsiTile tf="3m" ha={a.rsi_ha_3m} reg={a.rsi_reg_3m} dir={a.direction} />
        <RsiTile tf="5m" ha={a.rsi_ha_5m} reg={a.rsi_reg_5m} dir={a.direction} />
      </div>

      <div className="grid md:grid-cols-2 gap-3">
        <div>
          <div className="text-xs text-gray-400 mb-1">Confluence · all-time win % / avg R (flat) when present</div>
          <table className="w-full text-xs">
            <tbody>
              {FACTORS.map(f => {
                const on = Boolean(a[f.field])
                const s = statFor(stats, f.key)
                return (
                  <tr key={f.key} className="border-t border-gray-700">
                    <td className="py-1 pr-2 text-gray-200">{on ? '✔' : '✘'} {f.label}{!f.koala && <span className="text-gray-500"> (not in score)</span>}</td>
                    <td className="py-1 text-right text-gray-300 whitespace-nowrap">{s ? `${pct(s.wins, s.n)} · ${avgR(s.sum_r_flat, s.n)} · n=${s.n}` : 'n=0'}</td>
                  </tr>
                )
              })}
              {all && (
                <tr className="border-t border-gray-700">
                  <td className="py-1 pr-2 text-gray-400">All alerts</td>
                  <td className="py-1 text-right text-gray-400 whitespace-nowrap">{pct(all.wins, all.n)} · {avgR(all.sum_r_flat, all.n)} · n={all.n}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="space-y-2">
          <div>
            <div className="text-xs text-gray-400 mb-1">Targets (5m ATR {a.atr_5m != null ? a.atr_5m.toFixed(2) : '-'}) · all-time hit rate</div>
            <table className="w-full text-xs">
              <tbody>
                {([['TP1', a.tp1, all?.tp1], ['TP2', a.tp2, all?.tp2], ['TP3', a.tp3, all?.tp3], ['Stop', a.stop, all?.losses]] as const).map(([k, v, hits]) => (
                  <tr key={k} className="border-t border-gray-700">
                    <td className="py-1 text-gray-200">{k}</td>
                    <td className="py-1 text-gray-200">{v != null ? v.toFixed(2) : '-'}</td>
                    <td className="py-1 text-right text-gray-300">{all ? `${pct(hits ?? 0, all.n)} (${hits ?? 0}/${all.n})` : 'n=0'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="text-xs text-gray-300">
            <div className="text-gray-400">Suggested contract (alert only, not traded)</div>
            {opt ? (
              <>
                <div className="font-mono text-gray-100">{opt.contract}</div>
                <div>
                  {opt.bid != null ? `bid ${opt.bid} / ask ${opt.ask} · ` : ''}{opt.entry != null ? `${opt.priceSource === 'trade_bar' ? 'last trade' : 'mid'} ${Number(opt.entry).toFixed(2)}` : 'no price'}
                  {opt.iv != null ? ` · IV ${(opt.iv * 100).toFixed(0)}%` : ''}{opt.volume != null ? ` · vol ${opt.volume}` : ''}{opt.openInterest != null ? ` · OI ${opt.openInterest}` : ''}
                </div>
                {opt.sim && <div className="text-gray-400">Black-Scholes est.: TP1 {opt.sim.tp1.toFixed(2)} · TP2 {opt.sim.tp2.toFixed(2)} · TP3 {opt.sim.tp3.toFixed(2)} · stop {opt.sim.stop.toFixed(2)}</div>}
                {opt.note && <div className="text-gray-500">{opt.note}</div>}
              </>
            ) : <div className="text-gray-500">none</div>}
          </div>
        </div>
      </div>

      {a.sr_stale && <p className="text-xs text-yellow-500">S/R levels unavailable for this alert (level factors scored false).</p>}
      <AtrOutcomeRow outcome={outcome} />
    </div>
  )
}

export const HaRsiPanel: React.FC = () => {
  const [alerts, setAlerts] = useState<HaRsiAlert[]>([])
  const [stats, setStats] = useState<HaRsiFactorStat[]>([])
  const [outcomes, setOutcomes] = useState<Map<string, AtrOutcome>>(new Map())
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    const load = async () => {
      try {
        const [a, s] = await Promise.all([getHaRsiAlerts(6), getHaRsiFactorStats()])
        const o = await getHaRsiOutcomes(a.map(x => x.id))
        if (!live) return
        setAlerts(a); setStats(s); setOutcomes(new Map(o.map(x => [x.source_id, x])))
      } catch (e) { if (live) setError(e instanceof Error ? e.message : String(e)) }
    }
    load()
    const id = setInterval(load, 60_000)
    return () => { live = false; clearInterval(id) }
  }, [])

  return (
    <div className="space-y-3">
      <h2 className="text-lg font-semibold text-gray-100">HA-RSI TTF <span className="text-xs font-normal text-gray-400">alert only · 1m/3m/5m RSI all &lt; 30 or &gt; 70 on closed Heikin Ashi bars · phone push: upgrades and high confluence only</span></h2>
      {error && <p className="text-xs text-red-400">{error}</p>}
      {!error && alerts.length === 0 && <p className="text-sm text-gray-500">No HA-RSI alerts yet.</p>}
      {alerts.map(a => <HaRsiCard key={a.id} a={a} stats={stats} outcome={outcomes.get(a.id)} />)}
    </div>
  )
}
