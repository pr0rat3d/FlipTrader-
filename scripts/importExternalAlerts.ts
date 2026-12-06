// Import an external alert CSV (first user: the Grok scan) into
// external_alerts and score every row with the Phase 1 ATR scorer.
//
//   npx tsx --env-file=.env.local scripts/importExternalAlerts.ts --file path.csv
//       [--mapping scripts/config/externalAlertMapping.grok.json] [--dry-run]
//
// --dry-run parses and scores (read-only Alpaca data) without writing to the
// DB. Rows that fail to parse are listed with their line number and reason
// and are never imported. Scoring uses OUR ATR (5m regular, Alpaca SIP); the
// file's own ATR is stored and compared, not used.
import { readFileSync } from 'fs'
import { supabase } from '../server/supabaseAdmin.js'
import { evaluateAlert, outcomeRow, AlertToScore } from '../server/scoring/scoreRunner.js'
import { markSetupStarts, Direction } from '../server/scoring/atrScorer.js'
import { groupStats, statsTable, ScoredRow } from '../server/scoring/report.js'
import { nyToMs } from '../server/scoring/marketData.js'

interface Mapping {
  source: string
  timeColumn: string
  timeZone: string
  symbolColumn: string
  priceColumn: string
  conditionColumn?: string
  direction: { column: string; bullish: string[]; bearish: string[] }
  atrColumn?: string
  rsiColumns?: Record<string, string>
  confluenceColumns?: string[]
  truthy?: string[]
}

const arg = (n: string) => { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : undefined }
const file = arg('--file')
const mappingFile = arg('--mapping') ?? 'scripts/config/externalAlertMapping.grok.json'
const dryRun = process.argv.includes('--dry-run')

// RFC 4180-ish: quoted fields, doubled quotes, commas/newlines inside quotes.
export const parseCsv = (text: string): string[][] => {
  const rows: string[][] = []
  let row: string[] = []
  let f = ''
  let q = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { f += '"'; i++ } else if (ch === '"') q = false
      else f += ch
    } else if (ch === '"') q = true
    else if (ch === ',') { row.push(f); f = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(f); rows.push(row); row = []; f = ''
    } else f += ch
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row) }
  return rows
}

