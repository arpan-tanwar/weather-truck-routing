import { useEffect, useId, useRef, useState } from 'react'
import { searchPlaces } from '../api/client'
import type { Place } from '../api/types'
import { useDebouncedValue } from '../hooks/useDebouncedValue'

export interface PlaceValue {
  text: string
  place: Place | null
}

interface Props {
  label: string
  value: PlaceValue
  onChange: (value: PlaceValue) => void
  placeholder?: string
  /** Inject a search function (tests). */
  search?: (q: string, signal: AbortSignal) => Promise<Place[]>
  name: string
  /** Validation message shown under the field. */
  error?: string | null
}

interface SearchAnswer {
  query: string
  places: Place[]
  failed: boolean
}

const MIN_CHARS = 3
const DEBOUNCE_MS = 280

/** Accessible combobox (WAI-ARIA 1.2 list autocomplete) backed by /api/geocode. */
export function PlaceInput({
  label,
  value,
  onChange,
  placeholder,
  search = searchPlaces,
  name,
  error = null,
}: Props) {
  const id = useId()
  const listId = `${id}-list`
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  // Results are stored with the query they answer, so loading/staleness is derived.
  const [answer, setAnswer] = useState<SearchAnswer>({ query: '', places: [], failed: false })
  const query = useDebouncedValue(value.place ? '' : value.text.trim(), DEBOUNCE_MS)
  const blurTimer = useRef<number | undefined>(undefined)
  const searchable = query.length >= MIN_CHARS

  useEffect(() => {
    if (!searchable) return
    const ctrl = new AbortController()
    search(query, ctrl.signal)
      .then((places) => {
        setAnswer({ query, places, failed: false })
        setActive(places.length ? 0 : -1)
      })
      .catch((err: Error) => {
        if (err.name !== 'AbortError') setAnswer({ query, places: [], failed: true })
      })
    return () => ctrl.abort()
  }, [query, search, searchable])

  const current = searchable && answer.query === query
  const results = current ? answer.places : []
  const failed = current && answer.failed
  const loading = searchable && !current

  const choose = (place: Place) => {
    onChange({ text: place.label, place })
    setOpen(false)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' && results.length) {
      e.preventDefault()
      setOpen(true)
      setActive((a) => (a + 1) % results.length)
    } else if (e.key === 'ArrowUp' && results.length) {
      e.preventDefault()
      setActive((a) => (a <= 0 ? results.length - 1 : a - 1))
    } else if (e.key === 'Enter' && open && active >= 0 && results[active]) {
      e.preventDefault()
      choose(results[active])
    } else if (e.key === 'Escape') {
      setOpen(false)
    }
  }

  const showList = open && !value.place && value.text.trim().length >= MIN_CHARS
  const activeId = active >= 0 ? `${id}-opt-${active}` : undefined

  return (
    <div className="place-field">
      <label htmlFor={id} className="field-label">
        {label}
      </label>
      <input
        id={id}
        name={name}
        className="text-input"
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={showList}
        aria-controls={listId}
        aria-activedescendant={showList ? activeId : undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : undefined}
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        value={value.text}
        onChange={(e) => {
          onChange({ text: e.target.value, place: null })
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => {
          blurTimer.current = window.setTimeout(() => setOpen(false), 120)
        }}
        onKeyDown={onKeyDown}
      />
      {error && (
        <p id={`${id}-error`} className="field-error">
          {error}
        </p>
      )}
      {showList && (
        <ul id={listId} role="listbox" aria-label={`${label} suggestions`} className="place-list">
          {loading && results.length === 0 && <li className="place-note">Searching…</li>}
          {!loading && failed && (
            <li className="place-note">Search is unavailable. Type a full place name.</li>
          )}
          {!loading && !failed && results.length === 0 && (
            <li className="place-note">No matches yet. Keep typing.</li>
          )}
          {results.map((p, i) => (
            <li
              key={`${p.label}-${i}`}
              id={`${id}-opt-${i}`}
              role="option"
              aria-selected={i === active}
              className="place-option"
              onMouseDown={(e) => {
                e.preventDefault()
                window.clearTimeout(blurTimer.current)
                choose(p)
              }}
              onMouseEnter={() => setActive(i)}
            >
              <span className="place-name">{p.name ?? p.label}</span>
              {p.detail && <span className="place-detail">{p.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
