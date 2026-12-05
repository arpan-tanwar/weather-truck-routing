import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { Checkpoint, RouteStop } from '../api/types'
import { formatDayClockZone, formatDuration } from '../lib/format'
import { hourStore, useHour } from '../lib/hourStore'
import { levelInfo, METRICS, type HeatMetric } from '../lib/risk'
import { positionAt, riskRibbon } from '../lib/timeline'

export const HOURS = 48
const PLAY_STEP_MS = 380

interface Props {
  departure: string
  checkpoints: Checkpoint[]
  metric: HeatMetric
  onMetricChange: (m: HeatMetric) => void
  heatVisible: boolean
  onHeatVisibleChange: (v: boolean) => void
  heatStatus: 'idle' | 'loading' | 'success' | 'error'
  /** Why the corridor forecast failed, or a notice about it (e.g. stale data). */
  heatMessage?: string | null
  /** When a failed heatmap is fetched again automatically (epoch ms), if it will be. */
  heatRetryAt?: number | null
  onRetryHeat?: () => void
  routeId: string
  /** Hours-of-service stops of the selected route. */
  stops?: RouteStop[]
}

const NO_STOPS: RouteStop[] = []

function hourTimes(departure: string): string[] {
  const base = new Date(departure)
  base.setUTCMinutes(0, 0, 0)
  return Array.from({ length: HOURS + 1 }, (_, h) =>
    new Date(base.getTime() + h * 3_600_000).toISOString(),
  )
}

function statusText(pos: ReturnType<typeof positionAt>, routeId: string): string {
  if (pos?.status === 'resting' && pos.stop) {
    const what = pos.stop.kind === 'rest' ? 'Off-duty rest' : 'Break'
    const length = formatDuration((Date.parse(pos.stop.end) - Date.parse(pos.stop.start)) / 1000)
    return `Route ${routeId}: ${what} (${length}) at mile ${Math.round(pos.mile)}`
  }
  if (pos?.status === 'enroute') {
    const levelText = pos.level ? `, ${levelInfo(pos.level).label} risk` : ''
    if (pos.mile < 0.5) return `Route ${routeId} departs${levelText}`
    return `Route ${routeId} truck near mile ${Math.round(pos.mile)}${levelText}`
  }
  if (pos?.status === 'arrived') return `Route ${routeId} has arrived`
  return 'Departure hour'
}

function Readout({
  times,
  checkpoints,
  routeId,
  stops,
}: {
  times: string[]
  checkpoints: Checkpoint[]
  routeId: string
  stops: RouteStop[]
}) {
  const hour = useHour()
  const iso = times[hour] ?? times[0] ?? ''
  // The departure hour starts on the hour; the truck is read at the departure itself.
  const departs = checkpoints[0] ? Date.parse(checkpoints[0].eta) : 0
  const pos = useMemo(
    () => positionAt(checkpoints, Math.max(Date.parse(iso), departs), stops),
    [checkpoints, iso, stops, departs],
  )
  const status = statusText(pos, routeId)
  return (
    <div className="timeline-readout" aria-live="off">
      {/* One zone for the whole timeline (the viewer's), unlike checkpoint ETAs. */}
      <span className="readout-time" data-testid="timeline-time" title="Your time zone">
        {formatDayClockZone(iso)}
      </span>
      <span className="readout-zone">your time</span>
      <span className="readout-offset">+{hour} h</span>
      <span className="readout-status" data-testid="timeline-status">
        {status}
      </span>
    </div>
  )
}

/** "Retrying in 42 s." ticking once a second until the automatic retry. */
function RetryCountdown({ at }: { at: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])
  const seconds = Math.max(0, Math.ceil((at - now) / 1000))
  return (
    <span data-testid="heat-retry-countdown">
      {seconds > 0 ? `Retrying by itself in ${seconds} s.` : 'Retrying…'}
    </span>
  )
}

