import { describe, expect, it, vi } from 'vitest'
import { DEPARTURE, THRESHOLDS, makeCheckpoints, makeHeatmap } from '../test/fixtures'
import type { LonLat, RouteStop } from '../api/types'
import {
  formatDayClockZone,
  formatDuration,
  formatHourWindow,
  formatMiles,
  formatRate,
  localTimeZoneLabel,
  nextHour,
  timeZoneLabel,
  toDateTimeLocal,
} from './format'
import { hourScores, nodeScore } from './heatmap'
import { createHourStore } from './hourStore'
import { continuousScore, LEVELS, levelFromScore, levelInfo } from './risk'
import { pointAtMile, positionAt, riskRibbon, routePath, zoneAtMile } from './timeline'

describe('continuousScore', () => {
  // The integer part must equal the backend's level for every boundary.
  it.each([
    [0, 0],
    [24.9, 0],
    [25, 1],
    [34.9, 1],
    [35, 2],
    [44.99, 2],
    [45, 3],
    [54.9, 3],
    [55, 4],
    [80, 4],
  ])('wind %s mph → level %s', (mph, level) => {
    expect(Math.floor(continuousScore(mph, THRESHOLDS.wind))).toBe(level)
  })

  it.each([
    [0.09, 0],
    [0.1, 1],
    [0.25, 2],
    [0.5, 3],
    [1.0, 3], // exactly 1.00 is Severe
    [1.01, 4],
  ])('rain %s in/hr → level %s', (v, level) => {
    expect(Math.floor(continuousScore(v, THRESHOLDS.rain))).toBe(level)
  })

  it.each([
    [0.49, 0],
    [0.5, 1],
    [1.0, 2],
    [2.0, 3],
    [3.0, 3], // exactly 3.0 is Severe
    [3.1, 4],
  ])('snow %s in/hr → level %s', (v, level) => {
    expect(Math.floor(continuousScore(v, THRESHOLDS.snow))).toBe(level)
  })

  it('is monotonic and fractional inside a band', () => {
    expect(continuousScore(12.5, THRESHOLDS.wind)).toBeCloseTo(0.5)
    expect(continuousScore(30, THRESHOLDS.wind)).toBeCloseTo(1.5)
    expect(continuousScore(-1, THRESHOLDS.wind)).toBe(0)
  })

  it('keeps grading inside No Travel (band 4–5, as wide as Severe) up to 5', () => {
    expect(continuousScore(60, THRESHOLDS.wind)).toBeCloseTo(4.5)
    expect(continuousScore(200, THRESHOLDS.wind)).toBeCloseTo(4.999)
    expect(continuousScore(2.0, THRESHOLDS.rain)).toBeCloseTo(4.999)
    expect(continuousScore(3.5, THRESHOLDS.snow)).toBeCloseTo(4.5)
  })
})

describe('levels', () => {
  it('maps slugs and scores', () => {
    expect(LEVELS.map((l) => l.label)).toEqual(['Low', 'Moderate', 'High', 'Severe', 'No Travel'])
    expect(levelInfo('no_travel').score).toBe(4)
    expect(levelFromScore(2.7).slug).toBe('high')
    expect(levelFromScore(9).slug).toBe('no_travel')
    expect(() => levelInfo('bogus' as never)).toThrow()
  })
})

describe('format', () => {
  it('formats durations and miles', () => {
    expect(formatDuration(51_420)).toBe('14h 17m')
    expect(formatDuration(1_800)).toBe('30 min')
    expect(formatDuration(3_600)).toBe('1h 00m')
    expect(formatMiles(1234.56)).toBe('1,235 mi')
    expect(formatMiles(25, 1)).toBe('25.0 mi')
    expect(formatRate(null, 'in/hr')).toBe('—')
    expect(formatRate(0.123, 'in/hr')).toBe('0.12 in/hr')
  })

  it('rounds the default departure up to the next hour', () => {
    const d = nextHour(new Date(2030, 0, 1, 9, 41))
    expect(d.getHours()).toBe(10)
    expect(d.getMinutes()).toBe(0)
    expect(toDateTimeLocal(d)).toBe('2030-01-01T10:00')
  })
})

