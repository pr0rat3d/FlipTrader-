import React, { useMemo, useState } from 'react'
import { HaRsiAlert } from '../types'

// 5-minute candle chart for an HA-RSI alert, with the alert's levels, plus
// an RSI panel (Heikin Ashi RSI solid, regular-candle RSI dashed, 30/70 band).
// Two panels with separate y-scales, never a dual axis. Every horizontal line
// is labeled with its name and price on the right, so no line is identified by
// color alone. Hover shows the bar's time, OHLC and both RSIs.

const W = 640
const PRICE_H = 230
const RSI_H = 80
const GAP = 14
const PAD = { l: 8, r: 96, t: 8, b: 18 }

const C = {
  up: '#22c55e',
  down: '#ef4444',
  grid: '#374151',
  axis: '#9ca3af',
  text: '#e5e7eb',
  entry: '#e5e7eb',
  tp: '#22c55e',
  stop: '#ef4444',
  level: '#9ca3af',
  diag: '#f59e0b',
  rsiHa: '#60a5fa',
  rsiReg: '#9ca3af'
}

interface HLine { y: number; label: string; color: string; dash?: string; width?: number }

const ct = (ms: number) => new Date(ms).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' })

export const HaRsiChart: React.FC<{ alert: HaRsiAlert }> = ({ alert }) => {
  const ch = alert.chart
  const n = ch.t.length
  const [hover, setHover] = useState<number | null>(null)

  const lines = useMemo<HLine[]>(() => {
    const out: HLine[] = [{ y: alert.entry_price, label: 'Entry', color: C.entry, dash: '4 3', width: 1.5 }]
    if (alert.tp1 != null) out.push({ y: alert.tp1, label: 'TP1', color: C.tp, dash: '2 3' })
    if (alert.tp2 != null) out.push({ y: alert.tp2, label: 'TP2', color: C.tp, dash: '2 3' })
    if (alert.tp3 != null) out.push({ y: alert.tp3, label: 'TP3', color: C.tp, dash: '2 3' })
    if (alert.stop != null) out.push({ y: alert.stop, label: 'Stop', color: C.stop, width: 1.5 })
    for (const l of (alert.context?.nearestLevels ?? []) as Array<{ price: number; strength: number; holds: number; tests: number }>) {
      out.push({ y: l.price, label: `S/R ${l.holds}/${l.tests}`, color: C.level, width: l.strength >= 0.6 ? 2 : 1 })
    }
    return out
  }, [alert])

  if (n < 2) return <p className="text-xs text-gray-500">No chart data.</p>

  const lo0 = Math.min(...ch.l), hi0 = Math.max(...ch.h)
  // Keep the levels that fall near the candles; far levels would flatten the chart.
  const span0 = hi0 - lo0
  const shown = lines.filter(l => l.y >= lo0 - span0 * 0.6 && l.y <= hi0 + span0 * 0.6)
  const lo = Math.min(lo0, ...shown.map(l => l.y))
  const hi = Math.max(hi0, ...shown.map(l => l.y))
  const pad = (hi - lo) * 0.04
  const yMin = lo - pad, yMax = hi + pad
  const plotW = W - PAD.l - PAD.r
  const step = plotW / n
  const x = (i: number) => PAD.l + step * (i + 0.5)
  const y = (p: number) => PAD.t + (PRICE_H - PAD.t) * (1 - (p - yMin) / (yMax - yMin))
  const rsiTop = PRICE_H + GAP
  const ry = (v: number) => rsiTop + RSI_H * (1 - v / 100)
  const bodyW = Math.max(2, step * 0.6)

  // Right-edge labels: nudge apart so they don't overlap (min 11px).
  const labels = shown.map(l => ({ ...l, ly: y(l.y) })).sort((a, b) => a.ly - b.ly)
  for (let i = 1; i < labels.length; i++) if (labels[i].ly - labels[i - 1].ly < 11) labels[i].ly = labels[i - 1].ly + 11

  const rsiPath = (vals: number[]) => vals.map((v, i) => (Number.isFinite(v) ? `${i === 0 || !Number.isFinite(vals[i - 1]) ? 'M' : 'L'}${x(i).toFixed(1)},${ry(v).toFixed(1)}` : '')).join('')
  const priceTicks = Array.from({ length: 4 }, (_, k) => yMin + ((yMax - yMin) * (k + 0.5)) / 4)
  const h = hover

  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${PRICE_H + GAP + RSI_H + PAD.b}`} className="w-full" role="img"
        aria-label={`${alert.symbol} 5-minute candles with entry, targets, stop and levels, and RSI panel`}
        onMouseLeave={() => setHover(null)}
        onMouseMove={e => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect()
          const px = ((e.clientX - r.left) / r.width) * W
          const i = Math.floor((px - PAD.l) / step)
          setHover(i >= 0 && i < n ? i : null)
        }}>
        {/* grid */}
        {priceTicks.map(p => <line key={p} x1={PAD.l} x2={PAD.l + plotW} y1={y(p)} y2={y(p)} stroke={C.grid} strokeWidth={0.5} />)}
        {[30, 70].map(v => <line key={v} x1={PAD.l} x2={PAD.l + plotW} y1={ry(v)} y2={ry(v)} stroke={C.axis} strokeWidth={0.75} strokeDasharray="3 3" />)}
        <rect x={PAD.l} y={ry(70)} width={plotW} height={ry(30) - ry(70)} fill="#9ca3af" opacity={0.06} />
        <rect x={PAD.l} y={rsiTop} width={plotW} height={RSI_H} fill="none" stroke={C.grid} strokeWidth={0.5} />

        {/* levels */}
        {shown.map((l, k) => <line key={k} x1={PAD.l} x2={PAD.l + plotW} y1={y(l.y)} y2={y(l.y)} stroke={l.color} strokeWidth={l.width ?? 1} strokeDasharray={l.dash} opacity={0.85} />)}
        {/* diagonal trendlines: drawn back from the last bar using the stored slope */}
        {ch.lines.map((ln, k) => {
          // Start at the line's first anchor (or the chart's left edge), never before it.
          const back = Math.min(n - 1, Math.max(0, ln.startBarsAgo ?? n - 1))
          const v0 = ln.valueAtLastBar - ln.slopePerBar * back
          return <line key={`d${k}`} x1={x(n - 1 - back)} x2={x(n - 1)} y1={y(v0)} y2={y(ln.valueAtLastBar)} stroke={C.diag} strokeWidth={1.25} strokeDasharray={ln.kind === 'two_point' ? '6 3' : undefined} />
        })}

        {/* candles (regular OHLC; hollow = down for a non-color cue) */}
        {ch.t.map((_, i) => {
          const up = ch.c[i] >= ch.o[i]
          const col = up ? C.up : C.down
          const top = y(Math.max(ch.o[i], ch.c[i])), bot = y(Math.min(ch.o[i], ch.c[i]))
          return (
            <g key={i}>
              <line x1={x(i)} x2={x(i)} y1={y(ch.h[i])} y2={y(ch.l[i])} stroke={col} strokeWidth={1} />
              <rect x={x(i) - bodyW / 2} y={top} width={bodyW} height={Math.max(1, bot - top)} fill={up ? col : '#1f2937'} stroke={col} strokeWidth={1} />
            </g>
          )
        })}

        {/* RSI */}
        <path d={rsiPath(ch.rsiReg)} fill="none" stroke={C.rsiReg} strokeWidth={1.25} strokeDasharray="3 2" />
        <path d={rsiPath(ch.rsiHa)} fill="none" stroke={C.rsiHa} strokeWidth={2} />

        {/* right labels */}
        {labels.map((l, k) => (
          <g key={`lb${k}`}>
            <line x1={PAD.l + plotW} x2={PAD.l + plotW + 4} y1={y(l.y)} y2={l.ly} stroke={l.color} strokeWidth={0.75} />
            <text x={PAD.l + plotW + 6} y={l.ly + 3.5} fontSize={10} fill={C.text}>{l.label} {l.y.toFixed(2)}</text>
          </g>
        ))}
        {ch.lines.length > 0 && <text x={PAD.l + plotW / 2} y={PRICE_H + GAP + RSI_H + 13} fontSize={10} fill={C.axis} textAnchor="middle">orange: diagonal trendline (solid 3-touch, dashed 2-point)</text>}
        <text x={PAD.l + plotW + 6} y={ry(70) + 3.5} fontSize={10} fill={C.axis}>70</text>
        <text x={PAD.l + plotW + 6} y={ry(30) + 3.5} fontSize={10} fill={C.axis}>30</text>
        <text x={PAD.l + 2} y={rsiTop + 10} fontSize={10} fill={C.axis}>RSI 5m: HA (solid) · regular (dashed)</text>
        <text x={PAD.l} y={PRICE_H + GAP + RSI_H + 13} fontSize={10} fill={C.axis}>{ct(ch.t[0])}</text>
        <text x={PAD.l + plotW} y={PRICE_H + GAP + RSI_H + 13} fontSize={10} fill={C.axis} textAnchor="end">{ct(ch.t[n - 1])} CT</text>

        {/* hover crosshair */}
        {h !== null && (
          <g pointerEvents="none">
            <line x1={x(h)} x2={x(h)} y1={PAD.t} y2={rsiTop + RSI_H} stroke={C.axis} strokeWidth={0.75} />
            {Number.isFinite(ch.rsiHa[h]) && <circle cx={x(h)} cy={ry(ch.rsiHa[h])} r={4} fill={C.rsiHa} stroke="#1f2937" strokeWidth={2} />}
          </g>
        )}
      </svg>
      {h !== null && (
        <div className="absolute top-1 pointer-events-none bg-gray-900 border border-gray-700 rounded px-2 py-1 text-xs text-gray-200"
          style={{ left: `${Math.min(70, (x(h) / W) * 100)}%` }}>
          <div className="text-gray-400">{ct(ch.t[h])} CT (5m)</div>
          <div>O {ch.o[h].toFixed(2)} H {ch.h[h].toFixed(2)} L {ch.l[h].toFixed(2)} C {ch.c[h].toFixed(2)}</div>
          <div>RSI HA {Number.isFinite(ch.rsiHa[h]) ? ch.rsiHa[h].toFixed(1) : '-'} · regular {Number.isFinite(ch.rsiReg[h]) ? ch.rsiReg[h].toFixed(1) : '-'}</div>
        </div>
      )}
    </div>
  )
}
