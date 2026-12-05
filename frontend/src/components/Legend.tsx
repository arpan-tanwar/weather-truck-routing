import { memo, useMemo } from 'react'
import type { Thresholds } from '../api/types'
import { legendGradient } from '../lib/heatRaster'
import { LEVELS, METRICS, type HeatMetric } from '../lib/risk'

interface Props {
  metric: HeatMetric
  thresholds: Thresholds | null
  heatVisible: boolean
  /** The plan overlays a what-if storm (phones show this here, not as a banner). */
  simulated?: boolean
}

/** Tick labels at the band boundaries (0, Moderate, High, Severe, No Travel). */
function ticks(metric: HeatMetric, thresholds: Thresholds | null): string[] | null {
  if (metric === 'risk' || !thresholds) return null
  const fmt = (v: number) => (metric === 'wind' ? v.toFixed(0) : v.toFixed(2).replace(/0$/, ''))
  return ['0', ...thresholds[metric].map((t) => `${t.inclusive ? '' : '>'}${fmt(t.value)}`)]
}

function LegendImpl({ metric, thresholds, heatVisible, simulated = false }: Props) {
  const meta = METRICS.find((m) => m.id === metric)
  const gradient = useMemo(
    () => legendGradient(metric === 'risk' ? 'levels' : 'continuous'),
    [metric],
  )
  const labels = ticks(metric, thresholds)
  const title = metric === 'risk' ? 'Risk with your load' : `${meta?.label} (${meta?.unit})`
  return (
    <aside className="legend" aria-label="Map legend">
      {simulated && (
        <p className="legend-sim" data-testid="legend-sim">
          Simulated weather
        </p>
      )}
      <ul className="legend-levels" aria-label="Checkpoint risk levels">
        {LEVELS.map((l) => (
          <li key={l.slug} data-level={l.slug}>
            <span className="legend-swatch" aria-hidden="true">
              {l.glyph}
            </span>
            <span className="legend-label">{l.label}</span>
          </li>
        ))}
      </ul>
      {heatVisible && (
        <figure className="heat-scale" data-testid="heat-scale">
          <figcaption className="legend-note">Heatmap: {title.toLowerCase()}</figcaption>
          <div className="heat-bar" style={{ background: gradient }} aria-hidden="true" />
          {labels ? (
            <ol className="heat-ticks" aria-label={`Band limits in ${meta?.unit}`}>
              {labels.map((label, i) => (
                <li key={i} style={{ left: `${i * 20}%` }}>
                  {label}
                </li>
              ))}
            </ol>
          ) : (
            <ol className="heat-ticks heat-ticks-bands" aria-hidden="true">
              {LEVELS.map((l, i) => (
                <li key={l.slug} style={{ left: `${i * 20 + 10}%` }}>
                  {l.label}
                </li>
              ))}
            </ol>
          )}
        </figure>
      )}
    </aside>
  )
}

export const Legend = memo(LegendImpl)
