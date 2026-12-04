import { memo } from 'react'
import type { Thresholds } from '../api/types'
import { LEVELS, METRICS, type HeatMetric } from '../lib/risk'

interface Props {
  metric: HeatMetric
  thresholds: Thresholds | null
  heatVisible: boolean
}

function LegendImpl({ metric, thresholds, heatVisible }: Props) {
  const meta = METRICS.find((m) => m.id === metric)
  const limits = metric !== 'risk' && thresholds ? thresholds[metric] : null
  return (
    <aside className="legend" aria-label="Risk legend">
      <ul className="legend-levels">
        {LEVELS.map((l, i) => (
          <li key={l.slug} data-level={l.slug}>
            <span className="legend-swatch" aria-hidden="true">
              {l.glyph}
            </span>
            <span className="legend-label">{l.label}</span>
            {limits && i > 0 && limits[i - 1] && (
              <span className="legend-limit">
                {limits[i - 1]?.inclusive ? '≥' : '>'}
                {limits[i - 1]?.value}
              </span>
            )}
          </li>
        ))}
      </ul>
      {heatVisible && (
        <p className="legend-note">
          {metric === 'risk'
            ? 'Heatmap: overall risk with your load applied'
            : `Heatmap: ${meta?.label.toLowerCase()} in ${meta?.unit}`}
        </p>
      )}
    </aside>
  )
}

export const Legend = memo(LegendImpl)
