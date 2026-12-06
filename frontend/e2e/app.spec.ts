import { expect, test, type Page, type Request } from '@playwright/test'

const SHOTS = '../docs/screenshots'

interface DebugInfo {
  heatUpdates: number
  lastHeatHour: number
  lastHeatPixels: number
}

declare global {
  interface Window {
    __wtr?: DebugInfo & {
      map: unknown
      heatBuildMs?: number
      heatSize?: [number, number]
      heatSample?: (lon: number, lat: number) => number
    }
  }
}

async function pickPlace(page: Page, field: 'From' | 'To', query: string, match: RegExp) {
  const input = page.getByRole('combobox', { name: field })
  await input.fill(query)
  const option = page.getByRole('option', { name: match }).first()
  await expect(option).toBeVisible()
  await option.click()
  await expect(input).toHaveAttribute('aria-expanded', 'false')
}

async function planDallasDenver(page: Page, load = '34000') {
  await page.goto('/')
  await pickPlace(page, 'From', 'Dallas', /Dallas.*Texas/)
  await pickPlace(page, 'To', 'Denver', /Denver.*Colorado/)
  await page.getByLabel('Load weight').fill(load)
  await page.getByRole('button', { name: 'Plan routes' }).click()
  await expect(page.getByTestId('recommendation-title')).toBeVisible({ timeout: 90_000 })
}

/** The example trip with a what-if storm; returns the plan response. */
async function planWhatIf(page: Page, storm: 'Windstorm' | 'Downpour' | 'Blizzard') {
  await page.goto('/')
  await page.getByRole('button', { name: 'Try Dallas to Denver' }).click()
  await page.getByText('Trip options').click()
  await page.getByRole('radio', { name: storm, exact: true }).click()
  const planResponse = page.waitForResponse((r) => r.url().includes('/api/routes/plan'))
  const heatResponse = page.waitForResponse((r) => r.url().includes('/api/heatmap'), {
    timeout: 120_000,
  })
  await page.getByRole('button', { name: 'Plan routes' }).click()
  const plan = (await (await planResponse).json()) as PlanJson
  await expect(page.getByTestId('recommendation-title')).toBeVisible({ timeout: 90_000 })
  const heat = (await (await heatResponse).json()) as HeatJson
  return { plan, heat }
}

interface PlanJson {
  scenario: { kind: string; lon: number; lat: number; peak_time: string; radius_km: number }
  request: { departure: string }
  analyses: Record<
    string,
    {
      recommendation: { route_id: string; summary: string }
      routes: Record<string, { summary: { miles_by_level: Record<string, number> } }>
    }
  >
}

interface HeatJson {
  points: [number, number][]
  times: string[]
  wind_mph: (number | null)[][]
  scenario: unknown
}

/** Same piecewise mapping as src/lib/risk.ts continuousScore, for wind only. */
function windScore(mph: number): number {
  const b = [25, 35, 45, 55]
  if (mph < 25) return mph / 25
  for (let i = 0; i < 3; i++) if (mph < (b[i + 1] ?? 0)) return i + 1 + (mph - (b[i] ?? 0)) / 10
  return 4 + Math.min(0.999, (mph - 55) / 10)
}

async function waitForHeatmap(page: Page) {
  await page.waitForFunction(() => (window.__wtr?.heatUpdates ?? 0) > 0, null, { timeout: 90_000 })
}

/** Resolves once the camera has stopped (fit animations, drag inertia). */
async function mapSettled(page: Page) {
  await page.waitForFunction(() => {
    const map = window.__wtr?.map as { isMoving?: () => boolean } | undefined
    return map?.isMoving ? !map.isMoving() : false
  })
  await page.waitForTimeout(100)
  await page.waitForFunction(() => {
    const map = window.__wtr?.map as { isMoving?: () => boolean } | undefined
    return map?.isMoving ? !map.isMoving() : false
  })
}

function debug(page: Page): Promise<DebugInfo> {
  return page.evaluate(() => {
    const d = window.__wtr
    return {
      heatUpdates: d?.heatUpdates ?? 0,
      lastHeatHour: d?.lastHeatHour ?? -1,
      lastHeatPixels: d?.lastHeatPixels ?? 0,
    }
  })
}

function checkpointCount(page: Page) {
  return page.evaluate(async () => {
    const map = window.__wtr?.map as {
      getSource(id: string): { getData(): Promise<{ features: unknown[] }> }
    }
    return (await map.getSource('checkpoints').getData()).features.length
  })
}

interface Lonlat {
  lon: number
  lat: number
}

interface RouteJson {
  id: string
  name: string
  distance_mi: number
  geometry: [number, number][]
}

/** Plan a trip picked from the suggestions; returns the plan response. */
async function planPicked(page: Page, from: [string, RegExp], to: [string, RegExp]) {
  await page.goto('/')
  await pickPlace(page, 'From', ...from)
  await pickPlace(page, 'To', ...to)
  const response = page.waitForResponse((r) => r.url().includes('/api/routes/plan'))
  await page.getByRole('button', { name: 'Plan routes' }).click()
  const plan = (await (await response).json()) as {
    request: { origin: Lonlat; destination: Lonlat }
    routes: RouteJson[]
  }
  await expect(page.getByTestId('recommendation-title')).toBeVisible({ timeout: 90_000 })
  return plan
}

