import React from 'react'
import { AtrOutcome } from '../types'

const OUTCOME_COLOR: Record<string, string> = { win: '#4ade80', loss: '#f87171', no_result: '#9ca3af' }

const fmtR = (v: number | null) => (v == null ? '-' : `${v >= 0 ? '+' : ''}${Number(v).toFixed(2)}R`)

// One leg's Phase 1 ATR outcome (TP 0.5/1/1.5 ATR, stop 1 ATR, 30 min). Scored
// once the window is over (+ ~16 min data delay), so new alerts show "pending".
export const AtrOutcomeRow: React.FC<{ outcome?: AtrOutcome }> = ({ outcome }) => {
  if (!outcome) return <p className="text-xs text-gray-500 mt-1">ATR outcome: pending (scored ~45 min after the alert)</p>
  if (outcome.scoring_status !== 'scored') return <p className="text-xs text-gray-500 mt-1">ATR outcome: not scored ({outcome.scoring_status})</p>
  const color = OUTCOME_COLOR[outcome.outcome ?? 'no_result']
  return (
    <div className="text-xs mt-1" style={{ color: '#d1d5db' }}>
      <span style={{ color, fontWeight: 'bold' }}>
        {outcome.outcome === 'win' ? `WIN · TP${outcome.max_tp_reached}` : outcome.outcome === 'loss' ? `LOSS${outcome.same_bar_tie ? ' (same-bar tie)' : ''}` : `NO RESULT${outcome.no_result_reason === 'session_close' ? ' (close)' : ''}`}
      </span>
      {' · '}{fmtR(outcome.r_multiple_flat)} flat / {fmtR(outcome.r_multiple_scaled)} scaled
      {outcome.tp1_price != null && (
        <span className="text-gray-500">
          {' · '}TP {Number(outcome.tp1_price).toFixed(2)}/{Number(outcome.tp2_price).toFixed(2)}/{Number(outcome.tp3_price).toFixed(2)} · stop {Number(outcome.stop_price).toFixed(2)}
        </span>
      )}
    </div>
  )
}
