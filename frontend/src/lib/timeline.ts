import type { Checkpoint, LevelSlug, RouteStop } from '../api/types'

export type TripStatus = 'before' | 'enroute' | 'resting' | 'arrived'

export interface TruckPosition {
  lon: number
  lat: number
  mile: number
  status: TripStatus
  /** Risk of the checkpoint stretch the truck is in at that time (null while resting). */
  level: LevelSlug | null
  /** The hours-of-service stop the truck is taking, if any. */
  stop?: RouteStop
}

/** Milliseconds of stops within [t0, t1]. */
function stoppedMs(stops: readonly RouteStop[], t0: number, t1: number): number {
  let total = 0
  for (const s of stops) {
    const a = Math.max(t0, Date.parse(s.start))
    const b = Math.min(t1, Date.parse(s.end))
    if (b > a) total += b - a
  }
  return total
}

/**
 * Where the truck is at ``timeMs`` given checkpoint ETAs and hours-of-service
 * stops. During a stop it stands still; otherwise it moves linearly in
 * *driving* time between checkpoints (at most 10–50 mi apart), so a 10-hour
 * rest between two checkpoints does not smear its progress over the rest.
 */
export function positionAt(
  checkpoints: readonly Checkpoint[],
  timeMs: number,
  stops: readonly RouteStop[] = [],
): TruckPosition | null {
  const first = checkpoints[0]
  const last = checkpoints[checkpoints.length - 1]
  if (!first || !last) return null
  const t0 = Date.parse(first.eta)
  const t1 = Date.parse(last.eta)
  if (timeMs <= t0) {
    return {
      lon: first.lon,
      lat: first.lat,
      mile: 0,
      status: 'before',
      level: first.risk?.level ?? null,
    }
  }
  if (timeMs >= t1) {
    return {
      lon: last.lon,
      lat: last.lat,
      mile: last.mile,
      status: 'arrived',
      level: last.risk?.level ?? null,
    }
  }
  const stop = stops.find((s) => timeMs >= Date.parse(s.start) && timeMs < Date.parse(s.end))
  if (stop) {
    return { lon: stop.lon, lat: stop.lat, mile: stop.mile, status: 'resting', level: null, stop }
  }
  for (let i = 0; i < checkpoints.length - 1; i++) {
    const a = checkpoints[i] as Checkpoint
    const b = checkpoints[i + 1] as Checkpoint
    const ta = Date.parse(a.eta)
    const tb = Date.parse(b.eta)
    if (timeMs >= ta && timeMs <= tb) {
      const driving = tb - ta - stoppedMs(stops, ta, tb)
      const f = driving <= 0 ? 0 : (timeMs - ta - stoppedMs(stops, ta, timeMs)) / driving
      const mile = a.mile + (b.mile - a.mile) * f
      // The stretch a checkpoint represents ends halfway to the next one.
      const owner = mile <= a.segment_miles[1] ? a : b
      return {
        lon: a.lon + (b.lon - a.lon) * f,
        lat: a.lat + (b.lat - a.lat) * f,
        mile,
        status: 'enroute',
        level: owner.risk?.level ?? null,
      }
    }
  }
  return null
}

export type RibbonCell = LevelSlug | 'rest' | null

/** Risk at the truck's position for each heatmap hour ('rest' while stopped, null off the road). */
export function riskRibbon(
  checkpoints: readonly Checkpoint[],
  times: readonly string[],
  stops: readonly RouteStop[] = [],
): RibbonCell[] {
  return times.map((iso) => {
    const p = positionAt(checkpoints, Date.parse(iso), stops)
    if (p?.status === 'resting') return 'rest'
    return p && p.status === 'enroute' ? p.level : null
  })
}