const EARTH_M = 6_371_000

function metres(a: [number, number], b: [number, number]): number {
  const rad = Math.PI / 180
  const x = (b[0] - a[0]) * rad * Math.cos(((a[1] + b[1]) / 2) * rad)
  const y = (b[1] - a[1]) * rad
  return Math.hypot(x, y) * EARTH_M
}

/** Points every ~`step` metres along a polyline. */
function resample(line: [number, number][], step = 200): [number, number][] {
  const out: [number, number][] = []
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1] as [number, number]
    const b = line[i] as [number, number]
    const n = Math.max(1, Math.ceil(metres(a, b) / step))
    for (let k = 0; k < n; k++)
      out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n])
  }
  const last = line.at(-1)
  if (last) out.push(last)
  return out
}

/** Share of `a`'s length that runs within `tolerance` metres of `b`, and the rest in metres. */
function overlap(a: [number, number][], b: [number, number][], tolerance = 250) {
  const pa = resample(a)
  const pb = resample(b, 100)
  let shared = 0
  for (const p of pa) if (pb.some((q) => metres(p, q) <= tolerance)) shared++
  const length = pa.length * 200
  return { share: shared / pa.length, uniqueM: (pa.length - shared) * 200, length }
}

/**
 * Longest stretch that drives out and comes back to (nearly) the same spot:
 * two points at least 1.5 km apart along the road but within 300 m in a
 * straight line. A detour spur up a side road and back scores its length.
 */
function longestOutAndBack(line: [number, number][]): number {
  const cum = [0]
  for (let i = 1; i < line.length; i++)
    cum.push(
      (cum[i - 1] ?? 0) + metres(line[i - 1] as [number, number], line[i] as [number, number]),
    )
  let worst = 0
  for (let i = 0; i < line.length; i++) {
    for (let j = i + 1; j < line.length; j++) {
      const along = (cum[j] ?? 0) - (cum[i] ?? 0)
      if (along > 40_000) break
      if (along >= 1_500 && metres(line[i] as [number, number], line[j] as [number, number]) < 300)
        worst = Math.max(worst, along)
    }
  }
  return worst
}

/** Waits for the camera to settle, then where each place lands relative to the visible map. */
async function placementOnMap(page: Page, places: Lonlat[]) {
  await page.waitForFunction(() => {
    const map = window.__wtr?.map as { isMoving(): boolean } | undefined
    return map !== undefined && !map.isMoving()
  })
  await page.waitForTimeout(700)
  return page.evaluate((points) => {
    const map = window.__wtr?.map as {
      project(c: [number, number]): { x: number; y: number }
      getContainer(): HTMLElement
    }
    const box = map.getContainer().getBoundingClientRect()
    const overlays = Array.from(
      document.querySelectorAll<HTMLElement>(
        '.panel, .legend, .timeline, .sim-banner[data-compact="true"], .maplibregl-ctrl-top-right',
      ),
    )
      .filter(
        (el) => !el.classList.contains('panel') || getComputedStyle(el).position === 'absolute',
      )
      .map((el) => el.getBoundingClientRect())
    return points.map(({ lon, lat }) => {
      const p = map.project([lon, lat])
      const x = box.left + p.x
      const y = box.top + p.y
      return {
        onMap: x >= box.left && x <= box.right && y >= box.top && y <= box.bottom,
        covered: overlays.some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom),
      }
    })
  }, places)
}

