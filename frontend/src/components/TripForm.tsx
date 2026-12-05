import { useState } from 'react'
import type { Place, PlanRequest, ScenarioKind } from '../api/types'
import { formatWeight, localTimeZoneLabel, nextHour, toDateTimeLocal } from '../lib/format'
import { PlaceInput, type PlaceValue } from './PlaceInput'

interface Props {
  busy: boolean
  onSubmit: (req: PlanRequest) => void
  search?: (q: string, signal: AbortSignal) => Promise<Place[]>
  now?: () => Date
}

const EXAMPLE = {
  origin: {
    label: 'Dallas, Texas, United States',
    name: 'Dallas',
    detail: 'Texas, United States',
    lat: 32.7767,
    lon: -96.797,
  },
  destination: {
    label: 'Denver, Colorado, United States',
    name: 'Denver',
    detail: 'Colorado, United States',
    lat: 39.7392,
    lon: -104.9903,
  },
}

const LOAD_PRESETS = [18_000, 34_000, 44_000]

/** What-if storms (backend: routing/domain/scenario.py). Off = real forecast only. */
const SCENARIOS: ReadonlyArray<{ id: ScenarioKind | 'off'; label: string; title: string }> = [
  { id: 'off', label: 'Off', title: 'Real forecast only' },
  { id: 'wind', label: 'Windstorm', title: 'High-wind front, 62 mph core' },
  { id: 'rain', label: 'Downpour', title: 'Thunderstorm line, 1.3 in/hr core' },
  { id: 'snow', label: 'Blizzard', title: 'Blizzard, 3.5 in/hr core' },
]
const MAX_LOAD = 100_000
const MAX_DAYS_AHEAD = 10

function loadHint(lb: number): string {
  if (lb > 40_000)
    return 'Over 40,000 lb: 35–44 mph wind counts as Severe, 45 mph and up as No Travel.'
  if (lb > 30_000) return 'Over 30,000 lb: wind of 45 mph or more counts as No Travel.'
  return 'At this weight only the standard wind, rain and snow limits apply.'
}

const empty: PlaceValue = { text: '', place: null }

/** Same rule as the API: under a mile apart is the same place. */
const MIN_TRIP_MILES = 1

function milesBetween(a: Place, b: Place): number {
  const rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * rad
  const dLon = (b.lon - a.lon) * rad
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2
  return 2 * 3958.8 * Math.asin(Math.min(1, Math.sqrt(h)))
}

function samePlace(a: PlaceValue, b: PlaceValue): boolean {
  if (a.place && b.place) return milesBetween(a.place, b.place) < MIN_TRIP_MILES
  const norm = (v: PlaceValue) => v.text.trim().toLowerCase().replace(/\s+/g, ' ')
  return norm(a) !== '' && norm(a) === norm(b)
}

type Field = 'origin' | 'destination' | 'departure' | 'load'
export type FormErrors = Partial<Record<Field, string>>

const FIELD_ORDER: Field[] = ['origin', 'destination', 'departure', 'load']

