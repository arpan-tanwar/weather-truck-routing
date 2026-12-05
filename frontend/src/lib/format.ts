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

type Zone = string | null | undefined

const formatters = new Map<string, Intl.DateTimeFormat>()

/**
 * A cached formatter for ``zone`` (an IANA name such as "America/Denver"), or
 * for the browser's zone when ``zone`` is missing or unknown to this browser.
 */
function formatter(options: Intl.DateTimeFormatOptions, zone: Zone): Intl.DateTimeFormat {
  const key = `${JSON.stringify(options)}|${zone ?? ''}`
  let f = formatters.get(key)
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { ...options, timeZone: zone ?? undefined })
    } catch {
      f = new Intl.DateTimeFormat('en-US', options) // RangeError: unknown zone
    }
    formatters.set(key, f)
  }
  return f
}

const CLOCK = { hour: 'numeric', minute: '2-digit' } as const
const DAY_CLOCK_ZONE = { weekday: 'short', ...CLOCK, timeZoneName: 'short' } as const
const ZONE_NAME = { timeZoneName: 'short' } as const

export function formatClock(iso: string | number | Date, zone?: Zone): string {
  return formatter(CLOCK, zone).format(new Date(iso))
}

/** "3:00–4:00 AM MST": the hour-long window ending at ``end``, in ``zone`` (default: browser's). */
export function formatHourWindow(end: string | number | Date, zone?: Zone): string {
  const stop = new Date(end)
  const start = new Date(stop.getTime() - 3_600_000)
  const [from, to] = [formatClock(start, zone), formatClock(stop, zone)]
  // "3:00–4:00 AM", but "11:00 AM–12:00 PM" when the window crosses noon or midnight.
  const sameHalf = from.slice(-2) === to.slice(-2)
  return `${sameHalf ? from.slice(0, -3) : from}–${to} ${timeZoneLabel(stop, zone)}`
}

/**
 * "Fri 3:40 PM MST": the moment in ``zone`` (a place's own zone, so a Denver
 * ETA reads in Mountain time), or in the browser's zone when ``zone`` is
 * unset. The abbreviation is the one in force on that date (MST vs MDT).
 */
export function formatDayClockZone(iso: string | number | Date, zone?: Zone): string {
  return formatter(DAY_CLOCK_ZONE, zone).format(new Date(iso))
}

/** A zone's abbreviation at a moment ("CST", "GMT+5:30"); browser zone and now by default. */
export function timeZoneLabel(at?: Date | string, zone?: Zone): string {
  let when = at === undefined ? new Date() : new Date(at)
  if (Number.isNaN(when.getTime())) when = new Date()
  return (
    formatter(ZONE_NAME, zone)
      .formatToParts(when)
      .find((p) => p.type === 'timeZoneName')?.value ?? ''
  )
}

/** The browser zone's abbreviation at a moment; now if unset/invalid. */
export function localTimeZoneLabel(at?: Date | string): string {
  return timeZoneLabel(at)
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
