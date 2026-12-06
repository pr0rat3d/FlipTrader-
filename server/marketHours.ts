export const isMarketOpen = (): boolean => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
    weekday: 'short'
  }).formatToParts(new Date())

  const weekday = parts.find(p => p.type === 'weekday')?.value
  const hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10)
  const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10)

  if (weekday === 'Sat' || weekday === 'Sun') return false

  const minutesSinceMidnight = hour * 60 + minute
  const marketOpen = 9 * 60 + 30
  const marketClose = 16 * 60

  return minutesSinceMidnight >= marketOpen && minutesSinceMidnight < marketClose
}

// Shared NY-calendar-day key, used by both session VWAP and profit-target expiry so
// there's one timezone implementation instead of two that can drift apart.
export { nyDateKey } from '../shared/time.js'
import { nyDateKey } from '../shared/time.js'

const nyHourMinute = (d: Date): { hour: number; minute: number } => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  }).formatToParts(d)

  const hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10)
  const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10)
  return { hour, minute }
}

// True once the trading session containing entryTime has closed - either entryTime
// was a prior calendar day entirely, or it's today but past today's 4pm ET close.
export const hasSessionClosedSince = (entryTime: Date, now: Date = new Date()): boolean => {
  const entryDay = nyDateKey(entryTime)
  const nowDay = nyDateKey(now)
  if (nowDay !== entryDay) return true

  const { hour, minute } = nyHourMinute(now)
  const minutesSinceMidnight = hour * 60 + minute
  const marketClose = 16 * 60
  return minutesSinceMidnight >= marketClose
}
