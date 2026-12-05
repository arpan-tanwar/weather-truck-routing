# Loom walkthrough script (about 8 minutes)

Have the app running (`make dev`) with a fresh tab on http://127.0.0.1:5173, the repo open in your
editor, and a terminal ready. Times are targets, not limits.

Before recording, run one Dallas → Denver plan once so caches are warm and the demo is snappy.
Optionally pick a second trip that has active weather that day (Denver → Salt Lake City in winter, or
a route through a forecast storm) to show non-green risk.

---

## 1. The problem and the result (0:00–0:45)

- "This is Headwind, a weather-aware routing tool for truck drivers. You give it a trip, a departure
  time and a load weight; it compares three routes by the weather the truck will actually drive into
  and recommends the safest one, balancing risk against door-to-door travel time."
- Point at the layout: map first, planner panel on the left, forecast timeline along the bottom.

## 2. Planning a trip (0:45–2:00)

- Type "Dallas" in From and pick Dallas, Texas from the suggestions (debounced, keyboard-accessible).
  Same for Denver.
- Departure defaults to the next full hour. Change the load from 34,000 to 44,000 lb and read the hint:
  "Over 40,000 lb: wind of 35–44 mph is Severe, 45 mph or more No Travel." The hint tracks the
  same load rules the backend applies.
- Point at the folded **Trip options** box; its summary says "Rest stops". Open it: hours-of-service
  rest stops are on by default (a 30-minute break after 8 h of driving, a 10-hour rest after 11 h, so
  later ETAs, and the weather checked at them, are realistic), and the what-if storm is Off. Close it:
  the default form stays calm.
- Press Plan routes. Narrate the progress steps: finding three distinct routes, sampling checkpoints,
  fetching each checkpoint's forecast for the hour you arrive, scoring. On a phone the page scrolls to
  the recommendation by itself when the plan arrives.

## 3. Reading the recommendation (2:00–3:15)

- Read the headline ("Take Route B") and the reasons, one sentence per competitor, each naming the
  criterion that decided it: "Fewer High miles than Route A: 0.0 mi vs 25.0 mi" or "Faster than
  Route C". A full tie says so plainly: "Ties with Route C on risk and travel time; Route B is listed
  first by its letter."
- Point out that the summary names the decisive values. When the pick looks surprising, for example a
  slower route chosen on a calm day, it says why: "Severe and High miles are equal, so average risk
  decides: 0.00 vs 0.02 on Route A (0 = all Low, 4 = all No Travel), and even a small difference
  counts." A single Moderate checkpoint is enough to flip it, by design: safety before time.
- Explain the ranking order: No Travel miles first (a route with any is not drivable), then Severe
  miles, High miles, average risk, then travel time.
- Walk through a route card: its name from the road refs ("via US-287, I-25"), the Fastest / Shortest
  tags, distance, travel time (driving plus rest stops), arrival in the destination's time zone (MST for
  Denver), the Z (rest) and B (break) stops on the map, the stacked bar of miles per level, Severe /
  High miles and average risk.
- Toggle 10 / 25 / 50 mi. "All three intervals come back in one response, so this is instant; with
  10-mile sampling a short storm is less likely to slip between checkpoints." If the recommendation
  changes with the interval, the selection follows it, unless you picked a route yourself.

## 4. The map and checkpoints (3:15–4:30)

- Click another route on the map or its card to select it; its checkpoints appear colored by risk.
- Click a checkpoint: ETA, wind, gusts, rain and snow rates, temperature, the level, and why
  ("Severe because of the load rule"). The popup names the exact hours: wind is the forecast for the
  hour nearest the ETA, rain and snow the total for the hour that contains it ("3:00–4:00 AM"). Mention gusts are shown for context; the rules use sustained wind.
- Open "Show N checkpoints" in the card: the same data as a keyboard-friendly list; clicking a row flies
  the map there. Each ETA is in that place's own zone: CST leaving Dallas, MST arriving in Denver. The
  timeline, a single clock, stays in your zone and says "your time".

## 5. Heatmap and timeline (4:30–5:45)

- Drag the timeline from Depart to +48h. "The 49 hourly frames for the corridor are downloaded once.
  On the Risk layer each level is one flat colour, smoothed only in space, so a hue always means a level;
  scrubbing re-colours one raster in about two frames and never touches the network."
- Point at the truck marker following the road (not cutting corners) and the risk ribbon above the
  slider: the risk at the truck's position for each hour, from the departure hour to arrival.
- Press play. Switch the heatmap between Risk, Wind, Rain and Snow and note the legend's ticks in mph
  and in/hr at the risk thresholds.
