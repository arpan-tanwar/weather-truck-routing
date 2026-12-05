import type { HeatmapResponse } from '../api/types'
import { continuousScore, type HeatMetric } from './risk'

/**
 * Score of one grid node at one hour on the 0–5 risk scale. Wind, rain and snow
 * are continuous (the fraction is how far into its band the value is). The
 * Risk metric is the backend's level itself (load rules included), a whole
 * number, so the map shows exactly the official classification.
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
    case 'risk':
      return hm.risk[hour]?.[i] ?? 0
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