export function TripForm({ busy, onSubmit, search, now = () => new Date() }: Props) {
  const [origin, setOrigin] = useState<PlaceValue>(empty)
  const [destination, setDestination] = useState<PlaceValue>(empty)
  const [departure, setDeparture] = useState(() => toDateTimeLocal(nextHour(now())))
  const [load, setLoad] = useState('34000')
  const [scenario, setScenario] = useState<ScenarioKind | 'off'>('off')
  const [hos, setHos] = useState(true)
  const [errors, setErrors] = useState<FormErrors>({})

  const loadNumber = Number(load)
  const loadValid =
    load.trim() !== '' && Number.isFinite(loadNumber) && loadNumber >= 0 && loadNumber <= MAX_LOAD

  /** Every problem at once, keyed by field, so the driver fixes them in one pass. */
  const validate = (): FormErrors => {
    const found: FormErrors = {}
    if (!origin.text.trim()) found.origin = 'Enter where the trip starts.'
    if (!destination.text.trim()) found.destination = 'Enter where the trip ends.'
    else if (samePlace(origin, destination))
      found.destination =
        'Origin and destination are the same place (less than 1 mile apart). Choose a different destination.'
    if (!loadValid) found.load = `Enter a load weight between 0 and ${formatWeight(MAX_LOAD)}.`
    const when = new Date(departure)
    const current = now()
    if (Number.isNaN(when.getTime())) found.departure = 'Choose a departure date and time.'
    else if (when.getTime() < current.getTime() - 15 * 60_000)
      found.departure = 'Departure is in the past. Pick a later time.'
    else if (when.getTime() > current.getTime() + MAX_DAYS_AHEAD * 86_400_000)
      found.departure = 'Forecasts reach 10 days ahead. Pick an earlier departure.'
    return found
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const found = validate()
    setErrors(found)
    const first = FIELD_ORDER.find((f) => found[f])
    if (first) {
      const el = e.currentTarget as HTMLFormElement
      el.querySelector<HTMLInputElement>(`[name="${first}"]`)?.focus()
      return
    }
    onSubmit({
      origin: origin.place ?? origin.text.trim(),
      destination: destination.place ?? destination.text.trim(),
      departure: new Date(departure).toISOString(),
      load_weight_lb: loadNumber,
      hours_of_service: hos,
      ...(scenario !== 'off' && { scenario }),
    })
  }

  const useExample = () => {
    setOrigin({ text: EXAMPLE.origin.label, place: EXAMPLE.origin })
    setDestination({ text: EXAMPLE.destination.label, place: EXAMPLE.destination })
    setErrors({})
  }

  return (
    <form className="trip-form" onSubmit={handleSubmit} noValidate aria-label="Trip details">
      <div className="itinerary">
        <PlaceInput
          name="origin"
          label="From"
          placeholder="City, address or depot"
          value={origin}
          onChange={setOrigin}
          search={search}
          error={errors.origin}
        />
        <PlaceInput
          name="destination"
          label="To"
          placeholder="City, address or depot"
          value={destination}
          onChange={setDestination}
          search={search}
          error={errors.destination}
        />
        {/* After To for tab order; CSS order puts it on the "To" row, clear of error text. */}
        <div className="swap-anchor">
          <button
            type="button"
            className="swap-button"
            aria-label="Swap origin and destination"
            onClick={() => {
              setOrigin(destination)
              setDestination(origin)
            }}
          >
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <path
                d="M5 2v11M2 10l3 3 3-3M11 14V3M8 6l3-3 3 3"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>
      </div>

      <div className="form-row">
        <div className="field">
          <label htmlFor="departure" className="field-label">
            Departure
          </label>
          <input
            id="departure"
            name="departure"
            className="text-input"
            type="datetime-local"
            value={departure}
            onChange={(e) => setDeparture(e.target.value)}
            required
            aria-invalid={errors.departure ? true : undefined}
            aria-describedby={errors.departure ? 'departure-error' : 'departure-zone'}
          />
          {errors.departure ? (
            <p id="departure-error" className="field-error">
              {errors.departure}
            </p>
          ) : (
            <p id="departure-zone" className="field-note" data-testid="departure-zone">
              Your local time ({localTimeZoneLabel(departure)})
            </p>
          )}
        </div>
        <div className="field">
          <label htmlFor="load" className="field-label">
            Load weight
          </label>
          <div className="input-suffix">
            <input
              id="load"
              name="load"
              className="text-input"
              type="number"
              inputMode="numeric"
              min={0}
              max={MAX_LOAD}
              step={500}
              value={load}
              aria-invalid={!loadValid || Boolean(errors.load)}
              aria-describedby={errors.load ? 'load-error load-hint' : 'load-hint'}
              onChange={(e) => setLoad(e.target.value)}
            />
            <span aria-hidden="true">lb</span>
          </div>
          {errors.load && (
            <p id="load-error" className="field-error">
              {errors.load}
            </p>
          )}
        </div>
      </div>

      <div className="load-presets" role="group" aria-label="Load presets">
        {LOAD_PRESETS.map((lb) => (
          <button
            key={lb}
            type="button"
            className="chip"
            aria-pressed={loadNumber === lb}
            onClick={() => setLoad(String(lb))}
          >
            {formatWeight(lb)}
          </button>
        ))}
      </div>
      <p id="load-hint" className="hint">
        {loadValid
          ? loadHint(loadNumber)
          : `Weight must be between 0 and ${formatWeight(MAX_LOAD)}.`}
      </p>

      <label className="toggle hos-toggle">
        <input
          type="checkbox"
          name="hours_of_service"
          checked={hos}
          onChange={(e) => setHos(e.target.checked)}
          aria-describedby="hos-hint"
        />
        <span>Hours-of-service rest stops</span>
      </label>
      <p id="hos-hint" className="hint">
        {hos
          ? 'Solo driver: a 30-min break after 8 h of driving and a 10-h rest after 11 h push later ETAs (and the weather checked there).'
          : 'Off: ETAs assume non-stop driving (e.g. a team of two drivers).'}
      </p>

      <details className="whatif" data-active={scenario !== 'off'}>
        <summary>
          What-if: simulate a storm
          {scenario !== 'off' && (
            <span className="whatif-on">{SCENARIOS.find((o) => o.id === scenario)?.label} on</span>
          )}
        </summary>
        <p className="hint" id="whatif-hint">
          Calm day, all routes Low? Overlay a synthetic storm on the real forecast to see the risk
          rules at work. It is centred where the fastest route is halfway, at the hour the truck
          gets there; everything else is computed exactly as with real weather, and results are
          marked as simulated.
        </p>
        <div
          className="segmented whatif-options"
          role="radiogroup"
          aria-label="Simulated storm"
          aria-describedby="whatif-hint"
        >
          {SCENARIOS.map((o) => (
            <button
              key={o.id}
              type="button"
              role="radio"
              aria-checked={scenario === o.id}
              className="segment"
              title={o.title}
              onClick={() => setScenario(o.id)}
            >
              {o.label}
            </button>
          ))}
        </div>
      </details>

      {Object.keys(errors).length > 0 && (
        <p className="form-error" role="alert" data-testid="form-errors">
          {Object.keys(errors).length === 1
            ? 'Fix the highlighted field to plan this trip.'
            : `Fix the ${Object.keys(errors).length} highlighted fields to plan this trip.`}
        </p>
      )}

      <div className="form-actions">
        <button type="submit" className="primary-button" disabled={busy}>
          {busy ? 'Planning…' : 'Plan routes'}
        </button>
        <button type="button" className="text-button" onClick={useExample}>
          Try Dallas to Denver
        </button>
      </div>
    </form>
  )
}
