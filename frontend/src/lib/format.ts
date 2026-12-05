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
const dayClockZone = new Intl.DateTimeFormat('en-US', {
  weekday: 'short',
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'short',
})
const tzName = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' })

export function formatClock(iso: string | number | Date): string {
  return clock.format(new Date(iso))
}

/** "3:00–4:00 AM EST": an hour-long window ending at ``end``, in the browser's zone. */
export function formatHourWindow(end: string | number | Date): string {
  const stop = new Date(end)
  const start = new Date(stop.getTime() - 3_600_000)
  const [from, to] = [formatClock(start), formatClock(stop)]
  // "3:00–4:00 AM", but "11:00 AM–12:00 PM" when the window crosses noon or midnight.
  const sameHalf = from.slice(-2) === to.slice(-2)
  return `${sameHalf ? from.slice(0, -3) : from}–${to} ${localTimeZoneLabel(stop)}`
}

/** "Fri 3:40 PM" – weekday makes multi-day trips unambiguous. */
export function formatDayClock(iso: string | number | Date): string {
  return dayClock.format(new Date(iso))
}

/**
 * "Fri 3:40 PM CST": all times are shown in the browser's time zone, labelled
 * with that zone's abbreviation for the date (so a trip across a DST change
 * shows CST/CDT correctly).
 */
export function formatDayClockZone(iso: string | number | Date): string {
  return dayClockZone.format(new Date(iso))
}

/** The browser zone's abbreviation at a moment ("CST", "GMT+5:30"); now if unset/invalid. */
export function localTimeZoneLabel(at?: Date | string): string {
  let when = at === undefined ? new Date() : new Date(at)
  if (Number.isNaN(when.getTime())) when = new Date()
  return tzName.formatToParts(when).find((p) => p.type === 'timeZoneName')?.value ?? ''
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
