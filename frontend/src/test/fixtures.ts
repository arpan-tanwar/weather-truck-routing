import type {
  Checkpoint,
  HeatmapResponse,
  LevelSlug,
  PlanRequest,
  PlanResponse,
  RouteStop,
  RouteSummary,
  Thresholds,
} from '../api/types'

export const THRESHOLDS: Thresholds = {
  wind: [
    { level: 'moderate', value: 25, inclusive: true },
    { level: 'high', value: 35, inclusive: true },
    { level: 'severe', value: 45, inclusive: true },
    { level: 'no_travel', value: 55, inclusive: true },
  ],
  rain: [
    { level: 'moderate', value: 0.1, inclusive: true },
    { level: 'high', value: 0.25, inclusive: true },
    { level: 'severe', value: 0.5, inclusive: true },
    { level: 'no_travel', value: 1.0, inclusive: false },
  ],
  snow: [
    { level: 'moderate', value: 0.5, inclusive: true },
    { level: 'high', value: 1.0, inclusive: true },
    { level: 'severe', value: 2.0, inclusive: true },
    { level: 'no_travel', value: 3.0, inclusive: false },
  ],
}

export const DEPARTURE = '2030-01-01T12:00:00Z'
const HOUR = 3_600_000

/** Checkpoints every 50 mi at 50 mph: one per hour. */
export function makeCheckpoints(levels: LevelSlug[]): Checkpoint[] {
  const t0 = Date.parse(DEPARTURE)
  return levels.map((level, i) => ({
    index: i,
    kind: i === 0 ? 'origin' : i === levels.length - 1 ? 'destination' : 'waypoint',
    mile: i * 50,
    lat: 35,
    lon: -100 + i,
    eta: new Date(t0 + i * HOUR).toISOString(),
    timezone: 'America/Chicago',
    elapsed_s: i * 3600,
    segment_miles: [Math.max(0, i * 50 - 25), i === levels.length - 1 ? i * 50 : i * 50 + 25],
    weather: {
      valid_time: new Date(t0 + i * HOUR).toISOString(),
      precip_hour_end: new Date(t0 + i * HOUR).toISOString(),
      wind_mph: 10,
      gust_mph: 15,
      rain_in_hr: 0,
      snow_in_hr: 0,
      temp_f: 40,
    },
    risk: {
      level,
      score: ['low', 'moderate', 'high', 'severe', 'no_travel'].indexOf(level),
      label: level,
      factors: { wind: level, rain: 'low', snow: 'low' },
      triggered_by: level === 'low' ? [] : ['wind'],
      load_rule: null,
    },
  }))
}

function summary(rank: number, overrides: Partial<RouteSummary> = {}): RouteSummary {
  return {
    rank,
    distance_mi: 200,
    duration_s: 4 * 3600,
    miles_by_level: { low: 200, moderate: 0, high: 0, severe: 0, no_travel: 0, unknown: 0 },
    avg_risk: 0,
    max_level: 'low',
    drivable: true,
    ...overrides,
  }
}

export function makePlan(): PlanResponse {
  const routes = ['A', 'B', 'C'].map((id, i) => ({
    id,
    name: `via Road ${id}`,
    summary: `Road ${id}`,
    source: (i === 0 ? 'primary' : 'via') as 'primary' | 'via',
    tags: i === 0 ? ['fastest', 'shortest'] : [],
    distance_mi: 200 + i * 10,
    drive_s: (4 + i * 0.5) * 3600,
    duration_s: (4 + i * 0.5) * 3600,
    stops: [] as RouteStop[],
    geometry: [
      [-100, 35],
      [-96, 35 + i * 0.1],
    ] as [number, number][],
  }))
  const analysis = (interval: number) => ({
    interval_miles: interval,
    recommendation: {
      route_id: 'B',
      ranking: ['B', 'C', 'A'],
      decided_by: 'severe_miles' as const,
      comparisons: [
        {
          route_id: 'C',
          criterion: 'duration_s' as const,
          winner_value: 16200,
          other_value: 18000,
          text: 'Faster than Route C: 4h 30m vs 5h 00m',
        },
        {
          route_id: 'A',
          criterion: 'severe_miles' as const,
          winner_value: 0,
          other_value: 25,
          text: 'Fewer Severe miles than Route A: 0.0 mi vs 25.0 mi',
        },
      ],
      summary:
        'Route B has the least weather risk. It takes 0h 30m longer than the fastest route (A), and the risk rules rank safety before time.',
    },
    routes: {
      A: {
        summary: summary(3, {
          miles_by_level: { low: 175, moderate: 0, high: 0, severe: 25, no_travel: 0, unknown: 0 },
          avg_risk: 0.38,
          max_level: 'severe',
        }),
        checkpoints: makeCheckpoints(['low', 'low', 'severe', 'low', 'low']),
      },
      B: { summary: summary(1), checkpoints: makeCheckpoints(['low', 'low', 'low', 'low', 'low']) },
      C: {
        summary: summary(2, { duration_s: 5 * 3600 }),
        checkpoints: makeCheckpoints(['low', 'moderate', 'low', 'low', 'low']),
      },
    },
  })
  return {
    request: {
      origin: { label: 'Origin', lat: 35, lon: -100 },
      destination: { label: 'Destination', lat: 35, lon: -96 },
      departure: DEPARTURE,
      load_weight_lb: 34000,
      intervals_miles: [10, 25, 50],
      hours_of_service: true,
    },
    routes,
    analyses: { '10': analysis(10), '25': analysis(25), '50': analysis(50) },
    corridor: routes.map((r) => r.geometry),
    weather_grid: { lon_step: 0.1, lat_step: 0.1, max_offset_km: 7 },
    thresholds: THRESHOLDS,
    scenario: null,
    warnings: [],
    stats: { weather_points: 42 },
  }
}

export function makeHeatmap(): HeatmapResponse {
  const times = Array.from({ length: 49 }, (_, h) =>
    new Date(Date.parse(DEPARTURE) + h * HOUR).toISOString(),
  )
  return {
    points: [
      [-100, 35],
      [-99, 35],
      [-98, 35],
    ],
    grid: { lon_step: 1, lat_step: 1 },
    spacing_km: 20,
    buffer_km: 25,
    times,
    // Point 0 calm, point 1 windy (40 mph → High), point 2 no data.
    wind_mph: times.map(() => [0, 40, null]),
    rain_in_hr: times.map(() => [0, 0.05, null]),
    snow_in_hr: times.map(() => [0, 0, null]),
    risk: times.map((_, h) => [0, h < 24 ? 3 : 2, null]),
    thresholds: THRESHOLDS,
    scenario: null,
    warnings: [],
  }
}

const SEATTLE = { label: 'Seattle, Washington', lat: 47.6062, lon: -122.3321 }
const ATLANTA = { label: 'Atlanta, Georgia', lat: 33.749, lon: -84.388 }
const DALLAS = { label: 'Dallas, Texas', lat: 32.7767, lon: -96.797 }
const DENVER = { label: 'Denver, Colorado', lat: 39.7392, lon: -104.9903 }

export const SHORT_TRIP: PlanRequest = {
  origin: DALLAS,
  destination: DENVER,
  departure: DEPARTURE,
  load_weight_lb: 34000,
}

export const LONG_TRIP: PlanRequest = { ...SHORT_TRIP, origin: SEATTLE, destination: ATLANTA }
