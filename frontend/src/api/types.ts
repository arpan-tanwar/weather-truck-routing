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

/** An hours-of-service break (30 min) or rest (10 h) on a route. */
export interface RouteStop {
  kind: 'break' | 'rest'
  mile: number
  lon: number
  lat: number
  start: string
  end: string
}

export interface RouteOption {
  id: string
  /** "via I-35, US-287": the route's main highways in driving order. */
  name: string
  summary: string
  source: 'primary' | 'alternative' | 'via'
  tags: string[]
  distance_mi: number
  /** Driving time (truck speed). */
  drive_s: number
  /** Door to door: driving plus hours-of-service stops. */
  duration_s: number
  stops: RouteStop[]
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
  /** Hour of the instantaneous values (wind, gusts, temperature): nearest the ETA. */
  valid_time: string
  /** Rain and snow are totals for the hour ending here, the hour containing the ETA. */
  precip_hour_end: string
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
  /** IANA zone at the checkpoint ("America/Denver"), null when unknown. */
  timezone: string | null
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
    hours_of_service: boolean
  }
  routes: RouteOption[]
  analyses: Record<string, IntervalAnalysis>
  corridor: LonLat[][]
  /** Lattice the weather was fetched on; sent back so the heatmap reuses it. */
  weather_grid: { lon_step: number; lat_step: number; max_offset_km: number }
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
  /** Add solo-driver breaks and rests to the ETAs (server default: true). */
  hours_of_service?: boolean
}

export interface ApiErrorBody {
  error?: string
  detail?: string
  [field: string]: unknown
}
