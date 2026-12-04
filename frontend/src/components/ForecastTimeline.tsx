import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { Checkpoint } from '../api/types'
import { formatDayClock } from '../lib/format'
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
  onRetryHeat?: () => void
  routeId: string
}

function hourTimes(departure: string): string[] {
  const base = new Date(departure)
  base.setUTCMinutes(0, 0, 0)
  return Array.from({ length: HOURS + 1 }, (_, h) =>
    new Date(base.getTime() + h * 3_600_000).toISOString(),
  )
}

function Readout({
  times,
  checkpoints,
  routeId,
}: {
  times: string[]
  checkpoints: Checkpoint[]
  routeId: string
}) {
  const hour = useHour()
  const iso = times[hour] ?? times[0] ?? ''
  const pos = useMemo(() => positionAt(checkpoints, Date.parse(iso)), [checkpoints, iso])
  const levelText = pos?.level ? `, ${levelInfo(pos.level).label} risk` : ''
  const status =
    pos?.status === 'enroute'
      ? `Route ${routeId} truck near mile ${Math.round(pos.mile)}${levelText}`
      : pos?.status === 'arrived'
        ? `Route ${routeId} has arrived`
        : 'Departure hour'
  return (
    <div className="timeline-readout" aria-live="off">
      <span className="readout-time" data-testid="timeline-time">
        {formatDayClock(iso)}
      </span>
      <span className="readout-offset">+{hour} h</span>
      <span className="readout-status">{status}</span>
    </div>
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
  onRetryHeat,
  routeId,
}: Props) {
  const times = useMemo(() => hourTimes(departure), [departure])
  const ribbon = useMemo(() => riskRibbon(checkpoints, times), [checkpoints, times])
  const hour = useHour()
  const [playing, setPlaying] = useState(false)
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
    <section className="timeline" aria-label="Forecast timeline">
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
        <Readout times={times} checkpoints={checkpoints} routeId={routeId} />
        <div className="timeline-controls">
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
          aria-valuetext={`${hour} hours after departure, ${formatDayClock(times[hour] ?? times[0] ?? '')}`}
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
          </span>
          {onRetryHeat && (
            <button type="button" className="text-button" onClick={onRetryHeat}>
              Retry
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
