import type { Checkpoint } from '../api/types'
import { formatDayClock, formatRate, localTimeZoneLabel } from '../lib/format'
import { LevelChip } from './LevelChip'

interface Props {
  checkpoints: Checkpoint[]
  onFocus: (cp: Checkpoint) => void
}

/** Wind always; rain and snow only when falling, so rows stay short and unambiguous. */
function weatherSummary(cp: Checkpoint): string {
  const w = cp.weather
  if (!w) return 'No forecast'
  const parts = [`Wind ${Math.round(w.wind_mph ?? 0)} mph`]
  if ((w.rain_in_hr ?? 0) > 0) parts.push(`rain ${formatRate(w.rain_in_hr, 'in/hr', 2)}`)
  if ((w.snow_in_hr ?? 0) > 0) parts.push(`snow ${formatRate(w.snow_in_hr, 'in/hr', 2)}`)
  return parts.join(', ')
}

/** Keyboard-reachable equivalent of the map's checkpoint markers. */
export function CheckpointList({ checkpoints, onFocus }: Props) {
  const zone = localTimeZoneLabel(checkpoints[0]?.eta)
  return (
    <>
      <p className="checkpoint-zone">ETAs in your time zone ({zone})</p>
      <ol className="checkpoint-list" aria-label="Checkpoints">
        {checkpoints.map((cp) => (
          <li key={cp.index}>
            <button type="button" className="checkpoint-row" onClick={() => onFocus(cp)}>
              <span className="cp-mile">{cp.mile.toFixed(0)} mi</span>
              <span className="cp-eta">{formatDayClock(cp.eta)}</span>
              <LevelChip level={cp.risk?.level ?? null} compact />
              <span className="cp-weather">{weatherSummary(cp)}</span>
            </button>
          </li>
        ))}
      </ol>
    </>
  )
}