function ForecastTimelineImpl({
  departure,
  checkpoints,
  metric,
  onMetricChange,
  heatVisible,
  onHeatVisibleChange,
  heatStatus,
  heatMessage,
  heatRetryAt = null,
  onRetryHeat,
  routeId,
  stops = NO_STOPS,
}: Props) {
  const times = useMemo(() => hourTimes(departure), [departure])
  const ribbon = useMemo(() => riskRibbon(checkpoints, times, stops), [checkpoints, times, stops])
  const hour = useHour()
  const [playing, setPlaying] = useState(false)
  // Phones: layer controls fold away so the timeline leaves room for the map.
  const [expanded, setExpanded] = useState(false)
  const raf = useRef<number | null>(null)

  useEffect(() => {
    if (!playing) return
    let last = performance.now()
    const tick = (now: number) => {
      if (now - last >= PLAY_STEP_MS) {
        last = now
        const next = hourStore.get() + 1
        if (next > HOURS) {
          setPlaying(false)
          return
        }
        hourStore.set(next)
      }
      raf.current = requestAnimationFrame(tick)
    }
    raf.current = requestAnimationFrame(tick)
    return () => {
      if (raf.current !== null) cancelAnimationFrame(raf.current)
    }
  }, [playing])

  const togglePlay = () => {
    if (!playing && hourStore.get() >= HOURS) hourStore.set(0)
    setPlaying((p) => !p)
  }

  const arrivalHour = ribbon.findLastIndex((l) => l !== null)

  return (
    <section className="timeline" aria-label="Forecast timeline" data-expanded={expanded}>
      <div className="timeline-top">
        <button
          type="button"
          className="play-button"
          onClick={togglePlay}
          aria-label={playing ? 'Pause forecast animation' : 'Play forecast animation'}
          data-testid="play-button"
        >
          {playing ? (
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <rect x="3" y="2" width="3.5" height="12" rx="1" fill="currentColor" />
              <rect x="9.5" y="2" width="3.5" height="12" rx="1" fill="currentColor" />
            </svg>
          ) : (
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path d="M4 2.5v11l9.5-5.5z" fill="currentColor" />
            </svg>
          )}
        </button>
        <Readout times={times} checkpoints={checkpoints} routeId={routeId} stops={stops} />
        <button
          type="button"
          className="timeline-more"
          aria-expanded={expanded}
          aria-controls="timeline-controls"
          onClick={() => setExpanded((v) => !v)}
        >
          Layers
        </button>
        <div className="timeline-controls" id="timeline-controls">
          <div className="segmented segmented-small" role="radiogroup" aria-label="Heatmap layer">
            {METRICS.map((m) => (
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={metric === m.id}
                className="segment"
                onClick={() => {
                  onMetricChange(m.id)
                  onHeatVisibleChange(true)
                }}
              >
                {m.label}
              </button>
            ))}
          </div>
          <label className="toggle">
            <input
              type="checkbox"
              checked={heatVisible}
              onChange={(e) => onHeatVisibleChange(e.target.checked)}
            />
            <span>Heatmap</span>
          </label>
        </div>
      </div>

      <div className="scrubber">
        <div className="ribbon" aria-hidden="true">
          {ribbon.map((level, h) => (
            <span
              key={h}
              className="ribbon-cell"
              data-level={level ?? 'none'}
              data-arrival={h === arrivalHour || undefined}
            />
          ))}
        </div>
        <input
          type="range"
          className="hour-slider"
          min={0}
          max={HOURS}
          step={1}
          value={hour}
          aria-label="Forecast hour after departure"
          aria-valuetext={`${hour} hours after departure, ${formatDayClockZone(times[hour] ?? times[0] ?? '')}`}
          data-testid="hour-slider"
          onChange={(e) => {
            setPlaying(false)
            hourStore.set(Number(e.target.value))
          }}
        />
        <div className="scale" aria-hidden="true">
          {[0, 12, 24, 36, 48].map((h) => (
            <span key={h} style={{ left: `${(h / HOURS) * 100}%` }}>
              {h === 0 ? 'Depart' : `+${h}h`}
            </span>
          ))}
        </div>
      </div>
      {heatStatus === 'loading' && (
        <p className="timeline-note">Loading the 48-hour corridor forecast…</p>
      )}
      {heatStatus === 'error' && (
        <p className="timeline-note timeline-note-error" role="status">
          <span>
            Corridor heatmap unavailable{heatMessage ? `: ${heatMessage}` : '.'} Routes, checkpoints
            and the recommendation above are complete.
            {heatRetryAt !== null && (
              <>
                {' '}
                <RetryCountdown at={heatRetryAt} />
              </>
            )}
          </span>
          {onRetryHeat && (
            <button type="button" className="text-button" onClick={onRetryHeat}>
              {heatRetryAt !== null ? 'Retry now' : 'Retry'}
            </button>
          )}
        </p>
      )}
      {heatStatus === 'success' && heatMessage && (
        <p className="timeline-note" role="status">
          {heatMessage}
        </p>
      )}
    </section>
  )
}

export const ForecastTimeline = memo(ForecastTimelineImpl)
