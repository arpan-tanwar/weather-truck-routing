/** Shapes returned by the Django API (snake_case, mirrors backend/routing/presenters.py). */

export type LevelSlug = 'low' | 'moderate' | 'high' | 'severe' | 'no_travel'
export type LonLat = [number, number]

export interface Place {
  label: string
  name?: string
  detail?: string
  lat: number
  lon: number
}

export interface Threshold {
  level: LevelSlug
  value: number
  inclusive: boolean
}

export type Metric = 'wind' | 'rain' | 'snow'
export type Thresholds = Record<Metric, Threshold[]>

export interface RouteOption {
  id: string
  name: string
  summary: string
  source: 'primary' | 'alternative' | 'via'
  tags: string[]
  distance_mi: number
  duration_s: number
  geometry: LonLat[]
}

export interface CheckpointRisk {
  level: LevelSlug
  score: number
  label: string
  factors: Record<Metric, LevelSlug>
  triggered_by: Array<Metric | 'load'>
  load_rule: string | null
}

export interface CheckpointWeather {
  valid_time: string
  wind_mph: number | null
  gust_mph: number | null
  rain_in_hr: number | null
  snow_in_hr: number | null
  temp_f: number | null
}

export interface Checkpoint {
  index: number
  kind: 'origin' | 'waypoint' | 'destination'
  mile: number
  lat: number
  lon: number
  eta: string
  elapsed_s: number
  segment_miles: [number, number]
  weather: CheckpointWeather | null
  risk: CheckpointRisk | null
}

export interface RouteSummary {
  rank: number
  distance_mi: number
  duration_s: number
  miles_by_level: Record<LevelSlug | 'unknown', number>
  avg_risk: number
  max_level: LevelSlug | null
  drivable: boolean
}

export type Criterion =
  'no_travel_miles' | 'severe_miles' | 'high_miles' | 'avg_risk' | 'duration_s'

export interface Comparison {
  route_id: string
  criterion: Criterion | null
  winner_value: number | null
  other_value: number | null
  text: string
}

export interface Recommendation {
  route_id: string
  ranking: string[]
  decided_by: Criterion | null
  comparisons: Comparison[]
  /** One sentence on how risk and travel time decided it (e.g. all routes tie on risk). */
  summary: string
}

export interface IntervalAnalysis {
  interval_miles: number
  recommendation: Recommendation
  routes: Record<string, { summary: RouteSummary; checkpoints: Checkpoint[] }>
}

export type ScenarioKind = 'wind' | 'rain' | 'snow'

/** A synthetic storm overlaid on the real forecast (what-if mode). */
export interface Scenario {
  kind: ScenarioKind
  label: string
  lon: number
  lat: number
  peak_time: string
  radius_km: number
  peak: number
  unit: string
}

export interface PlanResponse {
  request: {
    origin: Place
    destination: Place
    departure: string
    load_weight_lb: number
    intervals_miles: number[]
  }
  routes: RouteOption[]
  analyses: Record<string, IntervalAnalysis>
  corridor: LonLat[][]
  thresholds: Thresholds
  /** Present only in what-if mode: the weather in this plan is partly simulated. */
  scenario: Scenario | null
  warnings: string[]
  stats: { weather_points: number; stale_points?: number; elapsed_ms?: number }
}

export interface HeatmapResponse {
  points: LonLat[]
  /** Nodes lie on a regular lon/lat lattice with these steps (degrees). */
  grid: { lon_step: number; lat_step: number }
  spacing_km: number
  buffer_km: number
  times: string[]
  wind_mph: Array<Array<number | null>>
  rain_in_hr: Array<Array<number | null>>
  snow_in_hr: Array<Array<number | null>>
  risk: Array<Array<number | null>>
  thresholds: Thresholds
  scenario: Scenario | null
  warnings: string[]
}

export interface PlanRequest {
  /** A picked place, or free text the backend geocodes (first match). */
  origin: Place | string
  destination: Place | string
  departure: string
  load_weight_lb: number
  /** What-if storm to overlay on the real forecast; omit for real weather only. */
  scenario?: ScenarioKind | null
}

export interface ApiErrorBody {
  error?: string
  detail?: string
  [field: string]: unknown
}
