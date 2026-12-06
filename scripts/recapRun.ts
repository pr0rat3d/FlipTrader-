// Build (and optionally send) the nightly recap for a session.
//   npx tsx --env-file=.env.local scripts/recapRun.ts --date 2026-12-04 [--send] [--out dir]
// Without --send it stores the recap in daily_recaps and writes the HTML,
// PNGs and CSV to --out (default report_out/recap) for a look, but emails nothing.
import fs from 'fs'
import path from 'path'
import { runRecap } from '../server/recap/index.js'
import { gatherRecap } from '../server/recap/data.js'
import { renderRecap, alertsCsv } from '../server/recap/html.js'

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined }

const main = async () => {
  const date = arg('--date')
  if (!date) throw new Error('--date YYYY-MM-DD required')
  const send = process.argv.includes('--send')
  const t0 = Date.now()
  const r = await runRecap(date, { send })
  console.log(JSON.stringify(r, null, 1), `\n${((Date.now() - t0) / 1000).toFixed(1)}s`)
  const out = arg('--out') ?? 'report_out/recap'
  fs.mkdirSync(out, { recursive: true })
  const d = await gatherRecap(date, { score: false })
  const app = renderRecap(d, 'app')
  const mail = renderRecap(d, 'email')
  fs.writeFileSync(path.join(out, `recap-${date}.html`), app.html)
  fs.writeFileSync(path.join(out, `recap-${date}.csv`), alertsCsv(d))
  for (const i of mail.images) fs.writeFileSync(path.join(out, i.filename), i.png)
  console.log(`wrote ${out}/recap-${date}.html, .csv and ${mail.images.length} PNGs`)
}
main().catch(e => { console.error(e); process.exit(1) })
