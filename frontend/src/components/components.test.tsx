import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { Place } from '../api/types'
import { hourStore } from '../lib/hourStore'
import { makeCheckpoints, makePlan } from '../test/fixtures'
import { CheckpointList } from './CheckpointList'
import { ForecastTimeline } from './ForecastTimeline'
import { LoadingState } from './LoadingState'
import { PlaceInput, type PlaceValue } from './PlaceInput'
import { Results } from './Results'
import { RiskBar } from './RiskBar'
import { TripForm } from './TripForm'

const NOW = new Date('2030-01-01T09:30:00')
const DENVER: Place = { label: 'Denver, Colorado', name: 'Denver', lat: 39.7, lon: -105 }

describe('TripForm', () => {
  it('submits the example trip with ISO departure and numeric load', async () => {
    const onSubmit = vi.fn()
    render(<TripForm busy={false} onSubmit={onSubmit} now={() => NOW} />)
    await userEvent.click(screen.getByRole('button', { name: 'Try Dallas to Denver' }))
    await userEvent.click(screen.getByRole('button', { name: 'Plan routes' }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
    const req = onSubmit.mock.calls[0]?.[0]
    expect(req.origin).toMatchObject({ lat: 32.7767, lon: -96.797 })
    expect(req.destination).toMatchObject({ lat: 39.7392 })
    expect(req.load_weight_lb).toBe(34000)
    expect(req.departure).toBe(new Date('2030-01-01T10:00:00').toISOString())
  })

  it('sends free text when no suggestion was picked', async () => {
    const onSubmit = vi.fn()
    const search = vi.fn().mockResolvedValue([])
    render(<TripForm busy={false} onSubmit={onSubmit} now={() => NOW} search={search} />)
    await userEvent.type(screen.getByRole('combobox', { name: 'From' }), 'Tulsa')
    await userEvent.type(screen.getByRole('combobox', { name: 'To' }), 'Wichita')
    await userEvent.click(screen.getByRole('button', { name: 'Plan routes' }))
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ origin: 'Tulsa', destination: 'Wichita' })
  })

  it.each([
    [{ from: '', to: 'B' }, 'Enter where the trip starts.'],
    [{ from: 'A', to: '' }, 'Enter where the trip ends.'],
    [{ from: 'A', to: 'B', load: '-5' }, 'Enter a load weight between 0 and 100,000 lb.'],
    [{ from: 'A', to: 'B', load: '100001' }, 'Enter a load weight between 0 and 100,000 lb.'],
    [
      { from: 'A', to: 'B', departure: '2029-12-31T09:00' },
      'Departure is in the past. Pick a later time.',
    ],
    [
      { from: 'A', to: 'B', departure: '2030-01-20T09:00' },
      'Forecasts reach 10 days ahead. Pick an earlier departure.',
    ],
  ])('validates %o', async (input, message) => {
    const onSubmit = vi.fn()
    const search = vi.fn().mockResolvedValue([])
    render(<TripForm busy={false} onSubmit={onSubmit} now={() => NOW} search={search} />)
    if (input.from) await userEvent.type(screen.getByRole('combobox', { name: 'From' }), input.from)
    if (input.to) await userEvent.type(screen.getByRole('combobox', { name: 'To' }), input.to)
    if ('load' in input)
      fireEvent.change(screen.getByLabelText('Load weight'), { target: { value: input.load } })
    if ('departure' in input)
      fireEvent.change(screen.getByLabelText('Departure'), { target: { value: input.departure } })
    await userEvent.click(screen.getByRole('button', { name: 'Plan routes' }))
    expect(screen.getByRole('alert')).toHaveTextContent(message)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('explains the load rules at the 30,000 and 40,000 lb boundaries', () => {
    render(<TripForm busy={false} onSubmit={vi.fn()} now={() => NOW} />)
    const load = screen.getByLabelText('Load weight')
    fireEvent.change(load, { target: { value: '30000' } })
    expect(screen.getByText(/only the standard wind, rain and snow limits/)).toBeInTheDocument()
    fireEvent.change(load, { target: { value: '30001' } })
    expect(screen.getByText(/Over 30,000 lb/)).toBeInTheDocument()
    fireEvent.change(load, { target: { value: '40000' } })
    expect(screen.getByText(/Over 30,000 lb/)).toBeInTheDocument()
    fireEvent.change(load, { target: { value: '40001' } })
    expect(screen.getByText(/Over 40,000 lb/)).toBeInTheDocument()
  })

  it('swaps origin and destination and disables submit while busy', async () => {
    const { rerender } = render(<TripForm busy={false} onSubmit={vi.fn()} now={() => NOW} />)
    await userEvent.click(screen.getByRole('button', { name: 'Try Dallas to Denver' }))
    await userEvent.click(screen.getByRole('button', { name: 'Swap origin and destination' }))
    expect(screen.getByRole('combobox', { name: 'From' })).toHaveValue(
      'Denver, Colorado, United States',
    )
    rerender(<TripForm busy onSubmit={vi.fn()} now={() => NOW} />)
    expect(screen.getByRole('button', { name: 'Planning…' })).toBeDisabled()
  })
})

describe('PlaceInput', () => {
  function Harness({ search }: { search: (q: string) => Promise<Place[]> }) {
    const [value, setValue] = useStateValue()
    return <PlaceInput name="o" label="From" value={value} onChange={setValue} search={search} />
  }

  it('debounces search, supports keyboard selection and exposes ARIA state', async () => {
    const search = vi.fn().mockResolvedValue([
      { label: 'Denver, Colorado', name: 'Denver', detail: 'Colorado', lat: 39.7, lon: -105 },
      { label: 'Denver City, Texas', name: 'Denver City', detail: 'Texas', lat: 33, lon: -102 },
    ])
    render(<Harness search={search} />)
    const input = screen.getByRole('combobox', { name: 'From' })
    await userEvent.type(input, 'Den')
    await screen.findByRole('option', { name: /Denver City/ })
    expect(search).toHaveBeenCalledTimes(1) // one call for the whole burst of keystrokes
    expect(search.mock.calls[0]?.[0]).toBe('Den')
    expect(input).toHaveAttribute('aria-expanded', 'true')
    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(input).toHaveValue('Denver City, Texas')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('does not search for fewer than three characters', async () => {
    const search = vi.fn().mockResolvedValue([DENVER])
    render(<Harness search={search} />)
    await userEvent.type(screen.getByRole('combobox', { name: 'From' }), 'De')
    await new Promise((r) => setTimeout(r, 400))
    expect(search).not.toHaveBeenCalled()
  })

  it('tells the user when search is unavailable', async () => {
    const search = vi.fn().mockRejectedValue(new Error('down'))
    render(<Harness search={search} />)
    await userEvent.type(screen.getByRole('combobox', { name: 'From' }), 'Denver')
    expect(await screen.findByText(/Search is unavailable/)).toBeInTheDocument()
  })
})

// Small stateful helper for controlled PlaceInput.
function useStateValue() {
  return useState<PlaceValue>({ text: '', place: null })
}

describe('Results', () => {
  const plan = makePlan()

  it('shows the recommendation, reasons and ranked cards', () => {
    render(
      <Results
        plan={plan}
        interval={25}
        onIntervalChange={vi.fn()}
        selectedRouteId="B"
        onSelectRoute={vi.fn()}
        onFocusCheckpoint={vi.fn()}
      />,
    )
    expect(screen.getByTestId('recommendation-title')).toHaveTextContent('Take Route B')
    expect(
      screen.getByText('Fewer Severe miles than Route A: 0.0 mi vs 25.0 mi'),
    ).toBeInTheDocument()
    const cards = screen.getAllByRole('article')
    expect(cards.map((c) => c.dataset.testid)).toEqual([
      'route-card-B',
      'route-card-C',
      'route-card-A',
    ])
    expect(within(cards[0] as HTMLElement).getByText('Recommended')).toBeInTheDocument()
    expect(within(cards[2] as HTMLElement).getByText('25.0 mi')).toBeInTheDocument()
  })

  it('switches interval and selects routes', async () => {
    const onIntervalChange = vi.fn()
    const onSelectRoute = vi.fn()
    render(
      <Results
        plan={plan}
        interval={25}
        onIntervalChange={onIntervalChange}
        selectedRouteId="B"
        onSelectRoute={onSelectRoute}
        onFocusCheckpoint={vi.fn()}
      />,
    )
    expect(screen.getByRole('radio', { name: '25 mi' })).toHaveAttribute('aria-checked', 'true')
    await userEvent.click(screen.getByRole('radio', { name: '10 mi' }))
    expect(onIntervalChange).toHaveBeenCalledWith(10)
    await userEvent.click(screen.getByRole('button', { name: /Route A/ }))
    expect(onSelectRoute).toHaveBeenCalledWith('A')
  })

  it('lists checkpoints of the selected route and focuses one', async () => {
    const onFocus = vi.fn()
    render(
      <Results
        plan={plan}
        interval={50}
        onIntervalChange={vi.fn()}
        selectedRouteId="A"
        onSelectRoute={vi.fn()}
        onFocusCheckpoint={onFocus}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Show 5 checkpoints' }))
    const rows = within(screen.getByRole('list', { name: 'Checkpoints' })).getAllByRole('button')
    expect(rows).toHaveLength(5)
    expect(rows[2]).toHaveTextContent('Severe')
    await userEvent.click(rows[2] as HTMLElement)
    expect(onFocus.mock.calls[0]?.[0].index).toBe(2)
  })

  it('flags a plan where every route is blocked', () => {
    const blocked = makePlan()
    const b = blocked.analyses['25']?.routes.B
    if (b)
      b.summary = {
        ...b.summary,
        drivable: false,
        miles_by_level: { ...b.summary.miles_by_level, no_travel: 5 },
      }
    render(
      <Results
        plan={blocked}
        interval={25}
        onIntervalChange={vi.fn()}
        selectedRouteId="B"
        onSelectRoute={vi.fn()}
        onFocusCheckpoint={vi.fn()}
      />,
    )
    expect(screen.getByTestId('recommendation-title')).toHaveTextContent('No route is safe')
    expect(screen.getByText('Not drivable')).toBeInTheDocument()
  })
})

describe('CheckpointList', () => {
  it('labels weather and only lists precipitation that is falling', () => {
    const cps = makeCheckpoints(['low', 'high', 'low'])
    const rainy = cps[1]
    if (!rainy?.weather || !cps[2]) throw new Error('fixture')
    rainy.weather = { ...rainy.weather, wind_mph: 38.4, rain_in_hr: 0.31 }
    cps[2].weather = null
    const onFocus = vi.fn()
    render(<CheckpointList checkpoints={cps} onFocus={onFocus} />)
    const rows = screen.getAllByRole('button')
    expect(rows[0]).toHaveTextContent('Wind 10 mph')
    expect(rows[0]).not.toHaveTextContent(/rain|snow/)
    expect(rows[1]).toHaveTextContent('Wind 38 mph, rain 0.31 in/hr')
    expect(rows[2]).toHaveTextContent('No forecast')
    fireEvent.click(rows[1] as HTMLElement)
    expect(onFocus).toHaveBeenCalledWith(rainy)
  })
})

describe('RiskBar', () => {
  it('describes non-zero levels for screen readers', () => {
    render(
      <RiskBar
        miles={{ low: 100, moderate: 0, high: 12.5, severe: 0, no_travel: 0, unknown: 3 }}
      />,
    )
    expect(screen.getByRole('img')).toHaveAccessibleName(
      'Miles by risk level: Low 100.0 mi, High 12.5 mi, Unknown 3.0 mi',
    )
  })
})

describe('LoadingState', () => {
  it('marks finished, active and pending stages', () => {
    render(<LoadingState stage={1} />)
    const items = screen.getAllByRole('listitem')
    expect(items.map((i) => i.dataset.state)).toEqual(['done', 'active', 'pending', 'pending'])
  })
})

describe('ForecastTimeline', () => {
  const plan = makePlan()
  const checkpoints = plan.analyses['50']?.routes.A?.checkpoints ?? []

  function renderTimeline(onMetricChange = vi.fn()) {
    return render(
      <ForecastTimeline
        departure={plan.request.departure}
        checkpoints={checkpoints}
        metric="risk"
        onMetricChange={onMetricChange}
        heatVisible
        onHeatVisibleChange={vi.fn()}
        heatStatus="success"
        routeId="A"
      />,
    )
  }

  it('drives the shared hour store from the slider and shows the truck status', () => {
    act(() => hourStore.set(0))
    renderTimeline()
    const slider = screen.getByTestId('hour-slider')
    fireEvent.change(slider, { target: { value: '2' } })
    expect(hourStore.get()).toBe(2)
    expect(screen.getByText('+2 h')).toBeInTheDocument()
    expect(screen.getByText(/near mile 100, Severe risk/)).toBeInTheDocument()
    fireEvent.change(slider, { target: { value: '30' } })
    expect(screen.getByText('Route A has arrived')).toBeInTheDocument()
  })

  it('renders a 49-hour risk ribbon matching the trip', () => {
    act(() => hourStore.set(0))
    const { container } = renderTimeline()
    const cells = container.querySelectorAll('.ribbon-cell')
    expect(cells).toHaveLength(49)
    expect((cells[2] as HTMLElement).dataset.level).toBe('severe')
    expect((cells[10] as HTMLElement).dataset.level).toBe('none')
  })

  it('switches heatmap metric', async () => {
    const onMetricChange = vi.fn()
    renderTimeline(onMetricChange)
    await userEvent.click(screen.getByRole('radio', { name: 'Snow' }))
    expect(onMetricChange).toHaveBeenCalledWith('snow')
  })

  it('plays and pauses', async () => {
    act(() => hourStore.set(0))
    renderTimeline()
    await userEvent.click(screen.getByRole('button', { name: 'Play forecast animation' }))
    await waitFor(() => expect(hourStore.get()).toBeGreaterThan(0), { timeout: 2000 })
    await userEvent.click(screen.getByRole('button', { name: 'Pause forecast animation' }))
    const paused = hourStore.get()
    await new Promise((r) => setTimeout(r, 500))
    expect(hourStore.get()).toBe(paused)
  })
})
