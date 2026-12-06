import React, { useEffect, useMemo, useState } from 'react'
import { getSrLevels, getGexProfiles } from '../lib/supabase'
import { GexProfileRow, SrLevel } from '../types'
import { SR, GEX } from '../../server/config'

// Phase 3: nearest graded support/resistance levels above and below the live
// price, e.g. "656.59 · S/R zone · held 4 of 5 · last test 12/2 · flipped 11/24".
// Counts are from 5m tests (server/srEngine); updated nightly after the close.
const SYMBOLS = ['SPY', 'QQQ', 'IWM']
const PER_SIDE = 8

const SOURCE_TAG: Record<string, string> = {
  swing_1w_high: '1w', swing_1w_low: '1w', swing_1d_high: '1d', swing_1d_low: '1d', swing_5m_high: '5m', swing_5m_low: '5m',
  pdh: 'PDH', pdl: 'PDL', pdc: 'PDC', pmh: 'PM', pml: 'PM'
}

const ctMonthDay = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'numeric', day: 'numeric' }) : null

const isHigh = (l: SrLevel) => l.strength != null && l.tests_5m >= SR.highStrengthMinTests && l.strength >= SR.highStrength

// Phase 5 overlay: a level within 0.25 x daily ATR of a top-5 estimated GEX
// strike gets a tag with the strike and sign.
const gexTag = (l: SrLevel, g: GexProfileRow | undefined) => {
  if (!g || g.daily_atr == null) return null
  const tol = GEX.levelOverlayDailyAtr * g.daily_atr
  const n = g.top_nodes.filter(x => Math.abs(x.strike - l.price) <= tol).sort((a, b) => Math.abs(a.strike - l.price) - Math.abs(b.strike - l.price))[0]
  return n ? `GEX ${n.sign > 0 ? '+' : '−'} ${n.strike} (est., ${n.sign > 0 ? 'pin' : 'accel'})` : null
}

const LevelRow: React.FC<{ l: SrLevel; price: number | null; gex?: GexProfileRow }> = ({ l, price, gex }) => {
  const tags = [...new Set(l.sources.map(s => SOURCE_TAG[s]).filter(Boolean))].join(' ')
  const parts = [
    l.price.toFixed(2),
    l.kind === 'whole_dollar' ? 'whole $' : `S/R zone${tags ? ` (${tags})` : ''}`,
    `held ${l.holds_5m} of ${l.tests_5m}`,
    l.last_test_at ? `last test ${ctMonthDay(l.last_test_at)}` : 'untested',
    l.flipped_at ? `flipped ${ctMonthDay(l.flipped_at)}` : null,
    gexTag(l, gex)
  ].filter(Boolean)
  const high = isHigh(l)
  const dist = price != null ? l.price - price : null
  return (
    <div className="flex justify-between text-xs rounded" style={{ padding: '3px 6px', background: high ? 'rgba(250,204,21,0.12)' : 'transparent', border: high ? '1px solid #facc15' : '1px solid transparent' }}
      title={`Zone ${l.zone_low.toFixed(2)}-${l.zone_high.toFixed(2)} · broke ${l.breaks_5m} · fakeout ${l.fakeouts_5m} · strength ${l.strength == null ? '-' : (100 * l.strength).toFixed(0) + '%'}`}>
      <span style={{ color: high ? '#fde68a' : '#d1d5db', fontWeight: high ? 'bold' : 'normal' }}>{parts.join(' · ')}</span>
      {dist != null && <span className="text-gray-500" style={{ marginLeft: 8, flexShrink: 0 }}>{dist >= 0 ? '+' : ''}{dist.toFixed(2)}</span>}
    </div>
  )
}

export const LevelsPanel: React.FC<{ livePrices: Record<string, number | null> }> = ({ livePrices }) => {
  const [symbol, setSymbol] = useState('SPY')
  const [wholeDollars, setWholeDollars] = useState(false)
  const [levels, setLevels] = useState<SrLevel[]>([])
  const [error, setError] = useState<string | null>(null)
  const [gex, setGex] = useState<GexProfileRow[]>([])

  useEffect(() => { getGexProfiles().then(setGex).catch(() => setGex([])) }, [])

  useEffect(() => {
    setError(null)
    getSrLevels(symbol, wholeDollars).then(setLevels).catch(e => setError(e instanceof Error ? e.message : String(e)))
  }, [symbol, wholeDollars])

  const price = livePrices[symbol] ?? null
  const { above, below } = useMemo(() => {
    if (price == null) return { above: [] as SrLevel[], below: [] as SrLevel[] }
    return {
      above: levels.filter(l => l.price > price).slice(0, PER_SIDE).reverse(),
      below: levels.filter(l => l.price <= price).slice(-PER_SIDE).reverse()
    }
  }, [levels, price])

  return (
    <div className="p-3 bg-gray-800 rounded mb-4">
      <div className="flex justify-between items-center mb-2" style={{ flexWrap: 'wrap', gap: 8 }}>
        <h2 className="text-lg font-bold text-white">Key levels</h2>
        <div className="flex items-center" style={{ gap: 6 }}>
          {SYMBOLS.map(s => (
            <button key={s} onClick={() => setSymbol(s)} className={`px-2 py-1 rounded text-xs font-bold ${symbol === s ? 'bg-green-600 text-white' : 'bg-gray-700 text-gray-400'}`}>{s}</button>
          ))}
          <label className="text-xs text-gray-400 flex items-center" style={{ gap: 3 }}>
            <input type="checkbox" checked={wholeDollars} onChange={e => setWholeDollars(e.target.checked)} /> whole $
          </label>
        </div>
      </div>
      {error && <p className="text-xs text-red-400">{error}</p>}
      {price == null && !error && <p className="text-xs text-gray-400">Waiting for a {symbol} price...</p>}
      {price != null && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {above.map(l => <LevelRow key={l.level_key} l={l} price={price} gex={gex.find(g => g.underlying === symbol)} />)}
          <div className="text-xs font-bold text-white text-center" style={{ padding: '3px 0', borderTop: '1px solid #4b5563', borderBottom: '1px solid #4b5563' }}>
            {symbol} {price.toFixed(2)}
          </div>
          {below.map(l => <LevelRow key={l.level_key} l={l} price={price} gex={gex.find(g => g.underlying === symbol)} />)}
        </div>
      )}
      <p className="text-gray-500 mt-2" style={{ fontSize: 10 }}>
        Graded on 5m bars: held = bounced 0.5 daily ATR, broke = 3 closes through. Highlighted: strength ≥ {Math.round(SR.highStrength * 100)}% with ≥ {SR.highStrengthMinTests} tests. Updated nightly{levels[0] ? ` (through ${levels[0].last_session})` : ''}.
      </p>
    </div>
  )
}
