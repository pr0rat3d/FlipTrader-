// Nightly recap (Phase 6): gather -> count check -> render -> store -> email.
// A count mismatch fails loudly: the row is stored with status
// count_mismatch, a FAILED email goes out instead of the recap, and the job
// returns an error.
import { supabase } from '../supabaseAdmin.js'
import { RECAP } from '../config.js'
import { gatherRecap } from './data.js'
import { RecapData, checkCounts } from './model.js'
export { checkCounts }
import { renderRecap, alertsCsv, renderLevelsEmail } from './html.js'

export class RecapCountError extends Error {}

const recipients = () => (process.env.RECAP_EMAIL_TO ?? '').split(',').map(s => s.trim()).filter(Boolean)

export const sendEmail = async (msg: { subject: string; html: string; attachments?: Array<{ filename: string; content: string; content_type?: string; content_id?: string }> }) => {
  const key = process.env.RESEND_API_KEY
  const to = recipients()
  if (!key || !to.length) return { status: 'not_configured' as const, id: null }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: process.env.RECAP_EMAIL_FROM || RECAP.defaultFrom, to, ...msg })
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`Resend ${res.status}: ${JSON.stringify(body).slice(0, 300)}`)
  return { status: 'sent' as const, id: (body as any).id ?? null }
}

const store = async (row: Record<string, unknown>) => {
  const { error } = await supabase.from('daily_recaps').upsert(row, { onConflict: 'session_date' })
  if (error) throw new Error(`daily_recaps upsert failed: ${error.message}`)
}

// part (2026-12-08):
//   'day'    early recap, about 4:25 PM ET: the day's alerts and results, no
//            tomorrow levels (those need the nightly S/R update + OI snapshot).
//   'levels' about 9:00 PM ET, after the nightly jobs: rebuilds the full recap
//            for the app page and emails only tomorrow's key levels.
//   'full'   one email with everything (the original nightly recap).
export const runRecap = async (date: string, opts: { send?: boolean; score?: boolean; part?: 'day' | 'levels' | 'full' } = {}) => {
  const send = opts.send !== false
  const part = opts.part ?? 'full'
  let d: RecapData
  try { d = await gatherRecap(date, { score: opts.score, part: part === 'day' ? 'day' : 'full' }) } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    await store({ session_date: date, generated_at: new Date().toISOString(), status: 'error', error: msg, email_status: 'skipped' })
    if (send) await sendEmail({ subject: `[FlipTrader] recap FAILED for ${date}`, html: `<p>The recap for ${date} could not be built:</p><pre>${msg.replace(/</g, '&lt;')}</pre>` }).catch(() => null)
    throw e
  }
  const app = renderRecap(d, 'app')
  const mail = renderRecap(d, 'email')
  const bad = checkCounts(d, mail.alertRows)
  if (bad.length) {
    await store({ session_date: date, generated_at: d.generatedAt, status: 'count_mismatch', html: app.html, data: d, counts: d.counts, error: bad.join('; '), email_status: send ? 'failed_count' : 'skipped' })
    if (send) await sendEmail({ subject: `[FlipTrader] recap FAILED for ${date}: alert count mismatch`, html: `<p>The recap left alerts out, so it was not sent:</p><ul>${bad.map(b => `<li>${b}</li>`).join('')}</ul>` }).catch(() => null)
    throw new RecapCountError(`recap count mismatch: ${bad.join('; ')}`)
  }
  let email: { status: string; id: string | null } = { status: 'skipped', id: null }
  let emailError: string | null = null
  if (send) {
    try {
      email = part === 'levels'
        ? await sendEmail({ subject: `FlipTrader key levels · ${d.nextSession ?? 'next session'}`, html: renderLevelsEmail(d) })
        : await sendEmail({
        subject: `FlipTrader recap · ${date} · ${d.alerts.length} alert${d.alerts.length === 1 ? '' : 's'}`,
        html: mail.html,
        attachments: [
          ...mail.images.map(i => ({ filename: i.filename, content: i.png.toString('base64'), content_type: 'image/png', content_id: i.cid })),
          { filename: `fliptrader-alerts-${date}.csv`, content: Buffer.from(alertsCsv(d)).toString('base64'), content_type: 'text/csv' }
        ]
      })
    } catch (e) { email = { status: 'failed', id: null }; emailError = e instanceof Error ? e.message : String(e) }
  }
  await store({ session_date: date, generated_at: d.generatedAt, status: 'ok', html: app.html, data: d, counts: d.counts, email_status: email.status, email_id: email.id, error: emailError })
  if (emailError) throw new Error(`recap stored, email failed: ${emailError}`)
  return { date, part, alerts: d.alerts.length, counts: d.counts, email: email.status, scoring: d.scoring, htmlBytes: app.html.length }
}
