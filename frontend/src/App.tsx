import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Checkpoint, Place, PlanResponse, RouteStop } from './api/types'
import { ForecastTimeline } from './components/ForecastTimeline'
import { Legend } from './components/Legend'
import { LoadingState } from './components/LoadingState'
import { Results, SimulatedBanner } from './components/Results'
import type { Interval } from './lib/routes'
import { TripForm } from './components/TripForm'
import { usePlanner } from './hooks/usePlanner'
import { hourStore } from './lib/hourStore'
import type { HeatMetric } from './lib/risk'
import type { Theme } from './map/layers'
import type { FocusRequest } from './map/MapView'

// MapLibre is ~1 MB of JavaScript: load it as its own chunk, started right away,
// so the trip form renders and becomes usable before the map has been parsed.
const mapModule = import('./map/MapView')
const MapView = lazy(() => mapModule.then((m) => ({ default: m.MapView })))

const THEME_KEY = 'wtr-theme'
const NO_STOPS: RouteStop[] = []
/** Same breakpoint as styles/layout.css: map on top, planner as a sheet below. */
const NARROW_QUERY = '(max-width: 899px)'

function recommendedRoute(plan: PlanResponse, interval: Interval): string {
  return plan.analyses[String(interval)]?.recommendation.route_id ?? plan.routes[0]?.id ?? 'A'
}

function initialTheme(): Theme {
  try {
    const saved = localStorage.getItem(THEME_KEY)
    if (saved === 'dark' || saved === 'light') return saved
  } catch {
    // storage unavailable (private mode); fall through
  }
  return 'dark' // the console is designed dark-first; light is an opt-in
}

interface Props {
  search?: (q: string, signal: AbortSignal) => Promise<Place[]>
}

