import type { ApiErrorBody, HeatmapResponse, Place, PlanRequest, PlanResponse } from './types'

const BASE = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, '')

export class ApiError extends Error {
  readonly status: number
  readonly body: ApiErrorBody | null

  constructor(status: number, message: string, body: ApiErrorBody | null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
  }
}

const FIELD_NAMES: Record<string, string> = {
  origin: 'Origin',
  destination: 'Destination',
  departure: 'Departure',
  load_weight_lb: 'Load weight',
  non_field_errors: 'Trip',
}

/** Turn a DRF error body into one readable sentence. */
export function describeError(status: number, body: ApiErrorBody | null): string {
  if (body?.detail && typeof body.detail === 'string') return body.detail
  if (body && typeof body === 'object') {
    const parts: string[] = []
    for (const [field, value] of Object.entries(body)) {
      if (field === 'error') continue
      const messages = flatten(value)
      if (messages.length) parts.push(`${FIELD_NAMES[field] ?? field}: ${messages.join(' ')}`)
    }
    if (parts.length) return parts.join(' ')
  }
  if (status === 0) return 'Cannot reach the server. Check your connection and try again.'
  return `The server responded with an error (${status}). Try again in a moment.`
}

function flatten(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(flatten)
  if (value && typeof value === 'object') return Object.values(value).flatMap(flatten)
  return []
}

function parseJson(text: string): unknown {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...init.headers },
    })
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err
    throw new ApiError(0, describeError(0, null), null)
  }
  const body = parseJson(await res.text())
  if (!res.ok) {
    const errBody = (body as ApiErrorBody | null) ?? null
    throw new ApiError(res.status, describeError(res.status, errBody), errBody)
  }
  return body as T
}

export function planTrip(req: PlanRequest, signal?: AbortSignal): Promise<PlanResponse> {
  return request<PlanResponse>('/api/routes/plan', {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  })
}

/**
 * The corridor forecast for a plan: same lines, departure, load, storm (if any)
 * and weather lattice, so heatmap nodes reuse the forecasts the plan fetched.
 */
export function fetchHeatmap(plan: PlanResponse, signal?: AbortSignal): Promise<HeatmapResponse> {
  const body = {
    lines: plan.corridor,
    departure: plan.request.departure,
    load_weight_lb: plan.request.load_weight_lb,
    scenario: plan.scenario,
    weather_grid: plan.weather_grid,
  }
  return request<HeatmapResponse>('/api/heatmap', {
    method: 'POST',
    body: JSON.stringify(body),
    signal,
  })
}

export async function searchPlaces(query: string, signal?: AbortSignal): Promise<Place[]> {
  const params = new URLSearchParams({ q: query, limit: '6' })
  const data = await request<{ results: Place[] }>(`/api/geocode?${params}`, { signal })
  return data.results
}