test.describe('trip planning', () => {
  test('Dallas → Denver returns three routes with one recommendation', async ({ page }) => {
    await planDallasDenver(page)
    const cards = page.locator('[data-testid^="route-card-"]')
    await expect(cards).toHaveCount(3)
    const ids = await cards.evaluateAll((els) =>
      els.map((e) => e.getAttribute('data-testid')).sort(),
    )
    expect(ids).toEqual(['route-card-A', 'route-card-B', 'route-card-C'])
    await expect(page.locator('.flag-recommended')).toHaveCount(1)
    await expect(page.getByTestId('recommendation-title')).toHaveText(
      /Take Route [ABC]|No route is safe/,
    )
    // The recommended card is listed first and ranked #1.
    await expect(cards.first().locator('.flag-recommended')).toBeVisible()
    await expect(cards.first().locator('.route-rank')).toHaveText('#1')
    // Every route has a plausible road distance.
    for (const text of await page
      .locator('.route-stats dd')
      .filter({ hasText: / mi$/ })
      .allTextContents()) {
      const miles = Number(text.replace(/[^\d.]/g, ''))
      expect(miles).toBeGreaterThan(700)
      expect(miles).toBeLessThan(1100)
    }
    // The fitted view keeps both ends clear of the planner panel, legend and timeline.
    const ends = await page.evaluate(async () => {
      type M = {
        getSource(id: string): {
          getData(): Promise<{ features: Array<{ geometry: { coordinates: [number, number][] } }> }>
        }
      }
      const fc = await (window.__wtr?.map as M).getSource('routes').getData()
      const line = fc.features[0]?.geometry.coordinates ?? []
      return [line[0], line.at(-1)].map((c) => ({ lon: c?.[0] ?? 0, lat: c?.[1] ?? 0 }))
    })
    const fit = await placementOnMap(page, ends)
    expect(fit).toEqual([
      { onMap: true, covered: false },
      { onMap: true, covered: false },
    ])
    await waitForHeatmap(page)
    await page.waitForTimeout(1200)
    await page.screenshot({ path: `${SHOTS}/desktop-dallas-denver.png` })
  })

  test('switching interval changes checkpoints instantly without a new plan request', async ({
    page,
  }) => {
    await planDallasDenver(page)
    const planRequests: Request[] = []
    page.on('request', (r) => {
      if (r.url().includes('/api/routes/plan')) planRequests.push(r)
    })
    const counts: Record<string, number> = {}
    for (const interval of ['50', '25', '10']) {
      await page.getByRole('radio', { name: `${interval} mi` }).click()
      await expect(page.getByRole('radio', { name: `${interval} mi` })).toHaveAttribute(
        'aria-checked',
        'true',
      )
      const button = page
        .locator('[data-selected="true"]')
        .getByRole('button', { name: /checkpoints$/ })
      const label = (await button.textContent()) ?? ''
      counts[interval] = Number(label.replace(/\D/g, ''))
      await expect.poll(() => checkpointCount(page)).toBe(counts[interval])
    }
    expect(counts['10']).toBeGreaterThan(counts['25'] ?? 0)
    expect(counts['25']).toBeGreaterThan(counts['50'] ?? 0)
    // ~795 mi: 10-mi sampling gives ~81 checkpoints, 50-mi ~17.
    expect(counts['10']).toBeGreaterThan(70)
    expect(counts['50']).toBeLessThan(25)
    expect(planRequests).toHaveLength(0)
  })

  test('checkpoints open popups from the map and from the list', async ({ page }) => {
    await planDallasDenver(page)
    await page.getByRole('radio', { name: '50 mi' }).click()
    const selected = page.locator('[data-selected="true"]')
    await selected.getByRole('button', { name: /checkpoints$/ }).click()
    await selected.getByRole('list', { name: 'Checkpoints' }).getByRole('button').nth(3).click()
    const popup = page.getByTestId('checkpoint-popup')
    await expect(popup).toBeVisible()
    await expect(popup).toContainText('ETA')
    await expect(popup).toContainText('Wind')
    await expect(popup).toContainText('Snow')
    await expect(popup.locator('.level-chip')).toHaveText(/Low|Moderate|High|Severe|No Travel/)
    // Each ETA is in that place's own zone: Central in Dallas, Mountain in Denver.
    const etas = selected.locator('.cp-eta')
    await expect(etas.first()).toHaveText(/ C[SD]T$/)
    await expect(etas.last()).toHaveText(/ M[SD]T$/)
    await expect(page.getByTestId('timeline-time')).toHaveAttribute('title', 'Your time zone')
    await page.keyboard.press('Escape')
    await page.locator('.maplibregl-popup-close-button').click()
    await expect(popup).toBeHidden()

    // Click a checkpoint circle on the WebGL canvas itself.
    await page.waitForTimeout(800)
    const point = await page.evaluate(async () => {
      type M = {
        getSource(id: string): {
          getData(): Promise<{ features: Array<{ geometry: { coordinates: [number, number] } }> }>
        }
        project(c: [number, number]): { x: number; y: number }
      }
      const map = window.__wtr?.map as M
      const fc = await map.getSource('checkpoints').getData()
      // A checkpoint in the unobstructed part of the map (right of the panel, above the timeline).
      return (
        fc.features
          .map((f) => map.project(f.geometry.coordinates))
          .find((p) => p.x > 500 && p.x < 1350 && p.y > 120 && p.y < 700) ?? null
      )
    })
    expect(point).not.toBeNull()
    const box = await page.getByTestId('map').boundingBox()
    await page.mouse.click((box?.x ?? 0) + (point?.x ?? 0), (box?.y ?? 0) + (point?.y ?? 0))
    await expect(popup).toBeVisible()
    await expect(popup).toContainText(/Mile \d+/)
    await page.screenshot({ path: `${SHOTS}/desktop-checkpoint-popup.png` })
  })

  test('selecting a route card highlights it on the map', async ({ page }) => {
    await planDallasDenver(page)
    const nonSelected = page.locator('[data-testid^="route-card-"][data-selected="false"]').first()
    const id = ((await nonSelected.getAttribute('data-testid')) ?? '').slice(-1)
    await nonSelected.locator('.route-card-main').click()
    await expect(page.getByTestId(`route-card-${id}`)).toHaveAttribute('data-selected', 'true')
    const selectedOnMap = await page.evaluate(async () => {
      type M = {
        getSource(id: string): {
          getData(): Promise<{ features: Array<{ properties: { id: string; selected: boolean } }> }>
        }
      }
      const fc = await (window.__wtr?.map as M).getSource('routes').getData()
      return fc.features.filter((f) => f.properties.selected).map((f) => f.properties.id)
    })
    expect(selectedOnMap).toEqual([id])
  })
})

