// Time helpers shared by server/ and shared/indicators (no server imports here).

// Shared NY-calendar-day key, used by session VWAP and profit-target expiry so
// there's one timezone implementation instead of two that can drift apart.
export const nyDateKey = (isoOrDate: string | Date): string => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(isoOrDate))

  const year = parts.find(p => p.type === 'year')?.value
  const month = parts.find(p => p.type === 'month')?.value
  const day = parts.find(p => p.type === 'day')?.value
  return `${year}-${month}-${day}`
}