// ISO with offset/Z, "YYYY-MM-DD HH:MM[:SS]" or "M/D/YYYY h:MM[:SS] [AM|PM]"
// (the last two in New York time; only America/New_York is supported).
const parseTime = (raw: string, tz: string): number => {
  const s = raw.trim()
  if (/^\d{4}-\d{2}-\d{2}T.*([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) {
    const t = Date.parse(s)
    if (Number.isFinite(t)) return t
  }
  if (tz !== 'America/New_York') throw new Error(`only America/New_York is supported for local times, got ${tz}`)
  let m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (m) return nyToMs(m[1], `${m[2].padStart(2, '0')}:${m[3]}`) + Number(m[4] ?? 0) * 1000
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?$/)
  if (m) {
    let h = Number(m[4])
    if (m[7]) { const pm = m[7].toLowerCase() === 'pm'; if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12 }
    return nyToMs(`${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`, `${String(h).padStart(2, '0')}:${m[5]}`) + Number(m[6] ?? 0) * 1000
  }
  throw new Error(`unrecognized time "${raw}"`)
}

const main = async () => {
  if (!file) throw new Error('--file is required')
  const map: Mapping = JSON.parse(readFileSync(mappingFile, 'utf8'))
  const truthy = (map.truthy ?? ['1', 'true', 'yes', 'y', 'x']).map(s => s.toLowerCase())
  const table = parseCsv(readFileSync(file, 'utf8')).filter(r => r.some(c => c.trim() !== '') && !r[0].trim().startsWith('#'))
  const header = table[0].map(h => h.trim().toLowerCase())
  const col = (name: string | undefined) => (name === undefined ? -1 : header.indexOf(name.toLowerCase()))

  const required = { time: map.timeColumn, symbol: map.symbolColumn, price: map.priceColumn, direction: map.direction.column }
  const missing = Object.entries(required).filter(([, c]) => col(c) < 0)
  if (missing.length) throw new Error(`CSV header lacks mapped column(s): ${missing.map(([k, c]) => `${k} -> "${c}"`).join(', ')}. Header: ${header.join(', ')}`)

  const parsed: Array<{ line: number; alert: AlertToScore; row: any }> = []
  const failures: Array<{ line: number; reason: string; raw: string }> = []

  table.slice(1).forEach((cells, k) => {
    const line = k + 2
    const get = (c: string | undefined) => { const i = col(c); return i >= 0 ? (cells[i] ?? '').trim() : '' }
    try {
      const alertMs = parseTime(get(map.timeColumn), map.timeZone)
      const symbol = get(map.symbolColumn).toUpperCase().replace(/^\$/, '')
      if (!/^[A-Z.]{1,6}$/.test(symbol)) throw new Error(`bad symbol "${get(map.symbolColumn)}"`)
      const price = Number(get(map.priceColumn).replace(/[$,]/g, ''))
      if (!(price > 0)) throw new Error(`bad price "${get(map.priceColumn)}"`)
      const dirText = get(map.direction.column).toLowerCase()
      const bull = map.direction.bullish.some(w => dirText.includes(w.toLowerCase()))
      const bear = map.direction.bearish.some(w => dirText.includes(w.toLowerCase()))
      if (bull === bear) throw new Error(`can't tell direction from "${get(map.direction.column)}"`)
      const direction: Direction = bull ? 'bullish' : 'bearish'
      const atrRaw = get(map.atrColumn)
      const atrExternal = atrRaw === '' ? null : Number(atrRaw)
      if (atrExternal !== null && !(atrExternal > 0)) throw new Error(`bad ATR "${atrRaw}"`)
      const rsi = Object.fromEntries(Object.entries(map.rsiColumns ?? {}).map(([tf, c]) => [tf, get(c) === '' ? null : Number(get(c))]))
      if (Object.values(rsi).some(v => v !== null && !Number.isFinite(v))) throw new Error(`bad RSI value in ${JSON.stringify(rsi)}`)
      const confluence = Object.fromEntries((map.confluenceColumns ?? []).filter(c => col(c) >= 0).map(c => [c, truthy.includes(get(c).toLowerCase())]))
      const raw = Object.fromEntries(header.map((h, i) => [h, cells[i] ?? '']))
      parsed.push({
        line,
        alert: { symbol, direction, entry: price, alertMs },
        row: { source: map.source, alert_time: new Date(alertMs).toISOString(), symbol, direction, condition: get(map.conditionColumn) || null, price, atr_external: atrExternal, rsi, confluence, raw, import_file: file }
      })
    } catch (e) {
      failures.push({ line, reason: (e as Error).message, raw: cells.join(',') })
    }
  })

  console.log(`${file}: ${table.length - 1} rows, ${parsed.length} parsed, ${failures.length} failed${dryRun ? ' (dry run: nothing written)' : ''}`)
  for (const f of failures) console.log(`  line ${f.line}: ${f.reason}   [${f.raw}]`)

  // Insert (idempotent on source+symbol+time+direction) to get ids.
  const ids = new Map<number, string>()
  if (!dryRun && parsed.length) {
    for (let i = 0; i < parsed.length; i += 500) {
      const chunk = parsed.slice(i, i + 500)
      const { data, error } = await supabase.from('external_alerts').upsert(chunk.map(p => p.row), { onConflict: 'source,symbol,alert_time,direction' }).select('id, symbol, alert_time, direction')
      if (error) throw error
      for (const p of chunk) {
        const hit = data!.find(d => d.symbol === p.row.symbol && d.direction === p.row.direction && Date.parse(d.alert_time) === Date.parse(p.row.alert_time))
        if (hit) ids.set(p.line, hit.id)
      }
    }
  }

  const starts = markSetupStarts(parsed.map(p => ({ t: p.alert.alertMs, key: `${p.alert.symbol}|${p.alert.direction}`, p })))
  const scored: ScoredRow[] = []
  const outRows: any[] = []
  const statuses: Record<string, number> = {}
  const atrRatios: number[] = []
  for (const [k, isStart] of starts) {
    const p = k.p
    const ev = await evaluateAlert(p.alert)
    statuses[ev.status] = (statuses[ev.status] ?? 0) + 1
    if (ev.status === 'not_ready') continue
    if (ev.atr && p.row.atr_external) atrRatios.push(p.row.atr_external / ev.atr)
    if (!dryRun) outRows.push(outcomeRow({ source: map.source, source_id: ids.get(p.line)!, alert_id: null, alert_type: map.source, is_setup_start: isStart }, p.alert, ev))
    if (ev.result && isStart) {
      const r = ev.result
      scored.push({ group: `${map.source} ${p.alert.symbol}`, outcome: r.outcome, noResultReason: r.noResultReason, maxTp: r.maxTpReached, rFlat: r.rFlat, rScaled: r.rScaled, tie: r.sameBarTie })
    }
  }
  if (!dryRun && outRows.length) {
    const { error } = await supabase.from('atr_outcomes').upsert(outRows, { onConflict: 'source,source_id' })
    if (error) throw error
  }

  console.log('\nScoring status:', statuses)
  if (atrRatios.length) {
    const sorted = [...atrRatios].sort((a, b) => a - b)
    console.log(`Their ATR / our ATR: median ${sorted[Math.floor(sorted.length / 2)].toFixed(2)} (n=${sorted.length})`)
  }
  console.log('\nSetups (n counts setups, same symbol+direction within 15 min collapsed):\n')
  console.log(statsTable([...groupStats(scored), ...groupStats(scored.map(s => ({ ...s, group: `${map.source} (all)` })))], 'Source'))
}

main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
