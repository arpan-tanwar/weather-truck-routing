import { expect, test, type Page, type Request } from '@playwright/test'

const SHOTS = '../docs/screenshots'

interface DebugInfo {
  heatUpdates: number
  lastHeatHour: number
  lastHeatFeatures: number
}

declare global {
  interface Window {
    __wtr?: DebugInfo & { map: unknown }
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

async function waitForHeatmap(page: Page) {
  await page.waitForFunction(() => (window.__wtr?.heatUpdates ?? 0) > 0, null, { timeout: 90_000 })
}

function debug(page: Page): Promise<DebugInfo> {
  return page.evaluate(() => {
    const d = window.__wtr
    return {
      heatUpdates: d?.heatUpdates ?? 0,
      lastHeatHour: d?.lastHeatHour ?? -1,
      lastHeatFeatures: d?.lastHeatFeatures ?? 0,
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

    await page.getByRole('radio', { name: 'Wind' }).click()
    await expect(page.locator('.legend-note')).toHaveText('Heatmap: wind in mph')
    await expect(page.locator('.legend-limit').first()).toHaveText('≥25')
    await page.getByRole('radio', { name: 'Snow' }).click()
    await expect(page.locator('.legend-note')).toHaveText('Heatmap: snow in in/hr')
    await page.getByTestId('hour-slider').fill('12')
    await page.waitForTimeout(800)
    await page.screenshot({ path: `${SHOTS}/desktop-heatmap-snow.png` })
  })

  test('the truck marker follows the slider along the selected route', async ({ page }) => {
    await planDallasDenver(page)
    const truck = page.getByTestId('truck-marker')
    await expect(truck).toBeVisible()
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

test.describe('states and layout', () => {
  test('client validation and server errors are explained', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('button', { name: 'Plan routes' }).click()
    await expect(page.getByRole('alert')).toHaveText('Enter where the trip starts.')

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
    await page.getByRole('button', { name: 'Plan routes' }).click()
    await expect(page.getByTestId('recommendation-title')).toBeVisible({ timeout: 90_000 })
    await waitForHeatmap(page)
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
  })
})
