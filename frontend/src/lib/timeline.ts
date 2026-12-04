import type { Checkpoint, LevelSlug } from '../api/types'

export type TripStatus = 'before' | 'enroute' | 'arrived'

export interface TruckPosition {
  lon: number
  lat: number
  mile: number
  status: TripStatus
  /** Risk of the checkpoint stretch the truck is in at that time. */
  level: LevelSlug | null
}

/**
 * Where the truck is at ``timeMs`` given checkpoint ETAs (linear between
 * checkpoints, which are at most 10–50 mi apart).
 */
export function positionAt(
  checkpoints: readonly Checkpoint[],
  timeMs: number,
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
  for (let i = 0; i < checkpoints.length - 1; i++) {
    const a = checkpoints[i] as Checkpoint
    const b = checkpoints[i + 1] as Checkpoint
    const ta = Date.parse(a.eta)
    const tb = Date.parse(b.eta)
    if (timeMs >= ta && timeMs <= tb) {
      const f = tb === ta ? 0 : (timeMs - ta) / (tb - ta)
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

/** Risk at the truck's position for each heatmap hour (null when not driving). */
export function riskRibbon(
  checkpoints: readonly Checkpoint[],
  times: readonly string[],
): Array<LevelSlug | null> {
  return times.map((iso) => {
    const p = positionAt(checkpoints, Date.parse(iso))
    return p && p.status === 'enroute' ? p.level : null
  })
}
