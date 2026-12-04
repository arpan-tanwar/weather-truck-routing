export function formatDuration(seconds: number): string {
  const minutes = Math.round(seconds / 60)
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  if (h === 0) return `${m} min`
  return `${h}h ${String(m).padStart(2, '0')}m`
}

export function formatMiles(miles: number, digits = 0): string {
  return `${miles.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })} mi`
}

export function formatWeight(lb: number): string {
  return `${Math.round(lb).toLocaleString('en-US')} lb`
}

const clock = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' })
const dayClock = new Intl.DateTimeFormat('en-US', {
  weekday: 'short',
  hour: 'numeric',
  minute: '2-digit',
})
const tzName = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })

export function formatClock(iso: string | number | Date): string {
  return clock.format(new Date(iso))
}

/** "Fri 3:40 PM" – weekday makes multi-day trips unambiguous. */
export function formatDayClock(iso: string | number | Date): string {
  return dayClock.format(new Date(iso))
}

export function localTimeZoneLabel(at: Date = new Date()): string {
  return tzName.formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? ''
}

/** Value for <input type="datetime-local"> in the browser's zone. */
export function toDateTimeLocal(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(
    d.getMinutes(),
  )}`
}

/** Next full hour from ``now`` (default departure). */
export function nextHour(now: Date = new Date()): Date {
  const d = new Date(now)
  d.setMinutes(0, 0, 0)
  d.setHours(d.getHours() + 1)
  return d
}

export function formatRate(value: number | null | undefined, unit: string, digits = 2): string {
  if (value === null || value === undefined) return '—'
  return `${value.toFixed(digits)} ${unit}`
}
