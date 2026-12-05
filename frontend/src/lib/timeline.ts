import type { Checkpoint, LevelSlug, LonLat, RouteStop } from '../api/types'
import { milesBetween } from './geo'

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

/**
 * A route line with cumulative miles at each vertex, scaled so the last one is
 * the route's own length (the display geometry is simplified and a little
 * shorter). Built once per route; `pointAtMile` is then a binary search.
 */
export interface RoutePath {
  coords: readonly LonLat[]
  /** Miles from the start at each vertex, increasing. */
  miles: readonly number[]
}

export function routePath(geometry: readonly LonLat[], distanceMi: number): RoutePath {
  const miles = [0]
  let total = 0
  for (const [i, [lon, lat]] of geometry.entries()) {
    const prev = geometry[i - 1]
    if (!prev) continue
    total += milesBetween({ lon: prev[0], lat: prev[1] }, { lon, lat })
    miles.push(total)
  }
  const scale = total > 0 && distanceMi > 0 ? distanceMi / total : 1
  return { coords: geometry, miles: miles.map((m) => m * scale) }
}

/** The point ``mile`` miles along the path, clamped to its ends. */
export function pointAtMile({ coords, miles }: RoutePath, mile: number): LonLat | null {
  const at = (i: number) => miles[i] ?? 0
  const first = coords[0]
  const last = coords[coords.length - 1]
  if (!first || !last) return null
  if (mile <= 0) return first
  if (mile >= at(coords.length - 1)) return last
  // Binary search for the segment [lo, hi] containing ``mile``.
  let lo = 0
  let hi = coords.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (at(mid) <= mile) lo = mid
    else hi = mid
  }
  const [aLon, aLat] = coords[lo] ?? first
  const [bLon, bLat] = coords[hi] ?? last
  const span = at(hi) - at(lo)
  const f = span > 0 ? (mile - at(lo)) / span : 0
  return [aLon + (bLon - aLon) * f, aLat + (bLat - aLat) * f]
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
 * stops. During a stop it stands still; otherwise its mile advances linearly in
 * *driving* time between checkpoints (at most 10–50 mi apart), so a 10-hour
 * rest between two checkpoints does not smear its progress over the rest. With
 * the route's ``path`` the truck is placed on the road at that mile; without,
 * on the straight line between the two checkpoints.
 *
 * At the departure instant itself the truck is en route at mile 0 (so the
 * departure hour has a risk level); only earlier times are ``before``.
 */
export function positionAt(
  checkpoints: readonly Checkpoint[],
  timeMs: number,
  stops: readonly RouteStop[] = [],
  path?: RoutePath,
): TruckPosition | null {
  const first = checkpoints[0]
  const last = checkpoints[checkpoints.length - 1]
  if (!first || !last) return null
  const t0 = Date.parse(first.eta)
  const t1 = Date.parse(last.eta)
  if (timeMs < t0) {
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
      const [lon, lat] = (path && pointAtMile(path, mile)) ?? [
        a.lon + (b.lon - a.lon) * f,
        a.lat + (b.lat - a.lat) * f,
      ]
      return {
        lon,
        lat,
        mile,
        status: 'enroute',
        level: owner.risk?.level ?? null,
      }
    }
  }
  return null
}

export type RibbonCell = LevelSlug | 'rest' | null

/**
 * Risk at the truck's position for each hour ('rest' while stopped, null off the
 * road). Hours start on the hour, so the first one (which contains the
 * departure) is read at the departure itself, as the truck marker is.
 */
export function riskRibbon(
  checkpoints: readonly Checkpoint[],
  times: readonly string[],
  stops: readonly RouteStop[] = [],
): RibbonCell[] {
  const departure = checkpoints[0] ? Date.parse(checkpoints[0].eta) : -Infinity
  return times.map((iso) => {
    const p = positionAt(checkpoints, Math.max(Date.parse(iso), departure), stops)
    if (p?.status === 'resting') return 'rest'
    return p && p.status === 'enroute' ? p.level : null
  })
}

/** The time zone of the checkpoint nearest ``mile`` (for a rest stop's times). */
export function zoneAtMile(checkpoints: readonly Checkpoint[], mile: number): string | null {
  let best: Checkpoint | undefined
  for (const cp of checkpoints) {
    if (!best || Math.abs(cp.mile - mile) < Math.abs(best.mile - mile)) best = cp
  }
  return best?.timezone ?? null
}
