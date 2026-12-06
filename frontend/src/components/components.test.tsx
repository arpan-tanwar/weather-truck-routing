import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { Place } from '../api/types'
import { hourStore } from '../lib/hourStore'
import { planProgress } from '../hooks/planStages'
import { DEPARTURE, LONG_TRIP, makeCheckpoints, makePlan, SHORT_TRIP } from '../test/fixtures'
import { CheckpointList } from './CheckpointList'
import { ForecastTimeline } from './ForecastTimeline'
import { Legend } from './Legend'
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
    expect(screen.getByRole('alert')).toHaveTextContent('Fix the highlighted field')
    expect(screen.getByText(message)).toHaveClass('field-error')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('shows every invalid field at once and focuses the first', async () => {
    const onSubmit = vi.fn()
    render(<TripForm busy={false} onSubmit={onSubmit} now={() => NOW} />)
    fireEvent.change(screen.getByLabelText('Load weight'), { target: { value: '-1' } })
    fireEvent.change(screen.getByLabelText('Departure'), {
      target: { value: '2029-12-31T09:00' },
    })
    await userEvent.click(screen.getByRole('button', { name: 'Plan routes' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Fix the 4 highlighted fields')
    for (const text of [
      'Enter where the trip starts.',
      'Enter where the trip ends.',
      'Departure is in the past. Pick a later time.',
      'Enter a load weight between 0 and 100,000 lb.',
    ])
      expect(screen.getByText(text)).toBeInTheDocument()
    const from = screen.getByRole('combobox', { name: 'From' })
    expect(from).toHaveAttribute('aria-invalid', 'true')
    expect(from).toHaveFocus()
    expect(screen.getByLabelText('Departure')).toHaveAttribute('aria-invalid', 'true')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it.each([
    ['typed twice', 'Dallas, TX', 'dallas,  tx'],
    ['picked twice', null, null],
  ])('rejects the same place %s', async (_label, fromText, toText) => {
    const onSubmit = vi.fn()
    const dallas = { label: 'Dallas, Texas', name: 'Dallas', lat: 32.7767, lon: -96.797 }
    const search = vi.fn().mockResolvedValue([dallas])
    render(<TripForm busy={false} onSubmit={onSubmit} now={() => NOW} search={search} />)
    for (const [field, text] of [
      ['From', fromText],
      ['To', toText],
    ] as const) {
      const input = screen.getByRole('combobox', { name: field })
      if (text) {
        fireEvent.change(input, { target: { value: text } })
      } else {
        await userEvent.type(input, 'Dallas')
        await userEvent.click(await screen.findByRole('option', { name: /Dallas/ }))
      }
    }
    await userEvent.click(screen.getByRole('button', { name: 'Plan routes' }))
    expect(screen.getByText(/Origin and destination are the same place/)).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'To' })).toHaveAttribute('aria-invalid', 'true')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('sends the hours-of-service choice and labels the departure time zone', async () => {
    const onSubmit = vi.fn()
    render(<TripForm busy={false} onSubmit={onSubmit} now={() => NOW} />)
    expect(screen.getByTestId('departure-zone')).toHaveTextContent(/^Your local time \(.+\)$/)
    await userEvent.click(screen.getByRole('button', { name: 'Try Dallas to Denver' }))
    await userEvent.click(screen.getByRole('button', { name: 'Plan routes' }))
    expect(onSubmit.mock.calls[0]?.[0].hours_of_service).toBe(true)
    expect(screen.getByTestId('options-state')).toHaveTextContent('Rest stops')
    await userEvent.click(screen.getByText('Trip options'))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Hours-of-service rest stops' }))
    expect(screen.getByTestId('options-state')).toHaveTextContent('Non-stop')
    await userEvent.click(screen.getByRole('button', { name: 'Plan routes' }))
    expect(onSubmit.mock.calls[1]?.[0].hours_of_service).toBe(false)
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
    // A burst of keystrokes with no wall-clock gaps (typing with userEvent can
    // stall past the 280 ms debounce on a loaded machine and search twice).
    act(() => input.focus())
    for (const text of ['D', 'De', 'Den']) fireEvent.change(input, { target: { value: text } })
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
    // Route A carries both tags the API sends.
    expect(within(cards[2] as HTMLElement).getByText('Fastest')).toBeInTheDocument()
    expect(within(cards[2] as HTMLElement).getByText('Shortest')).toBeInTheDocument()
    expect(within(cards[0] as HTMLElement).queryByText('Shortest')).toBeNull()
    // Arrival in the destination's zone, the abbreviation set apart from the clock.
    expect(within(cards[0] as HTMLElement).getByText('CST')).toHaveClass('stat-zone')
  })

  it('lists a full tie as the API words it', () => {
    const tied = makePlan()
    const rec = tied.analyses['25']?.recommendation
    if (!rec) throw new Error('fixture')
    rec.comparisons = [
      {
        route_id: 'C',
        text: 'Ties with Route C on risk and travel time; Route B is listed first by its letter.',
      },
    ]
    render(
      <Results
        plan={tied}
        interval={25}
        onIntervalChange={vi.fn()}
        selectedRouteId="B"
        onSelectRoute={vi.fn()}
        onFocusCheckpoint={vi.fn()}
      />,
    )
    expect(
      screen.getByText(
        'Ties with Route C on risk and travel time; Route B is listed first by its letter.',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/faster listing/)).toBeNull()
  })

  it('shows trip time with hours-of-service stops on the card', () => {
    const withStops = makePlan()
    const a = withStops.routes[0]
    if (!a) throw new Error('fixture has routes')
    a.drive_s = 12 * 3600
    a.duration_s = 22.5 * 3600
    a.stops = [
      { kind: 'break', mile: 400, lon: -98, lat: 35, start: DEPARTURE, end: DEPARTURE },
      { kind: 'rest', mile: 550, lon: -97, lat: 35, start: DEPARTURE, end: DEPARTURE },
    ]
    render(
      <Results
        plan={withStops}
        interval={25}
        onIntervalChange={vi.fn()}
        selectedRouteId="A"
        onSelectRoute={vi.fn()}
        onFocusCheckpoint={vi.fn()}
      />,
    )
    const card = screen.getByTestId('route-card-A')
    expect(within(card).getByText('Travel time')).toBeInTheDocument()
    expect(within(card).getByTestId('route-stops-A')).toHaveTextContent(
      '12h 00m driving + 1 break and 1 10-h rest (hours of service)',
    )
    // The same label without stops: travel time is what the ranking compares.
    const plain = screen.getByTestId('route-card-B')
    expect(within(plain).getByText('Travel time')).toBeInTheDocument()
    expect(within(plain).queryByTestId('route-stops-B')).toBeNull()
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
    expect(rows[0]).toHaveTextContent('Wind 10.0 mph')
    expect(rows[0]).not.toHaveTextContent(/rain|snow/)
    expect(rows[1]).toHaveTextContent('Wind 38.4 mph, rain 0.310 in/hr')
    expect(rows[2]).toHaveTextContent('No forecast')
    fireEvent.click(rows[1] as HTMLElement)
    expect(onFocus).toHaveBeenCalledWith(rainy)
  })

  it("shows each ETA in that place's own time zone", () => {
    const cps = makeCheckpoints(['low', 'low', 'low'])
    if (!cps[1]) throw new Error('fixture')
    cps[1].timezone = 'America/Denver' // 13:00 UTC
    render(<CheckpointList checkpoints={cps} onFocus={vi.fn()} />)
    const rows = screen.getAllByRole('button')
    expect(rows[0]).toHaveTextContent('Tue, 6:00 AM CST') // Dallas-like, 12:00 UTC
    expect(rows[1]).toHaveTextContent('Tue, 6:00 AM MST') // Denver, an hour later
    expect(screen.getByText("ETAs in each place's local time")).toBeInTheDocument()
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
    const { stages } = planProgress(SHORT_TRIP)
    render(<LoadingState stage={1} stages={stages} note={null} />)
    const items = screen.getAllByRole('listitem')
    expect(items.map((i) => i.dataset.state)).toEqual(['done', 'active', 'pending', 'pending'])
    expect(screen.queryByTestId('long-trip-note')).toBeNull()
  })

  it('says why a long trip takes longer', () => {
    const { stages, note } = planProgress(LONG_TRIP)
    render(<LoadingState stage={0} stages={stages} note={note} />)
    expect(screen.getByTestId('long-trip-note')).toHaveTextContent(
      'Long trip (about 2,200 mi in a straight line)',
    )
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

  it('shows a parked truck during an hours-of-service rest', () => {
    act(() => hourStore.set(0))
    const start = Date.parse(plan.request.departure) + 1.5 * 3_600_000
    render(
      <ForecastTimeline
        departure={plan.request.departure}
        checkpoints={checkpoints}
        metric="risk"
        onMetricChange={vi.fn()}
        heatVisible
        onHeatVisibleChange={vi.fn()}
        heatStatus="success"
        routeId="A"
        stops={[
          {
            kind: 'rest',
            mile: 75,
            lon: -98.5,
            lat: 35,
            start: new Date(start).toISOString(),
            end: new Date(start + 10 * 3_600_000).toISOString(),
          },
        ]}
      />,
    )
    fireEvent.change(screen.getByTestId('hour-slider'), { target: { value: '2' } })
    expect(screen.getByTestId('timeline-status')).toHaveTextContent(
      'Route A: Off-duty rest (10h 00m) at mile 75',
    )
  })

  it('folds the layer controls behind a Layers button (compact on phones)', async () => {
    const { container } = renderTimeline()
    const section = container.querySelector('.timeline') as HTMLElement
    expect(section.dataset.expanded).toBe('false')
    await userEvent.click(screen.getByRole('button', { name: 'Layers' }))
    expect(section.dataset.expanded).toBe('true')
    expect(screen.getByRole('button', { name: 'Layers' })).toHaveAttribute('aria-expanded', 'true')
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

describe('what-if storm', () => {
  it('sends real weather by default and the chosen storm when switched on', async () => {
    const onSubmit = vi.fn()
    render(<TripForm busy={false} onSubmit={onSubmit} now={() => NOW} />)
    await userEvent.click(screen.getByRole('button', { name: 'Try Dallas to Denver' }))
    await userEvent.click(screen.getByRole('button', { name: 'Plan routes' }))
    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty('scenario')

    await userEvent.click(screen.getByText('Trip options'))
    const group = screen.getByRole('radiogroup', { name: 'Simulated storm' })
    expect(within(group).getByRole('radio', { name: 'Off' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    await userEvent.click(within(group).getByRole('radio', { name: 'Blizzard' }))
    // Shown in the summary, so it stays visible when the options are folded.
    expect(screen.getByTestId('options-state')).toHaveTextContent('Rest stops · Blizzard simulated')
    await userEvent.click(screen.getByRole('button', { name: 'Plan routes' }))
    expect(onSubmit.mock.calls[1]?.[0].scenario).toBe('snow')
  })

  it('marks a simulated plan unmistakably and does not repeat the warning', () => {
    const plan = makePlan()
    plan.scenario = {
      kind: 'wind',
      label: 'High-wind front',
      lon: -98,
      lat: 35,
      peak_time: '2030-01-01T14:00:00Z',
      radius_km: 60,
      peak: 62,
      unit: 'mph',
    }
    plan.warnings = ['Simulated weather: a synthetic high-wind front is overlaid…', 'Other note']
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
    const banner = screen.getByTestId('sim-banner')
    expect(banner).toHaveTextContent('Simulated weather')
    expect(banner).toHaveTextContent('62 mph at its core')
    expect(screen.queryByText(/^Simulated weather: a synthetic/)).not.toBeInTheDocument()
    expect(screen.getByText('Other note')).toBeInTheDocument()
  })
})

describe('recommendation summary', () => {
  it('says when every route ties on risk and time decides', () => {
    const plan = makePlan()
    const rec = plan.analyses['25']?.recommendation
    if (rec) rec.summary = 'All routes are Low risk, so the fastest one is recommended.'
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
    expect(screen.getByTestId('recommendation-summary')).toHaveTextContent(
      'All routes are Low risk, so the fastest one is recommended.',
    )
  })
})

describe('Legend', () => {
  it('maps the heat colours to unit thresholds for each metric', () => {
    const plan = makePlan()
    const { rerender } = render(<Legend metric="wind" thresholds={plan.thresholds} heatVisible />)
    const scale = screen.getByTestId('heat-scale')
    expect(scale).toHaveTextContent('Heatmap: wind (mph)')
    expect(
      within(scale)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['0', '25', '35', '45', '55'])
    rerender(<Legend metric="rain" thresholds={plan.thresholds} heatVisible />)
    expect(
      within(screen.getByTestId('heat-scale')).getAllByRole('listitem').at(-1),
    ).toHaveTextContent('>1.0')
    rerender(<Legend metric="risk" thresholds={plan.thresholds} heatVisible />)
    expect(screen.getByTestId('heat-scale')).toHaveTextContent('Heatmap: risk with your load')
    rerender(<Legend metric="risk" thresholds={plan.thresholds} heatVisible={false} />)
    expect(screen.queryByTestId('heat-scale')).not.toBeInTheDocument()
  })
})

describe('heatmap failure', () => {
  it('keeps the plan usable and offers a retry', async () => {
    const onRetry = vi.fn()
    const plan = makePlan()
    render(
      <ForecastTimeline
        departure={plan.request.departure}
        checkpoints={plan.analyses['50']?.routes.A?.checkpoints ?? []}
        metric="risk"
        onMetricChange={vi.fn()}
        heatVisible
        onHeatVisibleChange={vi.fn()}
        heatStatus="error"
        heatMessage="Open-Meteo is unavailable right now (rate limited)."
        onRetryHeat={onRetry}
        routeId="A"
      />,
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      'Corridor heatmap unavailable: Open-Meteo is unavailable right now (rate limited).',
    )
    expect(screen.getByRole('status')).toHaveTextContent(
      'Routes, checkpoints and the recommendation',
    )
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('hour-slider')).toBeEnabled()
  })
})
