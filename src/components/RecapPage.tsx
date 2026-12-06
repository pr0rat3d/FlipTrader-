import React, { useEffect, useState } from 'react'
import { getRecapHtml, getRecapList } from '../lib/supabase'

// Phase 6: the nightly recap, the same HTML the email carries (images
// embedded). Built by nightly-snapshots?job=recap after the close.
export const RecapPage: React.FC = () => {
  const [list, setList] = useState<Array<{ session_date: string; status: string; email_status: string | null; error: string | null }>>([])
  const [date, setDate] = useState<string | null>(null)
  const [html, setHtml] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    getRecapList().then(l => { setList(l); if (l.length) setDate(l[0].session_date) }).catch(e => setError(e instanceof Error ? e.message : String(e)))
  }, [])
  useEffect(() => {
    if (!date) return
    setHtml(null)
    getRecapHtml(date).then(setHtml).catch(e => setError(e instanceof Error ? e.message : String(e)))
  }, [date])

  const cur = list.find(r => r.session_date === date)
  return (
    <div className="p-3">
      <div className="flex items-center mb-2" style={{ gap: 8, flexWrap: 'wrap' }}>
        <h2 className="text-lg font-bold text-white">Nightly recap</h2>
        {list.length > 0 && (
          <select value={date ?? ''} onChange={e => setDate(e.target.value)} className="bg-gray-800 text-white text-sm rounded" style={{ padding: '4px 6px' }}>
            {list.map(r => <option key={r.session_date} value={r.session_date}>{r.session_date}{r.status !== 'ok' ? ` (${r.status})` : ''}</option>)}
          </select>
        )}
        {cur && <span className="text-xs text-gray-400">email: {cur.email_status ?? '-'}</span>}
      </div>
      {error && <p className="text-xs text-red-400">{error}</p>}
      {!error && list.length === 0 && <p className="text-sm text-gray-500">No recaps yet. The first one is built after the next session closes.</p>}
      {cur && cur.status !== 'ok' && <p className="text-xs text-red-400">This recap failed: {cur.error}</p>}
      {html && <iframe title={`Recap ${date}`} srcDoc={html} sandbox="" className="w-full rounded" style={{ height: '80vh', border: 0, background: '#ffffff' }} />}
    </div>
  )
}
