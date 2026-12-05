import type { PlanStage } from '../hooks/planStages'

export function LoadingState({
  stage,
  stages,
  note,
}: {
  stage: number
  stages: PlanStage[]
  note: string | null
}) {
  return (
    <div className="loading" role="status" aria-live="polite">
      {note && (
        <p className="loading-note" data-testid="long-trip-note">
          {note}
        </p>
      )}
      <ol className="stage-list">
        {stages.map((s, i) => (
          <li key={s.text} data-state={i < stage ? 'done' : i === stage ? 'active' : 'pending'}>
            {s.text}
          </li>
        ))}
      </ol>
      <div className="skeleton-card" aria-hidden="true" />
      <div className="skeleton-card" aria-hidden="true" />
      <div className="skeleton-card" aria-hidden="true" />
    </div>
  )
}
