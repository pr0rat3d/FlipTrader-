import React, { useEffect, useState } from 'react'
import { getGexProfiles, getHaRsiOutcomes, getKingTouches } from '../lib/supabase'
import { AtrOutcome, GexKingTouch, GexProfileRow } from '../types'
import { ctDateTime } from '../lib/time'
import { AtrOutcomeRow } from './AtrOutcomeRow'

// Phase 5: ESTIMATED gamma exposure per strike. Dealer positioning is not
// public: the sign assumes dealers are long calls and short puts (the
// convention GEX sites use). Positive = likely pin/hold, negative = likely
// accelerant/break. Alert only; nothing here feeds execution.

const SYMBOLS = ['SPY', 'QQQ', 'IWM']

const fmtGex = (v: number) => {
  const a = Math.abs(v)
  const s = a >= 1e9 ? `${(a / 1e9).toFixed(2)}B` : `${(a / 1e6).toFixed(0)}M`
  return `${v < 0 ? '−' : '+'}$${s}`
}
const signLabel = (v: number) => (v > 0 ? 'pin/hold' : 'accelerant')
const md = (d: string | null) => (d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : '-')

export const GexPanel: React.FC = () => {
  const [profiles, setProfiles] = useState<GexProfileRow[]>([])
  const [touches, setTouches] = useState<GexKingTouch[]>([])
  const [outcomes, setOutcomes] = useState<Map<string, AtrOutcome>>(new Map())
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    const load = async () => {
      try {
        const [p, t] = await Promise.all([getGexProfiles(), getKingTouches(6)])
        const o = await getHaRsiOutcomes(t.map(x => x.id))
        if (!live) return
        // Show the outcome of the play the sign suggests (fade for +, break for -).
        const m = new Map<string, AtrOutcome>()
        for (const x of t) {
          const hit = o.find(r => r.source_id === x.id && r.source === `gex_king:${x.feed}:${x.expected}`)
          if (hit) m.set(x.id, hit)
        }
        setProfiles(p); setTouches(t); setOutcomes(m)
      } catch (e) { if (live) setError(e instanceof Error ? e.message : String(e)) }
    }
    load()
    const id = setInterval(load, 60_000)
    return () => { live = false; clearInterval(id) }
  }, [])

  const bySym = new Map(profiles.map(p => [p.underlying, p]))
  return (
    <div className="p-3 bg-gray-800 rounded mb-4">
      <h2 className="text-lg font-bold text-white">Estimated GEX <span className="text-xs font-normal text-gray-400">king node and top 5 strikes · estimated from open interest, not real dealer positions</span></h2>
      {error && <p className="text-xs text-red-400">{error}</p>}
      {!error && profiles.length === 0 && <p className="text-sm text-gray-500">No GEX profile yet (built nightly from the OI snapshot).</p>}
      <div className="grid md:grid-cols-3 gap-3 mt-2">
        {SYMBOLS.map(sym => {
          const p = bySym.get(sym)
          if (!p) return null
          return (
            <div key={sym} className="bg-gray-900 rounded px-3 py-2">
              <div className="flex justify-between items-baseline">
                <span className="font-bold text-gray-100">{sym}</span>
                <span className="text-xs text-gray-400">session {md(p.applies_to)} · OI as of {md(p.oi_date)}</span>
              </div>
              {p.king_strike != null && p.king_net_gex != null && (
                <div className="text-sm text-gray-100 mt-1">
                  King {p.king_strike} <span className="text-gray-400">· {fmtGex(p.king_net_gex)} · {signLabel(p.king_net_gex)}</span>
                </div>
              )}
              <table className="w-full text-xs mt-1">
                <tbody>
                  {p.top_nodes.map(n => (
                    <tr key={n.strike} className="border-t border-gray-700">
                      <td className="py-0.5 text-gray-400">#{n.rank}</td>
                      <td className="py-0.5 text-gray-200">{n.strike}</td>
                      <td className="py-0.5 text-right text-gray-300">{fmtGex(n.netGex)}</td>
                      <td className="py-0.5 text-right text-gray-400">{signLabel(n.netGex)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="text-xs text-gray-500 mt-1">Total {fmtGex(p.total_net_gex)} per 1% move · spot {p.spot.toFixed(2)}</div>
            </div>
          )
        })}
      </div>
      {touches.length > 0 && (
        <div className="mt-3">
          <div className="text-xs text-gray-400 mb-1">Recent king node touches (scored on the play the sign suggests)</div>
          {touches.map(t => (
            <div key={t.id} className="border-t border-gray-700 py-1">
              <div className="text-xs text-gray-200">
                {ctDateTime(t.touch_time)} · {t.underlying} {t.king_strike} ({signLabel(t.king_net_gex)}) · from {t.approach === 'from_below' ? 'below' : 'above'} ·{' '}
                {t.expected} → {t.expected_direction === 'bullish' ? 'LONG' : 'SHORT'} ${t.entry_price.toFixed(2)} · {t.feed === 'iex' ? 'live (IEX)' : 'official (SIP)'}
              </div>
              <AtrOutcomeRow outcome={outcomes.get(t.id)} />
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
