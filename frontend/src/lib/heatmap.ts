import type { FeatureCollection, Point } from 'geojson'
import type { HeatmapResponse } from '../api/types'
import { continuousScore, type HeatMetric } from './risk'

export interface HeatProps {
  /** Normalised 0–1 weight (continuous risk score / 4). */
  w: number
}

export type HourCollection = FeatureCollection<Point, HeatProps>

/**
 * Score of one grid node at one hour on the continuous 0–4 risk scale.
 * For the composite metric the backend's level (which includes load rules) is
 * the floor and the strongest individual condition supplies the fraction, so
 * the gradient never contradicts the official classification.
 */
export function nodeScore(
  hm: HeatmapResponse,
  metric: HeatMetric,
  hour: number,
  i: number,
): number {
  const wind = hm.wind_mph[hour]?.[i] ?? null
  const rain = hm.rain_in_hr[hour]?.[i] ?? null
  const snow = hm.snow_in_hr[hour]?.[i] ?? null
  const t = hm.thresholds
  switch (metric) {
    case 'wind':
      return wind === null ? 0 : continuousScore(wind, t.wind)
    case 'rain':
      return rain === null ? 0 : continuousScore(rain, t.rain)
    case 'snow':
      return snow === null ? 0 : continuousScore(snow, t.snow)
    case 'risk': {
      const level = hm.risk[hour]?.[i]
      if (level === null || level === undefined) return 0
      const strongest = Math.max(
        wind === null ? 0 : continuousScore(wind, t.wind),
        rain === null ? 0 : continuousScore(rain, t.rain),
        snow === null ? 0 : continuousScore(snow, t.snow),
      )
      return Math.min(level + 0.999, Math.max(level, strongest))
    }
  }
}

/** Below this weight a node is omitted so calm areas leave the basemap clean. */
const MIN_WEIGHT = 0.01

/**
 * Pre-build one small GeoJSON collection per forecast hour for a metric. This
 * runs once per (heatmap, metric); scrubbing the slider then only swaps which
 * prebuilt collection the map source shows — no network, no recomputation.
 */
export function buildHourCollections(hm: HeatmapResponse, metric: HeatMetric): HourCollection[] {
  return hm.times.map((_, hour) => ({
    type: 'FeatureCollection',
    features: hm.points.flatMap(([lon, lat], i) => {
      const w = nodeScore(hm, metric, hour, i) / 4
      if (w < MIN_WEIGHT) return []
      return [
        {
          type: 'Feature' as const,
          geometry: { type: 'Point' as const, coordinates: [lon, lat] },
          properties: { w: Math.round(w * 1000) / 1000 },
        },
      ]
    }),
  }))
}

/** Highest level anywhere in the corridor per hour (drives the timeline's peak strip). */
export function corridorPeakByHour(hm: HeatmapResponse): number[] {
  return hm.risk.map((row) => row.reduce<number>((m, v) => (v !== null && v > m ? v : m), 0))
}
