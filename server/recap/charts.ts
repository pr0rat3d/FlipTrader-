// Recap charts as PNGs (email clients don't render SVG). Drawn as SVG, then
// rasterised with resvg at 2x. No text inside the images: Vercel functions
// have no system fonts, so every label and number sits in the HTML next to the
// image instead.
import { Resvg } from '@resvg/resvg-js'

const toPng = (svg: string): Buffer => Buffer.from(new Resvg(svg, { fitTo: { mode: 'zoom', value: 2 } }).render().asPng())

export const SPARK = { w: 240, h: 56 }
export const C = {
  up: '#16a34a', down: '#dc2626', ref: '#9ca3af', king: '#d97706', ring: '#2563eb', track: '#e5e7eb'
}

// Intraday 5m closes. Dashed gray = prior close; orange = king node (only
// drawn when inside the day's range, so it never flattens the line).
export const sparklinePng = (closes: number[], prevClose: number | null, king: number | null): Buffer => {
  const { w, h } = SPARK
  const pad = 4
  if (closes.length < 2) return toPng(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#ffffff"/></svg>`)
  const lo0 = Math.min(...closes), hi0 = Math.max(...closes)
  const refs = [prevClose].filter((v): v is number => v !== null && v >= lo0 - (hi0 - lo0) && v <= hi0 + (hi0 - lo0))
  const lo = Math.min(lo0, ...refs), hi = Math.max(hi0, ...refs)
  const span = hi - lo || 1
  const x = (i: number) => pad + (i * (w - 2 * pad)) / (closes.length - 1)
  const y = (v: number) => pad + (h - 2 * pad) * (1 - (v - lo) / span)
  const color = prevClose !== null && closes[closes.length - 1] < prevClose ? C.down : C.up
  const pts = closes.map((c, i) => `${x(i).toFixed(1)},${y(c).toFixed(1)}`).join(' ')
  const hline = (v: number, col: string, dash: string, width: number) => `<line x1="${pad}" x2="${w - pad}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="${col}" stroke-width="${width}" stroke-dasharray="${dash}"/>`
  const parts = [
    `<rect width="${w}" height="${h}" fill="#ffffff"/>`,
    prevClose !== null && refs.length ? hline(prevClose, C.ref, '3 3', 1) : '',
    king !== null && king >= lo0 && king <= hi0 ? hline(king, C.king, '', 1.5) : '',
    `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`
  ]
  return toPng(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${parts.join('')}</svg>`)
}

export const RING = { size: 64, gap: 24 }

// Three hit-rate rings (TP1, TP2, TP3) side by side, each 0-100%. One hue
// for all three: it is one measure at three levels. Values are in the HTML.
export const ringsPng = (fractions: Array<number | null>): Buffer => {
  const { size, gap } = RING
  const r = size / 2 - 6
  const circ = 2 * Math.PI * r
  const w = fractions.length * size + (fractions.length - 1) * gap
  const rings = fractions.map((f, i) => {
    const cx = i * (size + gap) + size / 2, cy = size / 2
    const len = f === null ? 0 : Math.max(0, Math.min(1, f)) * circ
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${C.track}" stroke-width="8"/>` +
      (len > 0 ? `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${C.ring}" stroke-width="8" stroke-linecap="round" stroke-dasharray="${len.toFixed(2)} ${circ.toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"/>` : '')
  })
  return toPng(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${size}"><rect width="${w}" height="${size}" fill="#ffffff"/>${rings.join('')}</svg>`)
}