- If the real weather is calm: open **Trip options**, pick the Windstorm what-if and plan again (the
  folded box now reads "Windstorm simulated"). Point at
  the "Simulated weather" banner, the storm on the fastest route, and the recommendation moving to a
  detour. "Same pipeline, only the input forecast is overlaid; it is never shown as real weather."
- Mention degraded mode: if the corridor forecast fails, the plan stays with a Retry button. While a
  new plan loads, the previous one stays on the map, dimmed; if it fails, the previous plan, its
  heatmap and your camera stay exactly as they were.
- Optionally show the light basemap toggle and a phone-width window (map on top with both trip ends
  in view, compact timeline, planner as a sheet).

## 5b. Trips it refuses (about 30 s)

- Plan New York → "London, United Kingdom" typed without picking: "London, England, United Kingdom is
  outside North America." Typed "London" alone resolves like the first suggestion: London, Ontario.
- Dallas → Honolulu: "No drivable road route found between these places. No road connects them (for
  example, one of them is on an island)." Every OSRM error code is mapped to our own words. Mention OSRM would otherwise snap to a road thousands of km away, so any
  endpoint more than 5 km from a connected road, and ferry-only routes, are refused too.
- Pick Dallas in both fields: the same-place error appears next to the To field before any request.
- Austin → San Antonio: three genuinely different roads; detours that zig-zag up a farm road and back
  are rejected, and if fewer than three distinct routes exist the app says so.

## 6. Under the hood (5:45–7:45)

Open the editor:

- `backend/routing/domain/risk.py`: the threshold table as data, with the boundary decisions in the
  docstring (shared endpoints go to the higher level, rain 1.00 and snow 3.0 are Severe, load rules are
  strict > and only escalate).
- `domain/sampling.py`: checkpoints by cumulative distance, ETAs from OSRM's per-segment durations, and
  each checkpoint owning half the road to its neighbours so miles add up exactly.
- `domain/forecast.py`: instantaneous values from the nearest hour, rain and snow from the hourly bucket
  that contains the ETA; snowfall arrives in centimetres and is converted.
- `domain/routes.py` + `planner.build_route_options`: OSRM often returns one route, so via points offset
  left and right fill the gap, spurs are removed, via routes that turn back at the via point are
  rejected, and near-copies (≥ 90 % shared, or ≥ 80 % with under 20 km of their own road) are dropped.
- `domain/truck.py`: the 65 mph cap and the hours-of-service stops that feed every ETA.
- `domain/scoring.py`: the lexicographic key, with No Travel miles as the pre-criterion;
  `presenters.recommendation_summary` turns it into one sentence.
- `domain/scenario.py`: the what-if storm, a drifting Gaussian cell overlaid with `max(real, storm)`.
- `domain/lattice.py`: checkpoints take the forecast of the nearest lattice node; the lattice is 0.1°
  unless a trip would need more than 280 locations, so even Miami → Seattle stays bounded (≤ ~32 km
  from a node).
- `services/weather.py` + `services/http.py`: one cache entry per location serving any window it
  covers, parallel batches, stale fallback; a per-minute quota 429 becomes a 503 with `retry_after_s`
  that the browser retries by itself.
- `domain/corridor.py`: the finest heatmap grid within 220 nodes, aligned with the plan's lattice so it
  reuses cached forecasts: plan plus heatmap stay under 500 locations, below Open-Meteo's ~600/minute.
- Frontend: `lib/heatRaster.ts` precomputes bicubic stencils once so each hour is one pass;
  `map/MapView.tsx` creates layers once and updates sources imperatively, with the heat layer, camera
  fit and markers in their own hooks (`useHeatLayer`, `useTripFit`, `useTruckMarkers`); `lib/hourStore.ts`
  keeps the slider hour outside React so scrubbing doesn't re-render the app.

## 7. Quality and deployment (7:45–8:30)

- Terminal: `make test` (pytest + Vitest) and mention `make e2e`, which drives the real stack with
  Playwright: three routes, interval switching without a request, popups, zero network requests while
  scrubbing (with a timing measurement), mobile layout.
- Deployment: one Vercel project (static Vite build + `api/index.py` Django function, `vercel.json`
  rewrites, `make vercel-build` to check locally), or one Docker image where Django serves the API and
  the built React app (`render.yaml` for Render).
- Close with the trade-offs: car-profile routing (no height/weight restrictions; HOS is a simplified
  one-driver model), the free API
  quotas and how to swap in a commercial Open-Meteo key or self-hosted OSRM.
