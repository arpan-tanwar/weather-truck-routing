import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { ApiError, fetchHeatmap, planTrip } from './api/client'
import type { PlanResponse } from './api/types'
import { makeHeatmap, makePlan } from './test/fixtures'

vi.mock('./map/MapView', () => ({
  MapView: ({ plan }: { plan: PlanResponse | null }) => (
    <div data-testid="map" data-plan={plan ? plan.request.departure : 'none'} />
  ),
}))
vi.mock('./api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api/client')>()
  return { ...actual, planTrip: vi.fn(), fetchHeatmap: vi.fn() }
})

const plan = vi.mocked(planTrip)
const heatmap = vi.mocked(fetchHeatmap)

/** The example plan, but at 50 mi the risk rules recommend Route C instead of B. */
function planWithIntervalFlip(): PlanResponse {
  const p = makePlan()
  const fifty = p.analyses['50']
  if (fifty)
    fifty.recommendation = { ...fifty.recommendation, route_id: 'C', ranking: ['C', 'B', 'A'] }
  return p
}

function narrowScreen(narrow: boolean, reducedMotion = false) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width')
      ? narrow
      : query.includes('reduced-motion')
        ? reducedMotion
        : false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
}

async function planExample() {
  await userEvent.click(screen.getByRole('button', { name: 'Try Dallas to Denver' }))
  await userEvent.click(screen.getByRole('button', { name: 'Plan routes' }))
  await screen.findByTestId('recommendation-title')
}

const selected = () =>
  screen.getAllByTestId(/^route-card-/).find((c) => c.dataset.selected === 'true')?.dataset.testid

beforeEach(() => {
  plan.mockReset()
  heatmap.mockReset().mockResolvedValue(makeHeatmap())
  narrowScreen(false)
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => vi.unstubAllGlobals())

describe('App', () => {
  it('follows the recommendation across intervals until a route is picked', async () => {
    plan.mockResolvedValue(planWithIntervalFlip())
    render(<App />)
    await planExample()
    expect(selected()).toBe('route-card-B') // recommended at 25 mi

    await userEvent.click(screen.getByRole('radio', { name: '50 mi' }))
    expect(selected()).toBe('route-card-C') // the new recommendation, not the stale one

    await userEvent.click(screen.getByRole('radio', { name: '25 mi' }))
    expect(selected()).toBe('route-card-B')

    // Once the driver picks a route, switching intervals leaves it alone.
    const cardA = screen.getByTestId('route-card-A')
    await userEvent.click(within(cardA).getByRole('button', { pressed: false }))
    await userEvent.click(screen.getByRole('radio', { name: '50 mi' }))
    expect(selected()).toBe('route-card-A')
  })

  it('puts the form before the map in keyboard order, with a skip link to the results', async () => {
    plan.mockResolvedValue(makePlan())
    render(<App />)
    await planExample()
    const before = (a: Element, b: Element) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
    const submit = screen.getByRole('button', { name: 'Plan routes' })
    expect(before(submit, screen.getByTestId('map'))).toBe(true)
    expect(before(submit, screen.getByTestId('hour-slider'))).toBe(true)

    const skip = screen.getByRole('link', { name: 'Skip to route results' })
    expect(before(skip, submit)).toBe(true)
    expect(document.getElementById(skip.getAttribute('href')?.slice(1) ?? '')).toContainElement(
      screen.getByTestId('recommendation-title'),
    )
  })

  it('keeps the previous plan and says so when a re-plan fails', async () => {
    plan
      .mockResolvedValueOnce(makePlan())
      .mockRejectedValueOnce(new ApiError(422, 'No drivable road route found.', null))
    render(<App />)
    await planExample()
    await userEvent.click(screen.getByRole('button', { name: 'Plan routes' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('No drivable road route found.')
    expect(screen.getByTestId('previous-plan-note')).toBeInTheDocument()
    expect(screen.getByTestId('recommendation-title')).toHaveTextContent('Take Route B')
    // The heatmap of the plan on screen is still there (the timeline reports no failure).
    expect(screen.queryByText(/Corridor heatmap unavailable/)).toBeNull()
    expect(heatmap).toHaveBeenCalledTimes(1)
  })

  it('keeps the previous plan on the map, dimmed, while a new one loads', async () => {
    const first = makePlan()
    let finish: (p: PlanResponse) => void = () => undefined
    plan
      .mockResolvedValueOnce(first)
      .mockReturnValueOnce(new Promise<PlanResponse>((resolve) => (finish = resolve)))
    render(<App />)
    await planExample()
    expect(screen.getByTestId('map')).toHaveAttribute('data-plan', first.request.departure)
    expect(screen.queryByTestId('map-busy')).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Plan routes' }))
    // Not cleared: the same plan stays on the map, marked busy.
    expect(screen.getByTestId('map')).toHaveAttribute('data-plan', first.request.departure)
    expect(screen.getByTestId('map-busy')).toHaveTextContent('Planning the new trip')
    expect(screen.getByTestId('map').closest('.map-area')).toHaveAttribute('data-busy', 'true')

    const second = makePlan()
    second.request.departure = '2030-01-02T12:00:00Z'
    finish(second)
    await waitFor(() =>
      expect(screen.getByTestId('map')).toHaveAttribute('data-plan', second.request.departure),
    )
    expect(screen.queryByTestId('map-busy')).toBeNull()
  })

  it('brings the recommendation into view on phones, without animation if reduced', async () => {
    narrowScreen(true)
    plan.mockResolvedValue(makePlan())
    render(<App />)
    await planExample()
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1))
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({
      behavior: 'smooth',
      block: 'start',
    })
  })

  it('jumps instead of animating when the user prefers reduced motion', async () => {
    narrowScreen(true, true)
    plan.mockResolvedValue(makePlan())
    render(<App />)
    await planExample()
    await waitFor(() =>
      expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({
        behavior: 'auto',
        block: 'start',
      }),
    )
  })

  it('does not scroll on wide screens, where results sit beside the map', async () => {
    plan.mockResolvedValue(makePlan())
    render(<App />)
    await planExample()
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled()
  })
})