test.describe('trip checks', () => {
  test('a trip to another continent is refused with a clear reason', async ({ page, request }) => {
    // Typed, not picked: the server matches the text worldwide and names the place it found.
    await page.goto('/')
    await pickPlace(page, 'From', 'New York', /New York/)
    const to = page.getByRole('combobox', { name: 'To' })
    await to.fill('London, United Kingdom')
    await to.press('Escape')
    await page.getByRole('button', { name: 'Plan routes' }).click()
    await expect(page.locator('.error-banner')).toContainText(
      'London, England, United Kingdom is outside North America',
      { timeout: 30_000 },
    )
    await expect(page.locator('[data-testid^="route-card-"]')).toHaveCount(0)
    await page.screenshot({ path: `${SHOTS}/desktop-error-london.png` })

    // Coordinates sent directly: abroad is a field error; a point at sea within
    // the continent's box fails the road-snap check instead of routing via a ferry.
    const base = {
      origin: { lon: -74.006, lat: 40.7128, label: 'New York' },
      departure: new Date(Date.now() + 3_600_000).toISOString(),
      load_weight_lb: 34000,
    }
    const london = await request.post('http://127.0.0.1:8000/api/routes/plan', {
      data: { ...base, destination: { lon: -0.1276, lat: 51.5072, label: 'London' } },
    })
    expect(london.status()).toBe(400)
    expect(JSON.stringify(await london.json())).toContain('North America')
    const atSea = await request.post('http://127.0.0.1:8000/api/routes/plan', {
      data: { ...base, destination: { lon: -60, lat: 40, label: 'Atlantic' } },
    })
    expect(atSea.status()).toBe(422)
    const atSeaBody = (await atSea.json()) as { detail: string }
    expect(atSeaBody.detail).toMatch(/^No drivable road route found/)
  })

  test("an island destination gets our message, not the routing engine's", async ({ page }) => {
    await page.goto('/')
    await pickPlace(page, 'From', 'Dallas', /Dallas.*Texas/)
    const to = page.getByRole('combobox', { name: 'To' })
    await to.fill('Honolulu, Hawaii')
    await to.press('Escape')
    await page.getByRole('button', { name: 'Plan routes' }).click()
    const banner = page.locator('.error-banner')
    await expect(banner).toContainText('No drivable road route found between these places.', {
      timeout: 60_000,
    })
    await expect(banner).toContainText('on an island')
    await expect(banner).not.toContainText(/Impossible route|NoRoute/)
  })

  test('typed "London" resolves to London, Ontario; the first suggestion wins', async ({
    page,
  }) => {
    await page.goto('/')
    await pickPlace(page, 'From', 'Detroit', /Detroit.*Michigan/)
    const to = page.getByRole('combobox', { name: 'To' })
    await to.fill('London')
    await to.press('Escape')
    const response = page.waitForResponse((r) => r.url().includes('/api/routes/plan'))
    await page.getByRole('button', { name: 'Plan routes' }).click()
    const plan = (await (await response).json()) as { request: { destination: { label: string } } }
    expect(plan.request.destination.label).toMatch(/London.*Ontario/)
    await expect(page.getByTestId('recommendation-title')).toBeVisible({ timeout: 90_000 })
  })

  test('the same place twice is caught before any request', async ({ page }) => {
    const planRequests: string[] = []
    page.on('request', (r) => {
      if (r.url().includes('/api/routes/plan')) planRequests.push(r.url())
    })
    await page.goto('/')
    await pickPlace(page, 'From', 'Dallas', /Dallas.*Texas/)
    await pickPlace(page, 'To', 'Dallas', /Dallas.*Texas/)
    await page.getByRole('button', { name: 'Plan routes' }).click()
    await expect(page.getByText(/Origin and destination are the same place/)).toBeVisible()
    await expect(page.getByRole('combobox', { name: 'To' })).toBeFocused()
    expect(planRequests).toEqual([])
    await page.screenshot({ path: `${SHOTS}/desktop-error-same-place.png` })
  })

  test('Austin → San Antonio alternatives are genuinely different roads, no detour spurs', async ({
    page,
  }) => {
    const plan = await planPicked(
      page,
      ['Austin, Texas', /Austin.*Texas/],
      ['San Antonio, Texas', /San Antonio.*Texas/],
    )
    const routes = plan.routes
    expect(routes.length).toBeGreaterThanOrEqual(2)
    if (routes.length < 3)
      await expect(page.getByText(/genuinely different routes|Only one route/)).toBeVisible()

    // Names come from road refs and tell the routes apart.
    const names = routes.map((r) => r.name)
    expect(new Set(names).size).toBe(names.length)
    for (const name of names) expect(name).toMatch(/^via (I|US|TX|FM|SH|Loop)[- ]/)

    for (const r of routes) {
      expect(r.distance_mi).toBeGreaterThan(70)
      expect(r.distance_mi).toBeLessThan(130)
      // No leg drives up a side road and back again.
      expect(longestOutAndBack(r.geometry), `route ${r.id}`).toBe(0)
    }
    // Every pair differs: never ≥90% shared, and ≥80% shared only with ≥20 km of own road.
    for (const a of routes) {
      for (const b of routes) {
        if (a === b) continue
        const o = overlap(a.geometry, b.geometry)
        expect(o.share, `${a.id} on ${b.id}`).toBeLessThan(0.9)
        if (o.share >= 0.8) expect(o.uniqueM, `${a.id} on ${b.id}`).toBeGreaterThanOrEqual(20_000)
      }
    }
    const fit = await placementOnMap(page, [plan.request.origin, plan.request.destination])
    expect(fit).toEqual([
      { onMap: true, covered: false },
      { onMap: true, covered: false },
    ])
    await waitForHeatmap(page)
    await page.waitForTimeout(1200)
    await page.screenshot({ path: `${SHOTS}/desktop-austin-san-antonio.png` })
  })
})

