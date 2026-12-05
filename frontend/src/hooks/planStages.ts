import type { PlanRequest } from '../api/types'
import { milesBetween } from '../lib/geo'

export interface PlanStage {
  /** When the message appears, in ms after the request was sent. */
  afterMs: number
  text: string
}

/** Straight-line distance above which a trip gets the long-trip timing and note. */
export const LONG_TRIP_MILES = 900

export interface PlanProgress {
  stages: PlanStage[]
  /** Shown above the stages for long trips, which take noticeably longer. */
  note: string | null
}

/**
 * Messages shown while the single plan request runs, timed to its real phases
 * (route alternatives and detours, then checkpoint sampling, the forecast fetch
 * and scoring). Coast-to-coast trips download megabytes of route geometry and
 * fetch forecasts for ~700 locations, so their stages are spaced out and a note
 * says why.
 */
export function planProgress(req: PlanRequest): PlanProgress {
  const miles =
    typeof req.origin === 'object' && typeof req.destination === 'object'
      ? milesBetween(req.origin, req.destination)
      : null
  const long = miles !== null && miles >= LONG_TRIP_MILES
  const scale = long ? 1.8 : 1
  return {
    stages: [
      { afterMs: 0, text: 'Finding three distinct routes' },
      { afterMs: 1400 * scale, text: 'Sampling checkpoints every 10, 25 and 50 miles' },
      {
        afterMs: 2800 * scale,
        text: "Fetching each checkpoint's forecast for the hour you arrive",
      },
      { afterMs: 4200 * scale, text: 'Scoring routes against the risk and load rules' },
    ],
    note: long
      ? `Long trip (about ${(Math.round((miles ?? 0) / 100) * 100).toLocaleString('en-US')} mi in a straight line): ` +
        'hundreds of checkpoints to forecast, so this takes a few more seconds.'
      : null,
  }
}
