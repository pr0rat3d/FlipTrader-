// Take the open-interest snapshot by hand (same code as the nightly cron).
//   npx tsx --env-file=.env.local scripts/oiSnapshot.ts
import { takeOiSnapshot } from '../server/scoring/oiSnapshot.js'

takeOiSnapshot()
  .then(s => console.log(JSON.stringify(s, null, 2)))
  .catch(e => { console.error(e); process.exit(1) })
