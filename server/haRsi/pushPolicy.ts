// Which HA-RSI alerts send a phone push (decided 2026-12-06). Pure, so tests
// can import it without database credentials.
import { HA_RSI } from '../config.js'

export const pushEligible = (e: { kind: string; highConfluence: boolean }, onlyHigh: boolean = HA_RSI.pushOnlyHighConfluence) =>
  !onlyHigh || e.kind === 'upgrade' || e.highConfluence
