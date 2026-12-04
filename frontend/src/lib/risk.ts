import type { LevelSlug, Metric, Threshold } from '../api/types'

export interface LevelInfo {
  slug: LevelSlug
  score: number
  label: string
  /** CSS custom property holding the level color. */
  colorVar: string
  /** Hex used inside MapLibre paint expressions (WebGL cannot read CSS variables). */
  hex: string
  /** Short glyph so level is never conveyed by color alone. */
  glyph: string
}

export const LEVELS: readonly LevelInfo[] = [
  { slug: 'low', score: 0, label: 'Low', colorVar: '--risk-low', hex: '#3fb68b', glyph: '○' },
  {
    slug: 'moderate',
    score: 1,
    label: 'Moderate',
    colorVar: '--risk-moderate',
    hex: '#eac54f',
    glyph: '◔',
  },
  { slug: 'high', score: 2, label: 'High', colorVar: '--risk-high', hex: '#f28c45', glyph: '◑' },
  {
    slug: 'severe',
    score: 3,
    label: 'Severe',
    colorVar: '--risk-severe',
    hex: '#e2455a',
    glyph: '◕',
  },
  {
    slug: 'no_travel',
    score: 4,
    label: 'No Travel',
    colorVar: '--risk-no-travel',
    hex: '#a64ee0',
    glyph: '⊘',
  },
] as const

const BY_SLUG = new Map(LEVELS.map((l) => [l.slug, l]))

export function levelInfo(slug: LevelSlug): LevelInfo {
  const info = BY_SLUG.get(slug)
  if (!info) throw new Error(`unknown level ${slug}`)
  return info
}

export function levelFromScore(score: number): LevelInfo {
  const clamped = Math.max(0, Math.min(4, Math.floor(score)))
  return LEVELS[clamped] as LevelInfo
}

/**
 * Map a measurement onto a continuous 0–5 scale aligned with the risk table:
 * the integer part is the level (identical to the backend classification for
 * these thresholds), the fraction is how far into that band the value is. The
 * No Travel band (4–5) is as wide as the Severe band below it and saturates at
 * 5, so the heatmap keeps showing structure inside the worst weather.
 * Used only to give the heatmap a smooth gradient; levels come from the API.
 */
export const SCORE_MAX = 5

export function continuousScore(value: number, thresholds: readonly Threshold[]): number {
  if (!(value > 0) || thresholds.length === 0) return 0
  const bounds = thresholds.map((t) => t.value)
  const first = bounds[0] as number
  if (value < first) return value / first
  for (let i = 0; i < bounds.length - 1; i++) {
    const lo = bounds[i] as number
    const hi = bounds[i + 1] as number
    const t = thresholds[i + 1] as Threshold
    const belowNext = t.inclusive ? value < hi : value <= hi
    if (belowNext) return i + 1 + Math.min(0.999, (value - lo) / (hi - lo))
  }
  const last = bounds[bounds.length - 1] as number
  const width = last - (bounds[bounds.length - 2] ?? 0)
  return bounds.length + Math.min(0.999, (value - last) / width)
}

export const METRICS: ReadonlyArray<{ id: Metric | 'risk'; label: string; unit: string }> = [
  { id: 'risk', label: 'Risk', unit: '' },
  { id: 'wind', label: 'Wind', unit: 'mph' },
  { id: 'rain', label: 'Rain', unit: 'in/hr' },
  { id: 'snow', label: 'Snow', unit: 'in/hr' },
]

export type HeatMetric = (typeof METRICS)[number]['id']
