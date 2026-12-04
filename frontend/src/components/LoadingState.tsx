import { PLAN_STAGES } from '../hooks/usePlanner'

export function LoadingState({ stage }: { stage: number }) {
  return (
    <div className="loading" role="status" aria-live="polite">
      <ol className="stage-list">
        {PLAN_STAGES.map((s, i) => (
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