describe('timeline', () => {
  const cps = makeCheckpoints(['low', 'high', 'severe', 'low'])
  const t0 = Date.parse(DEPARTURE)

  it('interpolates the truck position between checkpoints', () => {
    const p = positionAt(cps, t0 + 1.5 * 3_600_000)
    expect(p?.status).toBe('enroute')
    expect(p?.mile).toBeCloseTo(75)
    expect(p?.lon).toBeCloseTo(-98.5)
  })

  it('uses the level of the checkpoint whose stretch contains the truck', () => {
    expect(positionAt(cps, t0 + 1.4 * 3_600_000)?.level).toBe('high') // mile 70 ≤ 75
    expect(positionAt(cps, t0 + 1.6 * 3_600_000)?.level).toBe('severe') // mile 80 > 75
  })

  it('reports before departure and after arrival', () => {
    expect(positionAt(cps, t0 - 1)?.status).toBe('before')
    // The departure instant is already on the road, at mile 0 with the origin's level.
    expect(positionAt(cps, t0)).toMatchObject({ status: 'enroute', mile: 0, level: 'low' })
    expect(positionAt(cps, t0 + 10 * 3_600_000)?.status).toBe('arrived')
    expect(positionAt([], t0)).toBeNull()
  })

  it('builds a ribbon of risk per hour while driving', () => {
    const times = [0, 0.5, 1.5, 2.6, 5].map((h) => new Date(t0 + h * 3_600_000).toISOString())
    // 0 h → the departure (origin, Low); 0.5 h → mile 25 (origin stretch, Low); 1.5 h →
    // mile 75 (mile-50 stretch ends at 75, High); 2.6 h → mile 130 (destination's Low);
    // 5 h → arrived.
    expect(riskRibbon(cps, times)).toEqual(['low', 'low', 'high', 'low', null])
  })

  it('fills the departure hour when the truck leaves after the hour starts', () => {
    // Hour 0 starts at 11:00; the truck leaves at 11:40 with the origin's level.
    const late = cps.map((c) => ({
      ...c,
      eta: new Date(Date.parse(c.eta) + 40 * 60_000).toISOString(),
    }))
    const times = [-1, 0].map((h) => new Date(t0 + h * 3_600_000).toISOString())
    expect(riskRibbon(late, times)).toEqual(['low', 'low'])
  })

  it('keeps the truck on the road between checkpoints', () => {
    // Checkpoints 50 mi apart, but the road bends north between them: the
    // straight chord would cut the corner.
    const two = makeCheckpoints(['low', 'low']).map((c, i) => ({
      ...c,
      lon: i === 0 ? -100 : -99.2,
      lat: 35,
      mile: i * 50,
    }))
    const bend: LonLat[] = [
      [-100, 35],
      [-99.6, 35.3],
      [-99.2, 35],
    ]
    const path = routePath(bend, 50)
    expect(path.miles.at(-1)).toBeCloseTo(50)
    const mid = positionAt(two, t0 + 0.5 * 3_600_000, [], path)
    expect(mid?.mile).toBeCloseTo(25)
    expect(mid?.lon).toBeCloseTo(-99.6, 2)
    expect(mid?.lat).toBeCloseTo(35.3, 2) // on the bend, not on the chord (35.0)
    const chord = positionAt(two, t0 + 0.5 * 3_600_000)
    expect(chord?.lat).toBeCloseTo(35)
  })

  it('finds points along a path by mile', () => {
    const path = routePath(
      [
        [-100, 35],
        [-99, 35],
        [-98, 35],
      ],
      100,
    )
    expect(pointAtMile(path, -5)).toEqual([-100, 35])
    expect(pointAtMile(path, 25)?.[0]).toBeCloseTo(-99.5)
    expect(pointAtMile(path, 75)?.[0]).toBeCloseTo(-98.5)
    expect(pointAtMile(path, 500)).toEqual([-98, 35])
    expect(pointAtMile(routePath([], 10), 1)).toBeNull()
  })

  describe('with an hours-of-service rest', () => {
    // A 2 h rest at mile 75 (1.5 h of driving): later checkpoints arrive 2 h later.
    const H = 3_600_000
    const rest: RouteStop = {
      kind: 'rest',
      mile: 75,
      lon: -98.5,
      lat: 35,
      start: new Date(t0 + 1.5 * H).toISOString(),
      end: new Date(t0 + 3.5 * H).toISOString(),
    }
    const shifted = cps.map((c) =>
      c.mile > 75 ? { ...c, eta: new Date(Date.parse(c.eta) + 2 * H).toISOString() } : c,
    )

    it('keeps the truck parked during the rest', () => {
      for (const h of [1.5, 2, 3.4]) {
        const p = positionAt(shifted, t0 + h * H, [rest])
        expect(p?.status).toBe('resting')
        expect(p?.mile).toBe(75)
        expect(p?.stop).toBe(rest)
        expect(p?.level).toBeNull()
      }
    })

    it('moves in driving time around the rest, not smeared across it', () => {
      expect(positionAt(shifted, t0 + 1.2 * H, [rest])?.mile).toBeCloseTo(60)
      // 15 min of driving after the rest → mile 87.5 (without the stop: ~mile 66).
      expect(positionAt(shifted, t0 + 3.75 * H, [rest])?.mile).toBeCloseTo(87.5)
    })

    it('marks rest hours on the ribbon', () => {
      const times = [1, 2.5, 4].map((h) => new Date(t0 + h * H).toISOString())
      expect(riskRibbon(shifted, times, [rest])).toEqual(['high', 'rest', 'severe'])
    })
  })
})