export default function App({ search }: Props) {
  const { plan: planState, heat, submit, retryHeat } = usePlanner()
  const [interval, setSampleInterval] = useState<Interval>(25)
  const [selectedRouteId, setSelectedRouteId] = useState('A')
  // Until the driver picks a route, the selection follows the recommendation
  // (which can change with the sampling interval).
  const [routePicked, setRoutePicked] = useState(false)
  const [metric, setMetric] = useState<HeatMetric>('risk')
  const [heatVisible, setHeatVisible] = useState(true)
  const [theme, setTheme] = useState<Theme>(initialTheme)
  const [focus, setFocus] = useState<FocusRequest | null>(null)

  // While a new plan loads or after it fails, the last good plan stays on screen.
  const plan: PlanResponse | null =
    planState.status === 'success'
      ? planState.plan
      : planState.status === 'idle'
        ? null
        : planState.previous

  // A new plan selects its recommended route and rewinds the timeline.
  const [planSeen, setPlanSeen] = useState<PlanResponse | null>(null)
  if (plan && plan !== planSeen) {
    setPlanSeen(plan)
    setRoutePicked(false)
    setSelectedRouteId(recommendedRoute(plan, interval))
  }
  useEffect(() => {
    hourStore.set(0)
  }, [planSeen])

  const selectRoute = useCallback((id: string) => {
    setSelectedRouteId(id)
    setRoutePicked(true)
  }, [])

  const changeInterval = (next: Interval) => {
    setSampleInterval(next)
    if (plan && !routePicked) setSelectedRouteId(recommendedRoute(plan, next))
  }

  // Phones: the planner is a sheet under the map, and after planning the form
  // still fills the screen; bring the recommendation into view (once per plan).
  const resultsRef = useRef<HTMLDivElement>(null)
  const freshPlan = planState.status === 'success' ? planState.plan : null
  useEffect(() => {
    if (!freshPlan || !window.matchMedia(NARROW_QUERY).matches) return
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    resultsRef.current?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' })
  }, [freshPlan])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem(THEME_KEY, theme)
    } catch {
      // ignore
    }
  }, [theme])

  const analysis = plan?.analyses[String(interval)]
  const checkpoints = useMemo<Checkpoint[]>(
    () => analysis?.routes[selectedRouteId]?.checkpoints ?? [],
    [analysis, selectedRouteId],
  )

  const stops = useMemo<RouteStop[]>(
    () => plan?.routes.find((r) => r.id === selectedRouteId)?.stops ?? NO_STOPS,
    [plan, selectedRouteId],
  )

  const onFocusCheckpoint = useCallback((checkpoint: Checkpoint) => {
    setFocus({ checkpoint, nonce: Date.now() })
    // On phones the list sits below the map: bring the map (and its popup) into view.
    // Instant, because the popup takes focus as it opens, which would cancel a smooth scroll.
    if (window.matchMedia(NARROW_QUERY).matches) window.scrollTo({ top: 0, behavior: 'auto' })
  }, [])

  const heatmap = heat.status === 'success' ? heat.data : null
  const heatMessage = heat.status === 'error' ? heat.message : heatmap?.warnings.join(' ') || null
  const loading = planState.status === 'loading'

  return (
    <div className="app" data-has-plan={Boolean(plan)}>
      {plan && !loading && (
        <a className="skip-link" href="#results">
          Skip to route results
        </a>
      )}
      <aside className="panel" aria-label="Trip planner">
        <header className="panel-header">
          <div className="brand">
            <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
              <path
                d="M4 22c6-1 9-6 12-11s6-7 12-7"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
              />
              <path
                d="M4 27c7-1 11-4 15-8"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                opacity=".5"
              />
            </svg>
            <div>
              <h1 className="brand-name">Headwind</h1>
              <p className="brand-sub">Weather-aware routing for heavy loads</p>
            </div>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            aria-label={theme === 'dark' ? 'Switch to light map' : 'Switch to dark map'}
          >
            {theme === 'dark' ? (
              <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
                <circle cx="10" cy="10" r="4" fill="currentColor" />
                <path
                  d="M10 1.5v2.5M10 16v2.5M1.5 10H4M16 10h2.5M4 4l1.8 1.8M14.2 14.2 16 16M4 16l1.8-1.8M14.2 5.8 16 4"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                />
              </svg>
            ) : (
              <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
                <path d="M16.5 12.5A7 7 0 0 1 7.5 3.5a7 7 0 1 0 9 9z" fill="currentColor" />
              </svg>
            )}
          </button>
        </header>

        <TripForm busy={loading} onSubmit={submit} search={search} />

        <div className="panel-body">
          {planState.status === 'idle' && (
            <div className="intro">
              <p>
                Enter a trip to compare three routes. Weather is checked along each one for the hour
                your truck reaches it, then routes are ranked by Severe miles, High miles, average
                risk and travel time (driving plus rest stops).
              </p>
            </div>
          )}
          {planState.status === 'loading' && (
            <LoadingState stage={planState.stage} stages={planState.stages} note={planState.note} />
          )}
          {planState.status === 'error' && (
            <div className="error-banner" role="alert">
              <strong>Couldn't plan this trip.</strong>
              <span>{planState.message}</span>
              {planState.previous && (
                <span className="error-banner-note" data-testid="previous-plan-note">
                  Your previous plan is still shown below.
                </span>
              )}
            </div>
          )}
          {plan && !loading && (
            <div ref={resultsRef} id="results" className="results-anchor" tabIndex={-1}>
              <Results
                plan={plan}
                interval={interval}
                onIntervalChange={changeInterval}
                selectedRouteId={selectedRouteId}
                onSelectRoute={selectRoute}
                onFocusCheckpoint={onFocusCheckpoint}
              />
            </div>
          )}
        </div>
      </aside>

      <div className="map-area" data-busy={loading && Boolean(plan)}>
        <Suspense fallback={<div className="map map-loading" aria-hidden="true" />}>
          <MapView
            plan={plan}
            selectedRouteId={selectedRouteId}
            checkpoints={checkpoints}
            onSelectRoute={selectRoute}
            heatmap={heatmap}
            metric={metric}
            heatVisible={heatVisible}
            theme={theme}
            focus={focus}
            stops={stops}
          />
        </Suspense>
        {loading && plan && (
          <p className="map-busy" role="status" data-testid="map-busy">
            <span className="map-busy-dot" aria-hidden="true" />
            Planning the new trip · previous plan shown
          </p>
        )}
        {plan?.scenario && <SimulatedBanner scenario={plan.scenario} compact />}
        <Legend
          metric={metric}
          thresholds={plan?.thresholds ?? null}
          heatVisible={heatVisible && !!heatmap}
          simulated={Boolean(plan?.scenario)}
        />
        {plan && (
          <ForecastTimeline
            departure={plan.request.departure}
            checkpoints={checkpoints}
            metric={metric}
            onMetricChange={setMetric}
            heatVisible={heatVisible}
            onHeatVisibleChange={setHeatVisible}
            heatStatus={heat.status}
            heatMessage={heatMessage}
            heatRetryAt={heat.status === 'error' ? heat.retryAt : null}
            onRetryHeat={retryHeat}
            routeId={selectedRouteId}
            stops={stops}
          />
        )}
      </div>
    </div>
  )
}