test.describe('forecast heatmap', () => {
  test('scrubbing 0–48 h updates the heatmap with no network requests', async ({ page }) => {
    await planDallasDenver(page)
    await waitForHeatmap(page)
    const apiCalls: string[] = []
    page.on('request', (r) => {
      if (r.url().includes('/api/')) apiCalls.push(r.url())
    })

    const slider = page.getByTestId('hour-slider')
    for (const hour of [6, 18, 30, 48, 0]) {
      await slider.fill(String(hour))
      await expect.poll(async () => (await debug(page)).lastHeatHour).toBe(hour)
      await expect(page.getByText(`+${hour} h`)).toBeVisible()
    }

    // Measure: step through all 49 hours as fast as the browser renders.
    const perf = await page.evaluate(async () => {
      const input = document.querySelector<HTMLInputElement>('[data-testid="hour-slider"]')
      if (!input) throw new Error('slider missing')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)))
      const durations: number[] = []
      let mismatches = 0
      for (let h = 1; h <= 48; h++) {
        const start = performance.now()
        setter?.call(input, String(h))
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await frame()
        await frame()
        durations.push(performance.now() - start)
        if (window.__wtr?.lastHeatHour !== h) mismatches++
      }
      durations.sort((a, b) => a - b)
      return {
        median: durations[Math.floor(durations.length / 2)] ?? 0,
        p95: durations[Math.floor(durations.length * 0.95)] ?? 0,
        mismatches,
      }
    })
    console.log(
      `heatmap scrub: median ${perf.median.toFixed(1)} ms, p95 ${perf.p95.toFixed(1)} ms per hour step (2 frames incl.)`,
    )
    expect(perf.mismatches).toBe(0)
    // Two animation frames per step (~33 ms at 60 fps); allow headroom for software GL in CI.
    expect(perf.median).toBeLessThan(80)
    expect(apiCalls).toEqual([])
  })

  test('play animates the forecast hour and metric switch updates the legend', async ({ page }) => {
    await planDallasDenver(page)
    await waitForHeatmap(page)
    await page.getByTestId('play-button').click()
    await expect
      .poll(async () => (await debug(page)).lastHeatHour, { timeout: 10_000 })
      .toBeGreaterThan(2)
    await page.getByTestId('play-button').click()
    const paused = (await debug(page)).lastHeatHour
    await page.waitForTimeout(800)
    expect((await debug(page)).lastHeatHour).toBe(paused)

    await page.getByRole('radio', { name: 'Wind', exact: true }).click()
    const scale = page.getByTestId('heat-scale')
    await expect(scale.locator('.legend-note')).toHaveText('Heatmap: wind (mph)')
    await expect(scale.getByRole('listitem')).toHaveText(['0', '25', '35', '45', '55'])
    await page.getByRole('radio', { name: 'Snow', exact: true }).click()
    await expect(scale.locator('.legend-note')).toHaveText('Heatmap: snow (in/hr)')
    await expect(scale.getByRole('listitem')).toHaveText(['0', '0.5', '1.0', '2.0', '>3.0'])
    await page.getByTestId('hour-slider').fill('12')
    await page.waitForTimeout(800)
    await page.screenshot({ path: `${SHOTS}/desktop-heatmap-snow.png` })
  })

  test('the truck marker follows the slider along the selected route', async ({ page }) => {
    await planDallasDenver(page)
    const truck = page.getByTestId('truck-marker')
    await expect(truck).toBeVisible()
    await page.waitForTimeout(1200) // let the trip's fit animation start and finish
    await mapSettled(page)
    const before = await truck.boundingBox()
    await page.getByTestId('hour-slider').fill('7')
    await expect(truck).toHaveAttribute('data-status', 'enroute')
    const after = await truck.boundingBox()
    expect(
      Math.abs((after?.y ?? 0) - (before?.y ?? 0)) + Math.abs((after?.x ?? 0) - (before?.x ?? 0)),
    ).toBeGreaterThan(50)
    await page.getByTestId('hour-slider').fill('40')
    await expect(truck).toHaveAttribute('data-status', 'arrived')
  })
})

