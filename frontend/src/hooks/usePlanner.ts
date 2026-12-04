import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, fetchHeatmap, planTrip } from '../api/client'
import type { HeatmapResponse, PlanRequest, PlanResponse } from '../api/types'

/** Messages shown while the single plan request runs, timed to its real phases. */
export const PLAN_STAGES: ReadonlyArray<{ afterMs: number; text: string }> = [
  { afterMs: 0, text: 'Finding three distinct routes' },
  { afterMs: 1400, text: 'Sampling checkpoints every 10, 25 and 50 miles' },
  { afterMs: 2800, text: "Fetching each checkpoint's forecast for the hour you arrive" },
  { afterMs: 5000, text: 'Scoring routes against the risk and load rules' },
]

export type PlanState =
  | { status: 'idle' }
  | { status: 'loading'; stage: number }
  | { status: 'success'; plan: PlanResponse }
  | { status: 'error'; message: string; previous: PlanResponse | null }

export type HeatState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'success'; data: HeatmapResponse }
  | { status: 'error'; message: string }

export function usePlanner() {
  const [plan, setPlan] = useState<PlanState>({ status: 'idle' })
  const [heat, setHeat] = useState<HeatState>({ status: 'idle' })
  const controller = useRef<AbortController | null>(null)
  const timers = useRef<number[]>([])
  const lastPlan = useRef<PlanResponse | null>(null)

  const clearTimers = () => {
    for (const t of timers.current) window.clearTimeout(t)
    timers.current = []
  }

  useEffect(
    () => () => {
      controller.current?.abort()
      clearTimers()
    },
    [],
  )

  /** Fetch the corridor forecast; a failure leaves routes and checkpoints untouched. */
  const loadHeat = useCallback(async (result: PlanResponse, signal: AbortSignal) => {
    setHeat({ status: 'loading' })
    try {
      const data = await fetchHeatmap(result, signal)
      setHeat({ status: 'success', data })
    } catch (err) {
      if ((err as Error).name === 'AbortError') return
      setHeat({
        status: 'error',
        message: err instanceof ApiError ? err.message : 'The corridor forecast could not load.',
      })
    }
  }, [])

  const submit = useCallback(
    async (req: PlanRequest) => {
      controller.current?.abort()
      clearTimers()
      const ctrl = new AbortController()
      controller.current = ctrl

      setPlan({ status: 'loading', stage: 0 })
      setHeat({ status: 'idle' })
      PLAN_STAGES.forEach((stage, i) => {
        if (i === 0) return
        timers.current.push(
          window.setTimeout(() => setPlan({ status: 'loading', stage: i }), stage.afterMs),
        )
      })

      let result: PlanResponse
      try {
        result = await planTrip(req, ctrl.signal)
      } catch (err) {
        if ((err as Error).name === 'AbortError') return
        clearTimers()
        setPlan({
          status: 'error',
          message:
            err instanceof ApiError ? err.message : 'Something went wrong planning this trip.',
          previous: lastPlan.current,
        })
        return
      }
      clearTimers()
      lastPlan.current = result
      setPlan({ status: 'success', plan: result })

      // Heatmap loads after the routes so the map is useful immediately.
      await loadHeat(result, ctrl.signal)
    },
    [loadHeat],
  )

  /** Ask for the corridor forecast again (after a failure), keeping the plan as is. */
  const retryHeat = useCallback(() => {
    const current = lastPlan.current
    const ctrl = controller.current
    if (current && ctrl && !ctrl.signal.aborted) void loadHeat(current, ctrl.signal)
  }, [loadHeat])

  return { plan, heat, submit, retryHeat }
}
