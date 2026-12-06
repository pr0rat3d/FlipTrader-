import React, { useEffect, useState } from 'react'
import { getRecentAtrOutcomes } from '../lib/supabase'
import { AtrOutcome } from '../types'
import { AtrOutcomeRow } from './AtrOutcomeRow'
import { ctDateTime } from '../lib/time'

const TYPES = ['', 'DIV', 'div_closed_bar', 'DTTF', 'STTF', 'TTTF', 'IV', 'ORB', 'PBC']

// Recent alert legs with their Phase 1 ATR outcome. Setups only by default
// (repeat alerts of the same type/symbol/direction within 15 min collapsed).
export const AlertHistory: React.FC = () => {
  const [rows, setRows] = useState<AtrOutcome[]>([])
  const [loading, setLoading] = useState(true)
  const [alertType, setAlertType] = useState('')
  const [setupsOnly, setSetupsOnly] = useState(true)

  useEffect(() => {
    setLoading(true)
    getRecentAtrOutcomes({ alertType: alertType || undefined, setupsOnly, limit: 200 })
      .then(setRows)
      .catch(e => console.error('Error loading alert history:', e))
      .finally(() => setLoading(false))
  }, [alertType, setupsOnly])

  return (
    <div className="p-4">
      <h2 className="text-2xl font-bold text-white mb-4">Alert History</h2>
      <div className="flex mb-4" style={{ gap: 8, flexWrap: 'wrap' }}>
        <select value={alertType} onChange={e => setAlertType(e.target.value)} className="bg-gray-800 text-white rounded px-2 py-1 text-sm">
          {TYPES.map(t => <option key={t} value={t}>{t === '' ? 'All types' : t === 'div_closed_bar' ? 'DIV closed-bar (shadow)' : t}</option>)}
        </select>
        <label className="text-sm text-gray-300 flex items-center" style={{ gap: 4 }}>
          <input type="checkbox" checked={setupsOnly} onChange={e => setSetupsOnly(e.target.checked)} /> Setups only
        </label>
      </div>
      {loading && <p className="text-gray-400">Loading...</p>}
      {!loading && rows.length === 0 && <p className="text-gray-400">No scored alerts.</p>}
      <div className="space-y-2">
        {rows.map(r => (
          <div key={`${r.source}:${r.source_id}`} className="p-3 bg-gray-800 rounded">
            <div className="flex justify-between items-center">
              <span className="font-bold text-white">{r.symbol} <span className="text-gray-400 text-sm">{r.alert_type}{r.source.startsWith('shadow:') ? ' (shadow)' : ''}</span></span>
              <span className={`text-sm ${r.direction === 'bullish' ? 'text-green-400' : 'text-red-400'}`}>
                {r.direction === 'bullish' ? '↑' : '↓'} ${Number(r.entry_price).toFixed(2)}
              </span>
            </div>
            <p className="text-xs text-gray-400">{ctDateTime(r.alert_time)}</p>
            <AtrOutcomeRow outcome={r} />
          </div>
        ))}
      </div>
    </div>
  )
}
