import { useState } from 'react'
import type { Place, PlanRequest } from '../api/types'
import { formatWeight, nextHour, toDateTimeLocal } from '../lib/format'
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
const MAX_LOAD = 100_000
const MAX_DAYS_AHEAD = 10

function loadHint(lb: number): string {
  if (lb > 40_000)
    return 'Over 40,000 lb: 35–44 mph wind counts as Severe, 45 mph and up as No Travel.'
  if (lb > 30_000) return 'Over 30,000 lb: wind of 45 mph or more counts as No Travel.'
  return 'At this weight only the standard wind, rain and snow limits apply.'
}

const empty: PlaceValue = { text: '', place: null }

export function TripForm({ busy, onSubmit, search, now = () => new Date() }: Props) {
  const [origin, setOrigin] = useState<PlaceValue>(empty)
  const [destination, setDestination] = useState<PlaceValue>(empty)
  const [departure, setDeparture] = useState(() => toDateTimeLocal(nextHour(now())))
  const [load, setLoad] = useState('34000')
  const [error, setError] = useState<string | null>(null)

  const loadNumber = Number(load)
  const loadValid =
    load.trim() !== '' && Number.isFinite(loadNumber) && loadNumber >= 0 && loadNumber <= MAX_LOAD

  const validate = (): string | null => {
    if (!origin.text.trim()) return 'Enter where the trip starts.'
    if (!destination.text.trim()) return 'Enter where the trip ends.'
    if (!loadValid) return `Enter a load weight between 0 and ${formatWeight(MAX_LOAD)}.`
    const when = new Date(departure)
    if (Number.isNaN(when.getTime())) return 'Choose a departure date and time.'
    const current = now()
    if (when.getTime() < current.getTime() - 15 * 60_000)
      return 'Departure is in the past. Pick a later time.'
    if (when.getTime() > current.getTime() + MAX_DAYS_AHEAD * 86_400_000)
      return 'Forecasts reach 10 days ahead. Pick an earlier departure.'
    return null
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const problem = validate()
    setError(problem)
    if (problem) return
    onSubmit({
      origin: origin.place ?? origin.text.trim(),
      destination: destination.place ?? destination.text.trim(),
      departure: new Date(departure).toISOString(),
      load_weight_lb: loadNumber,
    })
  }

  const useExample = () => {
    setOrigin({ text: EXAMPLE.origin.label, place: EXAMPLE.origin })
    setDestination({ text: EXAMPLE.destination.label, place: EXAMPLE.destination })
    setError(null)
  }

  return (
    <form className="trip-form" onSubmit={handleSubmit} noValidate aria-label="Trip details">
      <div className="itinerary">
        <span className="itinerary-line" aria-hidden="true" />
        <PlaceInput
          name="origin"
          label="From"
          placeholder="City, address or depot"
          value={origin}
          onChange={setOrigin}
          search={search}
        />
        <PlaceInput
          name="destination"
          label="To"
          placeholder="City, address or depot"
          value={destination}
          onChange={setDestination}
          search={search}
        />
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
          />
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
              aria-invalid={!loadValid}
              aria-describedby="load-hint"
              onChange={(e) => setLoad(e.target.value)}
            />
            <span aria-hidden="true">lb</span>
          </div>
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

      {error && (
        <p className="form-error" role="alert">
          {error}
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
