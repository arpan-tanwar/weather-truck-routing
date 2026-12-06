import { describe, expect, it } from 'vitest'
import { formatHourWindow, localTimeZoneLabel } from '../lib/format'
import { makeCheckpoints } from '../test/fixtures'
import { stopElement } from './markers'
import { checkpointPopup } from './popup'

describe('checkpoint popup', () => {
  it("names the hour of each kind of value separately, in the place's zone", () => {
    const [, cp] = makeCheckpoints(['low', 'high', 'low'])
    if (!cp?.weather) throw new Error('fixture has weather')
    cp.timezone = 'America/Denver'
    // ETA 3:20 MST: wind is the 3:00 value, rain and snow the 3:00–4:00 total.
    cp.eta = '2030-01-01T10:20:00Z'
    cp.weather = {
      ...cp.weather,
      valid_time: '2030-01-01T10:00:00Z',
      precip_hour_end: '2030-01-01T11:00:00Z',
    }
    const text = checkpointPopup(cp, 'A').textContent ?? ''
    expect(text).toContain('ETA Tue, 3:20 AM MST')
    expect(text).toContain('Wind, gusts and temperature: forecast for Tue, 3:00 AM MST.')
    expect(text).toContain('Rain and snow: totals for 3:00–4:00 AM MST.')
    expect(text).not.toMatch(/^Forecast for/m)
  })

  it('never rounds a value across a risk threshold (24.9 mph stays below 25)', () => {
    const [cp] = makeCheckpoints(['low'])
    if (!cp?.weather) throw new Error('fixture has weather')
    cp.weather = { ...cp.weather, wind_mph: 24.9, rain_in_hr: 0.098 }
    const text = checkpointPopup(cp, 'A').textContent ?? ''
    expect(text).toContain('24.9 mph')
    expect(text).not.toContain('25 mph')
    expect(text).toContain('0.098 in/hr')
    expect(text).toContain('Low')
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

describe('stop marker', () => {
  it('reads its times in the zone it is given', () => {
    const el = stopElement(
      {
        kind: 'rest',
        mile: 600,
        lat: 39.7,
        lon: -105,
        start: '2030-01-01T20:00:00Z',
        end: '2030-01-02T06:00:00Z',
      },
      'America/Denver',
    )
    expect(el.title).toBe(
      'Off-duty rest (10h 00m), mile 600, Tue, 1:00 PM MST to Tue, 11:00 PM MST',
    )
  })
})
