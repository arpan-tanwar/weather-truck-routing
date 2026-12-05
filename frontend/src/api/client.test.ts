import { afterEach, describe, expect, it, vi } from 'vitest'
import { makePlan } from '../test/fixtures'
import { ApiError, describeError, fetchHeatmap, planTrip, searchPlaces } from './client'

afterEach(() => vi.unstubAllGlobals())

function mockFetch(status: number, body: unknown) {
  const fn = vi
    .fn()
    .mockResolvedValue(
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
    )
  vi.stubGlobal('fetch', fn)
  return fn
}

describe('describeError', () => {
  it('prefers the detail message', () => {
    expect(describeError(502, { error: 'upstream_unavailable', detail: 'OSRM is down.' })).toBe(
      'OSRM is down.',
    )
  })

  it('flattens DRF field errors with friendly names', () => {
    expect(
      describeError(400, {
        departure: ['Departure time is in the past.'],
        origin: { lat: ['Ensure this value is less than or equal to 90.'] },
      }),
    ).toBe(
      'Departure: Departure time is in the past. Origin: Ensure this value is less than or equal to 90.',
    )
  })

  it('handles network and unknown failures', () => {
    expect(describeError(0, null)).toMatch(/Cannot reach the server/)
    expect(describeError(500, null)).toMatch(/\(500\)/)
  })
})

describe('requests', () => {
  it('posts the plan request as JSON', async () => {
    const fetchMock = mockFetch(200, { routes: [] })
    await planTrip({
      origin: 'Dallas',
      destination: { label: 'Denver', lat: 39.7, lon: -105 },
      departure: '2030-01-01T00:00:00.000Z',
      load_weight_lb: 1000,
    })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/routes/plan')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toMatchObject({
      origin: 'Dallas',
      load_weight_lb: 1000,
    })
  })

  it('raises ApiError with a readable message', async () => {
    mockFetch(422, { error: 'no_route', detail: 'No drivable route between these points' })
    await expect(
      planTrip({ origin: 'a', destination: 'b', departure: 'x', load_weight_lb: 1 }),
    ).rejects.toMatchObject({ status: 422, message: 'No drivable route between these points' })
  })

  it('survives non-JSON error bodies', async () => {
    mockFetch(500, '<html>oops</html>')
    const err = await fetchHeatmap(makePlan()).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(500)
  })

  it('asks for the heatmap of exactly the planned trip, storm included', async () => {
    const fetchMock = mockFetch(200, {})
    const plan = makePlan()
    plan.scenario = {
      kind: 'snow',
      label: 'Blizzard',
      lon: -98,
      lat: 35,
      peak_time: '2030-01-01T14:00:00Z',
      radius_km: 60,
      peak: 3.5,
      unit: 'in/hr',
    }
    await fetchHeatmap(plan)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/heatmap')
    const sent = JSON.parse(String(init.body)) as Record<string, unknown>
    expect(sent).toEqual({
      lines: plan.corridor,
      departure: plan.request.departure,
      load_weight_lb: 34000,
      scenario: plan.scenario,
      weather_grid: plan.weather_grid,
    })
  })

  it('maps network failures to status 0', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    await expect(searchPlaces('Den')).rejects.toMatchObject({ status: 0 })
  })

  it('encodes geocode queries', async () => {
    const fetchMock = mockFetch(200, { results: [{ label: 'A', lat: 1, lon: 2 }] })
    const results = await searchPlaces('St. Louis, MO')
    expect(results[0]?.label).toBe('A')
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/geocode?q=St.+Louis%2C+MO&limit=6')
  })
})
