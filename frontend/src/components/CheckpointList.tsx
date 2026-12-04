import type { Checkpoint } from '../api/types'
import { formatDayClock, formatRate } from '../lib/format'
import { LevelChip } from './LevelChip'

interface Props {
  checkpoints: Checkpoint[]
  onFocus: (cp: Checkpoint) => void
}

/** Keyboard-reachable equivalent of the map's checkpoint markers. */
export function CheckpointList({ checkpoints, onFocus }: Props) {
  return (
    <ol className="checkpoint-list" aria-label="Checkpoints">
      {checkpoints.map((cp) => (
        <li key={cp.index}>
          <button type="button" className="checkpoint-row" onClick={() => onFocus(cp)}>
            <span className="cp-mile">{cp.mile.toFixed(0)} mi</span>
            <span className="cp-eta">{formatDayClock(cp.eta)}</span>
            <LevelChip level={cp.risk?.level ?? null} compact />
            <span className="cp-weather">
              {cp.weather
                ? `${Math.round(cp.weather.wind_mph ?? 0)} mph · ${formatRate(cp.weather.rain_in_hr, 'in', 2)} · ${formatRate(cp.weather.snow_in_hr, 'in', 2)}`
                : 'No forecast'}
            </span>
          </button>
        </li>
      ))}
    </ol>
  )
}