describe('time zone labels', () => {
  it('labels times with the browser zone abbreviation', () => {
    const zone = localTimeZoneLabel(DEPARTURE)
    expect(zone).not.toBe('')
    expect(formatDayClockZone(DEPARTURE).endsWith(zone)).toBe(true)
    expect(localTimeZoneLabel('not a date')).toBe(localTimeZoneLabel())
  })

  // 2030-01-15 18:00 UTC: winter, so standard time on both sides of the line.
  const winter = '2030-01-15T18:00:00Z'

  it("shows a place's own zone: Denver in MST, Dallas in CST", () => {
    expect(formatDayClockZone(winter, 'America/Denver')).toBe('Tue, 11:00 AM MST')
    expect(formatDayClockZone(winter, 'America/Chicago')).toBe('Tue, 12:00 PM CST')
    expect(timeZoneLabel('2030-07-15T18:00:00Z', 'America/Denver')).toBe('MDT')
    expect(formatHourWindow(winter, 'America/Denver')).toBe('10:00–11:00 AM MST')
  })

  it("falls back to the browser's zone when the place's zone is missing or unknown", () => {
    expect(formatDayClockZone(winter, null)).toBe(formatDayClockZone(winter))
    expect(formatDayClockZone(winter, 'Not/AZone')).toBe(formatDayClockZone(winter))
  })

  it('takes a rest stop zone from the nearest checkpoint', () => {
    const cps = makeCheckpoints(['low', 'low', 'low'])
    cps.forEach((cp, i) => (cp.timezone = ['America/Chicago', 'America/Denver', null][i] ?? null))
    expect(zoneAtMile(cps, 51)).toBe('America/Denver')
    expect(zoneAtMile(cps, -5)).toBe('America/Chicago')
    expect(zoneAtMile([], 3)).toBeNull()
  })
})

describe('heatmap', () => {
  const hm = makeHeatmap()

  it('scores the Risk metric as the backend level itself', () => {
    expect(nodeScore(hm, 'risk', 0, 1)).toBe(3) // load-escalated Severe, no fraction
    expect(nodeScore(hm, 'risk', 30, 1)).toBe(2)
    expect(nodeScore(hm, 'risk', 0, 0)).toBe(0)
    expect(nodeScore(hm, 'risk', 0, 2)).toBe(0) // no data
    // Wind 24.9 mph is Low: the Risk layer says Low, not "almost Moderate".
    const nearThreshold = makeHeatmap()
    nearThreshold.wind_mph[0] = [24.9, 40, null]
    nearThreshold.risk[0] = [0, 3, null]
    expect(nodeScore(nearThreshold, 'risk', 0, 0)).toBe(0)
    expect(nodeScore(nearThreshold, 'wind', 0, 0)).toBeGreaterThan(0.99) // wind layer: a gradient
    expect(Math.floor(nodeScore(hm, 'wind', 0, 1))).toBe(2)
    expect(nodeScore(hm, 'rain', 0, 1)).toBeCloseTo(0.5)
    expect(nodeScore(hm, 'snow', 0, 1)).toBe(0)
  })

  it('precomputes node scores for every hour, NaN where there is no data', () => {
    const scores = hourScores(hm, 'wind')
    expect(scores).toHaveLength(49)
    expect(scores[0]?.[0]).toBe(0)
    expect(scores[0]?.[1]).toBeCloseTo(2.5) // 40 mph: halfway through High (35–45)
    expect(scores[0]?.[2]).toBeNaN()
    const risk = hourScores(hm, 'risk')
    expect(risk[0]?.[1]).toBe(3) // backend level, load rule included
    expect(risk[30]?.[1]).toBe(2)
  })
})

describe('hourStore', () => {
  it('notifies only on change', () => {
    const store = createHourStore(0)
    const listener = vi.fn()
    const unsub = store.subscribe(listener)
    store.set(0)
    store.set(5)
    store.set(5)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(store.get()).toBe(5)
    unsub()
    store.set(6)
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
