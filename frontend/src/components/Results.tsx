import type { Checkpoint, IntervalAnalysis, PlanResponse, Scenario } from '../api/types'
import { INTERVALS, routeColor, type Interval } from '../lib/routes'
import { RouteCard } from './RouteCard'

interface Props {
  plan: PlanResponse
  interval: Interval
  onIntervalChange: (interval: Interval) => void
  selectedRouteId: string
  onSelectRoute: (id: string) => void
  onFocusCheckpoint: (cp: Checkpoint) => void
}

function Recommendation({ analysis, plan }: { analysis: IntervalAnalysis; plan: PlanResponse }) {
  const rec = analysis.recommendation
  const route = plan.routes.find((r) => r.id === rec.route_id)
  const summary = analysis.routes[rec.route_id]?.summary
  if (!route || !summary) return null
  const reasons = rec.comparisons.filter((c) => c.criterion !== null)

  return (
    <section
      className="recommendation"
      aria-labelledby="rec-title"
      data-blocked={!summary.drivable}
      style={{ '--route-color': routeColor(route.id) } as React.CSSProperties}
    >
      <h2 id="rec-title" className="rec-title" data-testid="recommendation-title">
        {summary.drivable ? `Take Route ${route.id}` : 'No route is safe at this departure'}
      </h2>
      {summary.drivable && <p className="rec-sub">{route.name}</p>}
      <p className="rec-summary" data-testid="recommendation-summary">
        {rec.summary}
      </p>
      {reasons.length > 0 && (
        <ul className="rec-reasons">
          {reasons.map((c) => (
            <li key={c.route_id}>{c.text}</li>
          ))}
        </ul>
      )}
      {rec.comparisons.some((c) => c.criterion === null) && (
        <p className="rec-sub">Some routes tie on every criterion; the faster listing wins.</p>
      )}
    </section>
  )
}

/** Unmissable marker that the weather in this plan is partly synthetic. */
export function SimulatedBanner({
  scenario,
  compact = false,
}: {
  scenario: Scenario
  compact?: boolean
}) {
  return (
    <div className="sim-banner" data-compact={compact} role="note" data-testid="sim-banner">
      <strong>Simulated weather</strong>
      <span>
        {compact
          ? `${scenario.label} overlaid on the real forecast`
          : `A synthetic ${scenario.label.toLowerCase()} (${scenario.peak} ${scenario.unit} at its core) is overlaid on the real forecast to demonstrate the risk rules. Not for dispatch.`}
      </span>
    </div>
  )
}

export function Results({
  plan,
  interval,
  onIntervalChange,
  selectedRouteId,
  onSelectRoute,
  onFocusCheckpoint,
}: Props) {
  const analysis = plan.analyses[String(interval)]
  if (!analysis) return null
  const recommended = analysis.recommendation.route_id
  const ordered = analysis.recommendation.ranking
    .map((id) => plan.routes.find((r) => r.id === id))
    .filter((r): r is NonNullable<typeof r> => Boolean(r))

  return (
    <div className="results">
      <div className="interval-row">
        <span id="interval-label" className="field-label">
          Weather sampled every
        </span>
        <div className="segmented" role="radiogroup" aria-labelledby="interval-label">
          {INTERVALS.map((i) => (
            <button
              key={i}
              type="button"
              role="radio"
              aria-checked={i === interval}
              className="segment"
              onClick={() => onIntervalChange(i)}
            >
              {i} mi
            </button>
          ))}
        </div>
      </div>

      {plan.scenario && <SimulatedBanner scenario={plan.scenario} />}

      <Recommendation analysis={analysis} plan={plan} />

      {plan.warnings
        .filter((w) => !(plan.scenario && w.startsWith('Simulated weather')))
        .map((w) => (
          <p key={w} className="notice" role="status">
            {w}
          </p>
        ))}

      <div className="route-list" aria-label="Route options">
        {ordered.map((route) => {
          const data = analysis.routes[route.id]
          if (!data) return null
          return (
            <RouteCard
              key={route.id}
              route={route}
              summary={data.summary}
              checkpoints={data.checkpoints}
              departure={plan.request.departure}
              selected={route.id === selectedRouteId}
              recommended={route.id === recommended}
              onSelect={onSelectRoute}
              onFocusCheckpoint={onFocusCheckpoint}
            />
          )
        })}
      </div>
    </div>
  )
}
