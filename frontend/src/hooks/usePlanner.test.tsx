import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, fetchHeatmap, planTrip } from '../api/client'
import type { HeatmapResponse, PlanResponse } from '../api/types'
import { LONG_TRIP, makeHeatmap, makePlan, SHORT_TRIP } from '../test/fixtures'
import { planProgress } from './planStages'
import { usePlanner } from './usePlanner'

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>()
  return { ...actual, planTrip: vi.fn(), fetchHeatmap: vi.fn() }
})

const plan = vi.mocked(planTrip)
const heatmap = vi.mocked(fetchHeatmap)

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const NO_ROUTE = new ApiError(422, 'No drivable road route found between these places.', {
  error: 'no_route',
})

beforeEach(() => {
  plan.mockReset()
  heatmap.mockReset()
})

afterEach(() => vi.useRealTimers())

describe('usePlanner', () => {
  it('keeps the previous plan available while a new one loads', async () => {
    const first = makePlan()
    const pending = deferred<PlanResponse>()
    plan.mockResolvedValueOnce(first).mockReturnValueOnce(pending.promise)
    heatmap.mockResolvedValue(makeHeatmap())
    const { result } = renderHook(() => usePlanner())
    await act(() => result.current.submit(SHORT_TRIP))
    act(() => void result.current.submit(LONG_TRIP))
    expect(result.current.plan).toMatchObject({ status: 'loading', previous: first })
    await act(async () => {
      pending.resolve(makePlan())
      await pending.promise
    })
    expect(result.current.plan.status).toBe('success')
  })

  it('keeps the previous plan and its heatmap when a re-plan fails', async () => {
    const first = makePlan()
    const firstHeat = makeHeatmap()
    plan.mockResolvedValueOnce(first).mockRejectedValueOnce(NO_ROUTE)
    heatmap.mockResolvedValueOnce(firstHeat)
    const { result } = renderHook(() => usePlanner())

    await act(() => result.current.submit(SHORT_TRIP))
    expect(result.current.heat).toEqual({ status: 'success', data: firstHeat })

    await act(() => result.current.submit(LONG_TRIP))
    expect(result.current.plan).toMatchObject({ status: 'error', previous: first })
    // The heatmap still belongs to the plan on screen: no blank map, no retry needed.
    expect(result.current.heat).toEqual({ status: 'success', data: firstHeat })
    expect(heatmap).toHaveBeenCalledTimes(1)
  })

  it('lets the previous heatmap finish loading while a failing re-plan runs', async () => {
    const first = makePlan()
    const firstHeat = makeHeatmap()
    const slowHeat = deferred<HeatmapResponse>()
    plan.mockResolvedValueOnce(first).mockRejectedValueOnce(NO_ROUTE)
    heatmap.mockReturnValueOnce(slowHeat.promise)
    const { result } = renderHook(() => usePlanner())

    act(() => void result.current.submit(SHORT_TRIP))
    await waitFor(() => expect(result.current.heat.status).toBe('loading'))
    await act(() => result.current.submit(LONG_TRIP))
    await act(async () => slowHeat.resolve(firstHeat))
    expect(result.current.plan).toMatchObject({ status: 'error', previous: first })
    expect(result.current.heat).toEqual({ status: 'success', data: firstHeat })
  })

  it('replaces the heatmap only when a new plan succeeds', async () => {
    const first = makePlan()
    const second: PlanResponse = { ...makePlan(), warnings: ['second'] }
    const secondHeat = { ...makeHeatmap(), warnings: ['second'] }
    const pending = deferred<PlanResponse>()
    plan.mockResolvedValueOnce(first).mockReturnValueOnce(pending.promise)
    heatmap.mockResolvedValueOnce(makeHeatmap()).mockResolvedValueOnce(secondHeat)
    const { result } = renderHook(() => usePlanner())

    await act(() => result.current.submit(SHORT_TRIP))
    act(() => void result.current.submit(SHORT_TRIP))
    expect(result.current.plan.status).toBe('loading')
    expect(result.current.heat.status).toBe('success') // untouched while the plan loads
    await act(async () => pending.resolve(second))
    await waitFor(() =>
      expect(result.current.heat).toEqual({ status: 'success', data: secondHeat }),
    )
    expect(heatmap).toHaveBeenLastCalledWith(second, expect.any(AbortSignal))
  })

  it('retries the heatmap by itself after a per-minute quota error', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const busy = new ApiError(503, 'Open-Meteo is busy.', {
      error: 'upstream_busy',
      retry_after_s: 30,
    })
    const heat = makeHeatmap()
    plan.mockResolvedValueOnce(makePlan())
    heatmap.mockRejectedValueOnce(busy).mockResolvedValueOnce(heat)
    const { result } = renderHook(() => usePlanner())

    await act(() => result.current.submit(SHORT_TRIP))
    const failed = result.current.heat
    expect(failed).toMatchObject({ status: 'error', message: 'Open-Meteo is busy.' })
    expect(failed.status === 'error' && failed.retryAt).toBeGreaterThan(Date.now() + 29_000)

    await act(async () => vi.advanceTimersByTime(30_000))
    await waitFor(() => expect(result.current.heat).toEqual({ status: 'success', data: heat }))
    expect(heatmap).toHaveBeenCalledTimes(2)
  })

  it('does not schedule a retry for other failures', async () => {
    plan.mockResolvedValueOnce(makePlan())
    heatmap.mockRejectedValueOnce(new ApiError(502, 'Open-Meteo is unavailable.', null))
    const { result } = renderHook(() => usePlanner())
    await act(() => result.current.submit(SHORT_TRIP))
    expect(result.current.heat).toEqual({
      status: 'error',
      message: 'Open-Meteo is unavailable.',
      retryAt: null,
    })
  })
})

describe('planProgress', () => {
  it('spaces out the stages of a long trip and explains why', () => {
    const short = planProgress(SHORT_TRIP)
    const long = planProgress(LONG_TRIP)
    expect(short.note).toBeNull()
    expect(long.note).toMatch(/^Long trip \(about 2,200 mi in a straight line\)/)
    expect(long.stages.map((s) => s.text)).toEqual(short.stages.map((s) => s.text))
    expect(long.stages.at(-1)?.afterMs).toBeGreaterThan(short.stages.at(-1)?.afterMs ?? 0)
  })

  it('cannot judge typed (not yet geocoded) places', () => {
    expect(
      planProgress({ ...LONG_TRIP, origin: 'Seattle', destination: 'Atlanta' }).note,
    ).toBeNull()
  })
})
