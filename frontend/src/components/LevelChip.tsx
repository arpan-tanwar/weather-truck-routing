import type { LevelSlug } from '../api/types'
import { levelInfo } from '../lib/risk'

export function LevelChip({
  level,
  compact = false,
}: {
  level: LevelSlug | null
  compact?: boolean
}) {
  if (!level) {
    return (
      <span className="level-chip" data-level="unknown">
        <span aria-hidden="true">?</span>
        {!compact && 'No data'}
      </span>
    )
  }
  const info = levelInfo(level)
  return (
    <span className="level-chip" data-level={level} title={info.label}>
      <span aria-hidden="true" className="level-glyph">
        {info.glyph}
      </span>
      {compact ? <span className="sr-only">{info.label}</span> : info.label}
    </span>
  )
}