test.describe('what-if storm (simulated weather)', () => {
  test('a windstorm on the fastest route changes the plan and is clearly labelled', async ({
    page,
  }) => {
    const { plan, heat } = await planWhatIf(page, 'Windstorm')
    expect(plan.scenario.kind).toBe('wind')
    expect(heat.scenario).toEqual(plan.scenario)
    await expect(page.getByTestId('sim-banner').first()).toContainText('Simulated weather')
    await expect(page.locator('.sim-banner[data-compact="true"]')).toBeVisible()

    // The storm sits on Route A's midpoint at its ETA: A must carry No Travel/Severe miles,
    // and the recommendation explains the trade-off instead of picking the fastest.
    const analysis = plan.analyses['25']
    const aMiles = analysis?.routes.A?.summary.miles_by_level ?? {}
    expect((aMiles.no_travel ?? 0) + (aMiles.severe ?? 0)).toBeGreaterThan(0)
    expect(analysis?.recommendation.route_id).not.toBe('A')
    await expect(page.getByTestId('recommendation-summary')).toHaveText(
      /has the least weather risk|is both the lowest-risk/,
    )

    // The rendered field encodes the forecast value: at every grid node the
    // interpolated score equals that node's wind score, including No Travel ones.
    await page.getByRole('radio', { name: 'Wind', exact: true }).click()
    const peakHour = Math.round(
      (Date.parse(plan.scenario.peak_time) - Date.parse(heat.times[0] ?? '')) / 3_600_000,
    )
    await page.getByTestId('hour-slider').fill(String(peakHour))
    await expect.poll(async () => (await debug(page)).lastHeatHour).toBe(peakHour)
    const row = heat.wind_mph[peakHour] ?? []
    const nodes = heat.points
      .map((p, i) => ({ p, mph: row[i] ?? null }))
      .filter((n): n is { p: [number, number]; mph: number } => n.mph !== null)
      .sort((a, b) => b.mph - a.mph)
    expect(nodes[0]?.mph ?? 0).toBeGreaterThanOrEqual(55)
    const probes = [nodes[0], nodes[Math.floor(nodes.length / 3)], nodes.at(-1)]
    for (const n of probes) {
      if (!n) continue
      const shown = await page.evaluate(
        ([lon, lat]) => window.__wtr?.heatSample?.(lon, lat) ?? -1,
        n.p,
      )
      expect(shown).toBeCloseTo(windScore(n.mph), 2)
    }
    const centre = await page.evaluate(([lon, lat]) => window.__wtr?.heatSample?.(lon, lat) ?? -1, [
      plan.scenario.lon,
      plan.scenario.lat,
    ] as const)
    expect(centre).toBeGreaterThanOrEqual(4) // No Travel at the core

    const info = await page.evaluate(() => ({
      ms: window.__wtr?.heatBuildMs ?? -1,
      size: window.__wtr?.heatSize ?? [0, 0],
    }))
    console.log(`heat raster: ${info.size[0]}×${info.size[1]} px built in ${info.ms.toFixed(0)} ms`)
    await page.waitForTimeout(1200)
    await page.screenshot({ path: `${SHOTS}/desktop-whatif-windstorm.png` })

    // Zoomed in, the field stays continuous (no grid cells) around the core.
    await page.evaluate(
      ([lon, lat]) =>
        (window.__wtr?.map as { jumpTo(o: unknown): void }).jumpTo({ center: [lon, lat], zoom: 7 }),
      [plan.scenario.lon, plan.scenario.lat] as const,
    )
    await page.waitForTimeout(2000)
    await page.screenshot({ path: `${SHOTS}/desktop-heatmap-zoom.png` })
  })

  test('a blizzard shows on the snow layer', async ({ page }) => {
    const { plan } = await planWhatIf(page, 'Blizzard')
    expect(plan.scenario.kind).toBe('snow')
    await waitForHeatmap(page)
    await page.getByRole('radio', { name: 'Snow', exact: true }).click()
    const peakHour = Math.round(
      (Date.parse(plan.scenario.peak_time) - Date.parse(plan.request.departure)) / 3_600_000,
    )
    await page.getByTestId('hour-slider').fill(String(Math.max(0, peakHour)))
    await expect.poll(async () => (await debug(page)).lastHeatHour).toBe(Math.max(0, peakHour))
    const centre = await page.evaluate(([lon, lat]) => window.__wtr?.heatSample?.(lon, lat) ?? -1, [
      plan.scenario.lon,
      plan.scenario.lat,
    ] as const)
    expect(centre).toBeGreaterThanOrEqual(3)
    await page.waitForTimeout(1200)
    await page.screenshot({ path: `${SHOTS}/desktop-whatif-blizzard.png` })
  })
})

