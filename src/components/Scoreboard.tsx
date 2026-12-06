import React, { useEffect, useState } from 'react'
import { getScoreboard } from '../lib/supabase'
import { ScoreboardRow } from '../types'

// Phase 1 ATR scoreboard: every signal scored the same way (TP 0.5/1/1.5 ATR,
// stop 1 ATR, 30-min window). Every rate shows its counts.

type Period = 'today' | '30d' | 'all'

const sinceFor = (p: Period): Date => {
  if (p === 'all') return new Date('2026-07-01T00:00:00Z')
  if (p === '30d') return new Date(Date.now() - 44 * 86_400_000) // ~30 sessions
  const ny = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  return new Date(`${ny}T00:00:00-05:00`)
}

const label = (r: ScoreboardRow, setupsOnly: boolean): string => {
  if (r.source === 'shadow:div_closed_bar') return 'DIV closed-bar (A5 shadow)'
  if (r.source !== 'day_trade_leg') return `${r.alert_type} (${r.source})`
  if (r.alert_type === 'DIV') return setupsOnly ? 'DIV · first alert of setup (A4)' : 'DIV · every alert (live rule)'
  return ['DIV'].includes(r.alert_type) ? r.alert_type : `${r.alert_type} (retired)`
}

const rate = (k: number, n: number) => (n ? `${((100 * k) / n).toFixed(1)}% (${k}/${n})` : '- (0/0)')
const r3 = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(3)}`

export const Scoreboard: React.FC = () => {
  const [period, setPeriod] = useState<Period>('all')
  const [setupsOnly, setSetupsOnly] = useState(true)
  const [rows, setRows] = useState<ScoreboardRow[]>([])
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setError(null)
    getScoreboard(sinceFor(period), setupsOnly)
      .then(r => setRows([...r].sort((a, b) => Number(b.n) - Number(a.n))))
      .catch(e => setError(e instanceof Error ? e.message : String(e)))
  }, [period, setupsOnly])

  return (
    <div className="p-4">
      <h2 className="text-2xl font-bold text-white mb-2">Scoreboard</h2>
      <p className="text-xs text-gray-400 mb-3">
        ATR(14) on 5m regular candles at the alert · TP1/2/3 = 0.5/1/1.5 ATR · stop 1 ATR · 30-min window · same-bar TP1+stop = loss.
        Flat R: all out at TP1 (+0.5R) or stop (−1R); breakeven win rate 66.7%. Scaled R: thirds at TP1/2/3, stop to breakeven after TP1.
      </p>
      <div className="flex mb-3" style={{ gap: 8, flexWrap: 'wrap' }}>
        {(['today', '30d', 'all'] as Period[]).map(p => (
          <button key={p} onClick={() => setPeriod(p)} className={`px-3 py-1 rounded text-sm font-bold ${period === p ? 'bg-green-600 text-white' : 'bg-gray-700 text-gray-400'}`}>
            {p === 'today' ? 'Today' : p === '30d' ? 'Last 30 sessions' : 'All time'}
          </button>
        ))}
        <label className="text-sm text-gray-300 flex items-center" style={{ gap: 4 }}>
          <input type="checkbox" checked={setupsOnly} onChange={e => setSetupsOnly(e.target.checked)} /> Setups only
        </label>
      </div>
      {error && <p className="text-red-400 text-sm">{error}</p>}
      <div style={{ overflowX: 'auto' }}>
        <table className="text-xs text-gray-200" style={{ borderCollapse: 'collapse', minWidth: 760 }}>
          <thead>
            <tr className="text-gray-400">
              {['Signal', 'n', 'Win % (W/(W+L))', 'TP1', 'TP2', 'TP3', 'No result', 'Avg R flat', 'Avg R scaled', 'Total R flat / scaled', 'BE win % scaled'].map(h => (
                <th key={h} style={{ textAlign: 'left', padding: '4px 8px', borderBottom: '1px solid #374151' }}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(r => {
              const n = Number(r.n)
              const wins = Number(r.wins)
              const decided = wins + Number(r.losses)
              const avgWinScaled = wins ? r.sum_win_r_scaled / wins : NaN
              const avgFlat = n ? r.sum_r_flat / n : 0
              return (
                <tr key={`${r.source}:${r.alert_type}`} style={{ borderBottom: '1px solid #1f2937' }}>
                  <td style={{ padding: '4px 8px', fontWeight: 'bold' }}>{label(r, setupsOnly)}</td>
                  <td style={{ padding: '4px 8px' }}>{n}</td>
                  <td style={{ padding: '4px 8px' }}>{rate(wins, decided)}</td>
                  <td style={{ padding: '4px 8px' }}>{rate(Number(r.tp1), n)}</td>
                  <td style={{ padding: '4px 8px' }}>{rate(Number(r.tp2), n)}</td>
                  <td style={{ padding: '4px 8px' }}>{rate(Number(r.tp3), n)}</td>
                  <td style={{ padding: '4px 8px' }}>{rate(Number(r.no_result), n)}</td>
                  <td style={{ padding: '4px 8px', color: avgFlat >= 0 ? '#4ade80' : '#f87171' }}>{n ? r3(avgFlat) : '-'}</td>
                  <td style={{ padding: '4px 8px' }}>{n ? r3(r.sum_r_scaled / n) : '-'}</td>
                  <td style={{ padding: '4px 8px' }}>{r.sum_r_flat.toFixed(1)} / {r.sum_r_scaled.toFixed(1)}</td>
                  <td style={{ padding: '4px 8px' }}>{Number.isFinite(avgWinScaled) ? `${(100 / (1 + avgWinScaled)).toFixed(1)}%` : '-'}</td>
                </tr>
              )
            })}
            {rows.length === 0 && !error && <tr><td colSpan={11} style={{ padding: 8 }} className="text-gray-400">No scored alerts in this period.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}
