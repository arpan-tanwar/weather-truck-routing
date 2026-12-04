import type { HeatmapResponse } from '../api/types'
import { continuousScore, type HeatMetric } from './risk'

/**
 * Score of one grid node at one hour on the continuous 0–5 risk scale.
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

/**
 * Node scores for every forecast hour of a metric (NaN where a node has no
 * data). Computed once per (heatmap, metric); scrubbing then only indexes into
 * this array, so the slider never recomputes scores or touches the network.
 */
export function hourScores(hm: HeatmapResponse, metric: HeatMetric): Float32Array[] {
  return hm.times.map((_, hour) => {
    const out = new Float32Array(hm.points.length)
    for (let i = 0; i < out.length; i++) {
      const missing = (hm.risk[hour]?.[i] ?? null) === null
      out[i] = missing ? NaN : nodeScore(hm, metric, hour, i)
    }
    return out
  })
}