test.describe('degraded mode', () => {
  test('a failed corridor forecast keeps the plan and can be retried', async ({ page }) => {
    let failures = 0
    await page.route('**/api/heatmap', async (route) => {
      if (failures++ === 0) {
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({
            error: 'upstream_unavailable',
            detail: 'Open-Meteo is unavailable right now (rate limited). Please try again.',
          }),
        })
      } else {
        await route.continue()
      }
    })
    await planDallasDenver(page)
    const note = page.locator('.timeline-note-error')
    await expect(note).toContainText('Corridor heatmap unavailable')
    await expect(note).toContainText(
      'Routes, checkpoints and the recommendation above are complete',
    )
    // The plan itself is fully usable.
    await expect(page.locator('[data-testid^="route-card-"]')).toHaveCount(3)
    await expect.poll(() => checkpointCount(page)).toBeGreaterThan(0)
    await note.getByRole('button', { name: 'Retry' }).click()
    await waitForHeatmap(page)
    await expect(note).toBeHidden()
  })

  test('a failed re-plan keeps the previous plan and its heatmap', async ({ page }) => {
    await planDallasDenver(page)
    await waitForHeatmap(page)
    const before = await debug(page)
    expect(before.lastHeatPixels).toBeGreaterThan(0)

    // The next plan fails (as an impossible trip would); nothing of the old one may go missing.
    await page.route('**/api/routes/plan', async (route) => {
      await new Promise((r) => setTimeout(r, 1500))
      await route.fulfill({
        status: 422,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'no_route',
          detail: 'No drivable road route found between these places.',
        }),
      })
    })
    let heatRequests = 0
    page.on('request', (r) => {
      if (r.url().includes('/api/heatmap')) heatRequests++
    })
    // The driver has panned; a failed re-plan must not snap the view back.
    await page.waitForTimeout(1200) // the plan's fit animation has finished
    const map = page.getByTestId('map')
    const box = await map.boundingBox()
    const [cx, cy] = [(box?.x ?? 0) + 900, (box?.y ?? 0) + 400]
    await page.mouse.move(cx, cy)
    await page.mouse.down()
    await page.mouse.move(cx - 120, cy - 60, { steps: 6 })
    await page.mouse.up()
    await mapSettled(page) // drag inertia
    const camera = () =>
      page.evaluate(() => {
        const m = window.__wtr?.map as {
          getCenter(): { lng: number; lat: number }
          getZoom(): number
        }
        const c = m.getCenter()
        return [c.lng.toFixed(4), c.lat.toFixed(4), m.getZoom().toFixed(3)]
      })
    const panned = await camera()

    await page.getByLabel('Load weight').fill('36000')
    await page.getByRole('button', { name: 'Plan routes' }).click()
    // While it loads, the last plan stays on the map, dimmed, with a status pill.
    await expect(page.getByTestId('map-busy')).toBeVisible()
    await expect(page.locator('.map-area')).toHaveAttribute('data-busy', 'true')
    expect(await checkpointCount(page)).toBeGreaterThan(0)
    await expect(page.locator('.error-banner')).toContainText('No drivable road route found')
    await expect(page.getByTestId('map-busy')).toBeHidden()
    await page.waitForTimeout(1200)
    expect(await camera()).toEqual(panned)
    await expect(page.getByTestId('previous-plan-note')).toBeVisible()

    await expect(page.locator('[data-testid^="route-card-"]')).toHaveCount(3)
    await expect(page.locator('.timeline-note-error')).toHaveCount(0)
    await expect(page.getByTestId('hour-slider')).toBeVisible()
    // The heatmap is still painted and still follows the slider.
    await page.getByTestId('hour-slider').fill('12')
    await expect.poll(async () => (await debug(page)).lastHeatHour).toBe(12)
    const after = await debug(page)
    expect(after.lastHeatPixels).toBeGreaterThan(0)
    expect(heatRequests).toBe(0)
  })
})

