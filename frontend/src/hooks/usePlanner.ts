import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, fetchHeatmap, planTrip } from '../api/client'
import type { HeatmapResponse, PlanRequest, PlanResponse } from '../api/types'
import { planProgress, type PlanProgress } from './planStages'

export type PlanState =
  | { status: 'idle' }
  /** ``previous``: the last plan that succeeded, still shown (dimmed) while loading. */
  | ({ status: 'loading'; stage: number; previous: PlanResponse | null } & PlanProgress)
  | { status: 'success'; plan: PlanResponse }
  | { status: 'error'; message: string; previous: PlanResponse | null }

export type HeatState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'success'; data: HeatmapResponse }
  /** ``retryAt``: when the heatmap is fetched again by itself (epoch ms), if it will be. */
  | { status: 'error'; message: string; retryAt: number | null }

/** Automatic retries per plan when Open-Meteo's per-minute quota says "come back later". */
export const MAX_AUTO_RETRIES = 2

function retryAfterMs(err: unknown): number | null {
  if (!(err instanceof ApiError) || err.status !== 503) return null
  const seconds = Number(err.body?.retry_after_s)
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
}

/**
 * Plan requests and the corridor heatmap that follows each plan.
 *
 * The heatmap always belongs to the last plan that *succeeded*: a new request
 * leaves it and that plan (``previous``) on screen while it loads, so if the new
 * plan fails, nothing has changed. Only a successful plan replaces them.
 */
export function usePlanner() {
  const [plan, setPlan] = useState<PlanState>({ status: 'idle' })
  const [heat, setHeat] = useState<HeatState>({ status: 'idle' })
  const planCtrl = useRef<AbortController | null>(null)
  const heatCtrl = useRef<AbortController | null>(null)
  const stageTimers = useRef<number[]>([])
  const retryTimer = useRef<number | null>(null)
  const autoRetries = useRef(0)
  const lastPlan = useRef<PlanResponse | null>(null)

  const clearStageTimers = () => {
    for (const t of stageTimers.current) window.clearTimeout(t)
    stageTimers.current = []
  }
  const clearRetry = () => {
    if (retryTimer.current !== null) window.clearTimeout(retryTimer.current)
    retryTimer.current = null
  }

  useEffect(
    () => () => {
      planCtrl.current?.abort()
      heatCtrl.current?.abort()
      clearStageTimers()
      clearRetry()
    },
    [],
  )

  /** Fetch the corridor forecast for ``result``; a failure leaves the plan untouched. */
  const loadHeat = useCallback((result: PlanResponse) => {
    async function load(): Promise<void> {
      clearRetry()
      heatCtrl.current?.abort()
      const ctrl = new AbortController()
      heatCtrl.current = ctrl
      setHeat({ status: 'loading' })
      try {
        const data = await fetchHeatmap(result, ctrl.signal)
        setHeat({ status: 'success', data })
      } catch (err) {
        if ((err as Error).name === 'AbortError' || ctrl.signal.aborted) return
        const wait = retryAfterMs(err)
        const auto = wait !== null && autoRetries.current < MAX_AUTO_RETRIES
        setHeat({
          status: 'error',
          message: err instanceof ApiError ? err.message : 'The corridor forecast could not load.',
          retryAt: auto ? Date.now() + wait : null,
        })
        if (auto) {
          autoRetries.current += 1
          retryTimer.current = window.setTimeout(() => {
            if (lastPlan.current === result) void load()
          }, wait)
        }
      }
    }
    return load()
  }, [])

  const submit = useCallback(
    async (req: PlanRequest) => {
      planCtrl.current?.abort()
      clearStageTimers()
      const ctrl = new AbortController()
      planCtrl.current = ctrl

      const progress = planProgress(req)
      const previous = lastPlan.current
      setPlan({ status: 'loading', stage: 0, previous, ...progress })
      progress.stages.forEach((stage, i) => {
        if (i === 0) return
        stageTimers.current.push(
          window.setTimeout(
            () => setPlan({ status: 'loading', stage: i, previous, ...progress }),
            stage.afterMs,
          ),
        )
      })

      let result: PlanResponse
      try {
        result = await planTrip(req, ctrl.signal)
      } catch (err) {
        if ((err as Error).name === 'AbortError' || ctrl.signal.aborted) return
        clearStageTimers()
        // The previous plan and its heatmap (or its pending fetch) stay as they were.
        setPlan({
          status: 'error',
          message:
            err instanceof ApiError ? err.message : 'Something went wrong planning this trip.',
          previous: lastPlan.current,
        })
        return
      }
      if (ctrl.signal.aborted) return
      clearStageTimers()
      lastPlan.current = result
      autoRetries.current = 0
      setPlan({ status: 'success', plan: result })
      // The heatmap loads after the routes so the map is useful immediately.
      await loadHeat(result)
    },
    [loadHeat],
  )

  /** Ask for the corridor forecast again (after a failure), keeping the plan as is. */
  const retryHeat = useCallback(() => {
    if (lastPlan.current) void loadHeat(lastPlan.current)
  }, [loadHeat])

  return { plan, heat, submit, retryHeat }
}
