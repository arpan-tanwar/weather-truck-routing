import { memo, useState } from 'react'
import type { Checkpoint, RouteOption, RouteSummary } from '../api/types'
import { formatDayClock, formatDuration, formatMiles } from '../lib/format'
import { routeColor } from '../lib/routes'
import { CheckpointList } from './CheckpointList'
import { RiskBar } from './RiskBar'

interface Props {
  route: RouteOption
  summary: RouteSummary
  checkpoints: Checkpoint[]
  departure: string
  selected: boolean
  recommended: boolean
  onSelect: (id: string) => void
  onFocusCheckpoint: (cp: Checkpoint) => void
}

function RouteCardImpl({
  route,
  summary,
  checkpoints,
  departure,
  selected,
  recommended,
  onSelect,
  onFocusCheckpoint,
}: Props) {
  const [showCheckpoints, setShowCheckpoints] = useState(false)
  const arrival = new Date(Date.parse(departure) + summary.duration_s * 1000)
  const m = summary.miles_by_level
  const flagged = !summary.drivable

  return (
    <article
      className="route-card"
      data-selected={selected}
      data-recommended={recommended}
      data-testid={`route-card-${route.id}`}
      style={{ '--route-color': routeColor(route.id) } as React.CSSProperties}
    >
      <button
        type="button"
        className="route-card-main"
        aria-pressed={selected}
        onClick={() => onSelect(route.id)}
      >
        <span className="route-badge" aria-hidden="true">
          {route.id}
        </span>
        <span className="route-heading">
          <span className="route-title">
            <span className="sr-only">Route {route.id}, </span>
            {route.name}
          </span>
          <span className="route-flags">
            {recommended && <span className="flag flag-recommended">Recommended</span>}
            {flagged && <span className="flag flag-blocked">Not drivable</span>}
            {route.tags.includes('fastest') && <span className="flag">Fastest</span>}
          </span>
        </span>
        <span className="route-rank" aria-label={`Ranked ${summary.rank}`}>
          #{summary.rank}
        </span>
      </button>

      <dl className="route-stats">
        <div>
          <dt>Distance</dt>
          <dd>{formatMiles(summary.distance_mi)}</dd>
        </div>
        <div>
          <dt>Drive time</dt>
          <dd>{formatDuration(summary.duration_s)}</dd>
        </div>
        <div>
          <dt>Arrives</dt>
          <dd>{formatDayClock(arrival)}</dd>
        </div>
      </dl>

      <RiskBar miles={m} />

      <dl className="route-risk">
        <div data-level="severe">
          <dt>Severe</dt>
          <dd>{formatMiles(m.severe, 1)}</dd>
        </div>
        <div data-level="high">
          <dt>High</dt>
          <dd>{formatMiles(m.high, 1)}</dd>
        </div>
        <div>
          <dt>Avg risk</dt>
          <dd>{summary.avg_risk.toFixed(2)}</dd>
        </div>
        {m.no_travel > 0 && (
          <div data-level="no_travel">
            <dt>No Travel</dt>
            <dd>{formatMiles(m.no_travel, 1)}</dd>
          </div>
        )}
      </dl>

      {selected && (
        <div className="route-checkpoints">
          <button
            type="button"
            className="text-button"
            aria-expanded={showCheckpoints}
            onClick={() => setShowCheckpoints((v) => !v)}
          >
            {showCheckpoints ? 'Hide' : 'Show'} {checkpoints.length} checkpoints
          </button>
          {showCheckpoints && (
            <CheckpointList checkpoints={checkpoints} onFocus={onFocusCheckpoint} />
          )}
        </div>
      )}
    </article>
  )
}

export const RouteCard = memo(RouteCardImpl)