test.describe('states and layout', () => {
  test('client validation and server errors are explained', async ({ page }) => {
    await page.goto('/')
    await page.getByLabel('Load weight').fill('250000')
    await page.getByRole('button', { name: 'Plan routes' }).click()
    // Every problem is shown at once, next to its field, and focus goes to the first.
    await expect(page.getByTestId('form-errors')).toHaveText(
      'Fix the 3 highlighted fields to plan this trip.',
    )
    await expect(page.getByText('Enter where the trip starts.')).toBeVisible()
    await expect(page.getByText('Enter where the trip ends.')).toBeVisible()
    await expect(page.getByText(/Enter a load weight between 0 and/)).toBeVisible()
    await expect(page.getByRole('combobox', { name: 'From' })).toBeFocused()
    await page.screenshot({ path: `${SHOTS}/desktop-form-errors.png` })
    await page.getByLabel('Load weight').fill('34000')

    await page.route('**/api/routes/plan', (route) =>
      route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'upstream_unavailable',
          detail: 'OSRM is unavailable right now (rate limited). Please try again.',
        }),
      }),
    )
    await page.getByRole('button', { name: 'Try Dallas to Denver' }).click()
    await page.getByRole('button', { name: 'Plan routes' }).click()
    await expect(page.locator('.error-banner')).toContainText('OSRM is unavailable right now')
  })

  test('loading state shows progress messaging', async ({ page }) => {
    await page.route('**/api/routes/plan', async (route) => {
      await new Promise((r) => setTimeout(r, 2500))
      await route.continue()
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Try Dallas to Denver' }).click()
    await page.getByRole('button', { name: 'Plan routes' }).click()
    await expect(page.getByText('Finding three distinct routes')).toBeVisible()
    await expect(page.locator('.stage-list li[data-state="active"]')).toHaveText(
      /Sampling checkpoints/,
      { timeout: 5_000 },
    )
    await page.screenshot({ path: `${SHOTS}/desktop-loading.png` })
    await expect(page.getByTestId('recommendation-title')).toBeVisible({ timeout: 90_000 })
  })

  test('light theme', async ({ page }) => {
    await planDallasDenver(page)
    await page.getByRole('button', { name: 'Switch to light map' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    await waitForHeatmap(page)
    // Overlays are re-added after the basemap swap.
    await expect.poll(() => checkpointCount(page)).toBeGreaterThan(0)
    await page.waitForTimeout(1500)
    await page.screenshot({ path: `${SHOTS}/desktop-light.png` })
    await page.getByRole('button', { name: 'Switch to dark map' }).click()
  })

  test('mobile layout stacks map and planner without horizontal scroll', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/')
    await page.waitForFunction(() => {
      const map = window.__wtr?.map as { loaded?: () => boolean } | undefined
      return map?.loaded?.() ?? false
    })
    await page.waitForTimeout(800)
    await page.screenshot({ path: `${SHOTS}/mobile-empty.png` })
    await page.getByRole('button', { name: 'Try Dallas to Denver' }).click()
    const response = page.waitForResponse((r) => r.url().includes('/api/routes/plan'))
    await page.getByRole('button', { name: 'Plan routes' }).click()
    const plan = (await (await response).json()) as {
      request: { origin: Lonlat; destination: Lonlat }
    }
    await expect(page.getByTestId('recommendation-title')).toBeVisible({ timeout: 90_000 })
    // The recommendation is scrolled into view, below the sticky map, without a manual scroll.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const r = document.querySelector('[data-testid="recommendation-title"]')
          const top = r?.getBoundingClientRect().top ?? -1
          return window.scrollY > 0 && top >= 0 && top < window.innerHeight
        }),
      )
      .toBe(true)
    await waitForHeatmap(page)
    // Touch targets are at least 44 px (the visible chip may be smaller; its hit area is not).
    const small = await page.evaluate(() => {
      const sel =
        '.segment, .chip, .icon-button, .play-button, .maplibregl-ctrl-zoom-in, .maplibregl-ctrl-zoom-out, [data-testid="hour-slider"], .toggle'
      return Array.from(document.querySelectorAll<HTMLElement>(sel))
        .filter((el) => el.getClientRects().length > 0)
        .map((el) => {
          const r = el.getBoundingClientRect()
          const after = getComputedStyle(el, '::after')
          const w =
            after.content !== 'none' ? Math.max(r.width, parseFloat(after.width) || 0) : r.width
          const h =
            after.content !== 'none' ? Math.max(r.height, parseFloat(after.height) || 0) : r.height
          return { what: el.className || el.tagName, w: Math.round(w), h: Math.round(h) }
        })
        .filter((t) => t.w < 44 || t.h < 44)
    })
    expect(small).toEqual([])
    await page.evaluate(() => window.scrollTo(0, 0))
    // Both ends of the trip are on screen and clear of the legend, controls and timeline.
    const fit = await placementOnMap(page, [plan.request.origin, plan.request.destination])
    expect(fit).toEqual([
      { onMap: true, covered: false },
      { onMap: true, covered: false },
    ])
    // Measure at the top of the page: the map is sticky, so its position follows the scroll.
    await page.evaluate(() => window.scrollTo(0, 0))
    const layout = await page.evaluate(() => {
      const map = document.querySelector('.map-area')?.getBoundingClientRect()
      const panel = document.querySelector('.panel')?.getBoundingClientRect()
      return {
        scrollWidth: document.documentElement.scrollWidth,
        width: window.innerWidth,
        mapBottom: map?.bottom ?? 0,
        mapHeight: map?.height ?? 0,
        panelTop: panel?.top ?? 0,
      }
    })
    expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width)
    expect(layout.mapHeight).toBeGreaterThan(300)
    expect(layout.panelTop).toBeGreaterThan(layout.mapBottom - 40)
    await expect(page.getByTestId('hour-slider')).toBeVisible()
    await page.waitForTimeout(1000)
    await page.screenshot({ path: `${SHOTS}/mobile-results.png` })
    await page.getByTestId('recommendation-title').scrollIntoViewIfNeeded()
    await page.screenshot({ path: `${SHOTS}/mobile-results-scrolled.png` })

    // Tapping a checkpoint in the list (below the map) brings the map back and shows
    // its popup on screen, clear of the timeline.
    const selected = page.locator('[data-selected="true"]')
    await selected.getByRole('button', { name: /checkpoints$/ }).click()
    await selected.getByRole('list', { name: 'Checkpoints' }).getByRole('button').nth(3).click()
    const popup = page.getByTestId('checkpoint-popup')
    await expect(popup).toBeVisible()
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0)
    await page.waitForTimeout(900) // camera ease
    const placement = await page.evaluate(() => {
      const p = document.querySelector('.maplibregl-popup')?.getBoundingClientRect()
      const t = document.querySelector('.timeline')?.getBoundingClientRect()
      const l = document.querySelector('.legend')?.getBoundingClientRect()
      if (!p || !t || !l) return null
      return {
        onScreen: p.top >= 0 && p.bottom <= window.innerHeight,
        clearOfTimeline: p.bottom <= t.top || p.top >= t.bottom,
        clearOfLegend: p.top >= l.bottom,
      }
    })
    expect(placement).toEqual({ onScreen: true, clearOfTimeline: true, clearOfLegend: true })
    await page.screenshot({ path: `${SHOTS}/mobile-checkpoint-popup.png` })
  })
})
