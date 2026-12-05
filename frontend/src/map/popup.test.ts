import { describe, expect, it } from 'vitest'
import { formatDayClockZone, formatHourWindow, localTimeZoneLabel } from '../lib/format'
import { makeCheckpoints } from '../test/fixtures'
import { checkpointPopup } from './popup'

describe('checkpoint popup', () => {
  it('names the hour of each kind of value separately', () => {
    const [, cp] = makeCheckpoints(['low', 'high', 'low'])
    if (!cp?.weather) throw new Error('fixture has weather')
    // ETA 3:20: wind is the 3:00 value, rain and snow the 3:00–4:00 total.
    const wind = new Date(2030, 0, 1, 3, 0)
    const bucketEnd = new Date(2030, 0, 1, 4, 0)
    cp.weather = {
      ...cp.weather,
      valid_time: wind.toISOString(),
      precip_hour_end: bucketEnd.toISOString(),
    }
    const text = checkpointPopup(cp, 'A').textContent ?? ''
    expect(text).toContain(`Wind, gusts and temperature: forecast for ${formatDayClockZone(wind)}.`)
    expect(text).toContain(
      `Rain and snow: totals for 3:00–4:00 AM ${localTimeZoneLabel(bucketEnd)}.`,
    )
    expect(text).not.toMatch(/^Forecast for/m)
  })
})

describe('formatHourWindow', () => {
  it('shares AM/PM when both ends are in the same half of the day', () => {
    const end = new Date(2030, 0, 1, 16, 0)
    expect(formatHourWindow(end)).toBe(`3:00–4:00 PM ${localTimeZoneLabel(end)}`)
  })

  it('spells out both halves across noon and midnight', () => {
    const noon = new Date(2030, 0, 1, 12, 0)
    const midnight = new Date(2030, 0, 2, 0, 0)
    expect(formatHourWindow(noon)).toBe(`11:00 AM–12:00 PM ${localTimeZoneLabel(noon)}`)
    expect(formatHourWindow(midnight)).toBe(`11:00 PM–12:00 AM ${localTimeZoneLabel(midnight)}`)
  })
})
