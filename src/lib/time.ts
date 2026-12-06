// All times in the app are shown in Central (user preference, Phase 2).
const CT = 'America/Chicago'

export const ctTime = (iso: string | Date): string =>
  new Date(iso).toLocaleTimeString('en-US', { timeZone: CT, hour: 'numeric', minute: '2-digit' }) + ' CT'

export const ctDateTime = (iso: string | Date): string =>
  new Date(iso).toLocaleString('en-US', { timeZone: CT, month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' CT'
