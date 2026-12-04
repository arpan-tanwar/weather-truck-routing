import type { RouteSummary } from '../api/types'
import { LEVELS } from '../lib/risk'

interface Props {
  miles: RouteSummary['miles_by_level']
}

/** Stacked bar of miles per risk level; the text alternative lists every non-zero level. */
export function RiskBar({ miles }: Props) {
  const segments = [
    ...LEVELS.map((l) => ({
      key: l.slug,
      label: l.label,
      value: miles[l.slug],
      color: `var(${l.colorVar})`,
    })),
    { key: 'unknown', label: 'Unknown', value: miles.unknown, color: 'var(--risk-unknown)' },
  ].filter((s) => s.value > 0)
  const total = segments.reduce((sum, s) => sum + s.value, 0) || 1
  const description = segments.map((s) => `${s.label} ${s.value.toFixed(1)} mi`).join(', ')

  return (
    <div className="risk-bar" role="img" aria-label={`Miles by risk level: ${description}`}>
      {segments.map((s) => (
        <span
          key={s.key}
          className="risk-bar-seg"
          data-level={s.key}
          style={{ flexGrow: s.value / total, background: s.color }}
          title={`${s.label}: ${s.value.toFixed(1)} mi`}
        />
      ))}
    </div>
  )
}
