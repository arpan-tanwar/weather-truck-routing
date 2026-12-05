# Headwind: weather-aware truck routing

**Live demo: <URL>** (not deployed yet; see [Deployment](#deployment))

A React + Django app that helps a truck driver pick the safest of three routes. For every route it checks
the forecast **at the hour the truck will actually reach each checkpoint**, applies the wind / rain / snow
thresholds and the load-weight rules, and recommends a route by Severe miles, High miles, average risk
and drive time. A 0–48 hour corridor heatmap with a scrubbable timeline shows how the weather moves
around the trip.

![Dallas to Denver, desktop](docs/screenshots/desktop-dallas-denver.png)

| What-if windstorm (simulated) | Heatmap close-up | Checkpoint popup | Mobile |
| --- | --- | --- | --- |
| ![windstorm](docs/screenshots/desktop-whatif-windstorm.png) | ![zoom](docs/screenshots/desktop-heatmap-zoom.png) | ![popup](docs/screenshots/desktop-checkpoint-popup.png) | ![mobile](docs/screenshots/mobile-results.png) |

| Austin → San Antonio: three different roads | Impossible trip refused | Every form error at once |
| --- | --- | --- |
| ![austin](docs/screenshots/desktop-austin-san-antonio.png) | ![london](docs/screenshots/desktop-error-london.png) | ![errors](docs/screenshots/desktop-form-errors.png) |

---

## Contents

- [What it does](#what-it-does)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
  - [Architecture](#architecture)
  - [Trips that cannot be driven](#trips-that-cannot-be-driven)
  - [Three distinct routes](#three-distinct-routes)
  - [Truck timing: speed cap and hours of service](#truck-timing-speed-cap-and-hours-of-service)
  - [Checkpoints and ETAs](#checkpoints-and-etas)
  - [Weather at the ETA](#weather-at-the-eta)
  - [Risk rules and boundary decisions](#risk-rules-and-boundary-decisions)
  - [Recommendation](#recommendation)
  - [Corridor heatmap and timeline](#corridor-heatmap-and-timeline)
  - [What-if: simulated storm](#what-if-simulated-storm)
  - [Weather quota and failure handling](#weather-quota-and-failure-handling)
- [API reference](#api-reference)
- [Testing](#testing)
- [Deployment](#deployment)
- [Assumptions and limitations](#assumptions-and-limitations)
- [Project layout](#project-layout)

## What it does

| Requirement | Where |
| --- | --- |
| Origin, destination, departure date/time, load weight | Trip form with debounced place autocomplete (Photon), load presets and a live hint explaining which load rule applies |
| 3 route options from a routing API | OSRM alternatives, topped up with via-point detours; near-copies and detours that double back are rejected, and the app says so when fewer than three genuinely different routes exist ([details](#three-distinct-routes)) |
| Weather every 10 / 25 / 50 mi at the truck's ETA | All three intervals are computed in one request, so the 10/25/50 toggle is instant |
| Risk from the thresholds and load rules | Pure Python risk engine, every boundary unit-tested |
| Recommend the best route | Lexicographic ranking, a one-sentence summary of why ("All routes are Low risk, so the fastest one is recommended.") and a sentence per competitor explaining why it lost |
| Routes, checkpoints, risk levels, ETAs, summaries on a map | MapLibre GL map, selectable routes, risk-coloured checkpoints with popups, route cards with stacked risk bars |
| Corridor heatmap with a 0–48 h slider | Smooth value field clipped to the corridor, legend in real units, 49 hourly frames shipped once; scrubbing never hits the network |

Extras that serve the core flow: a moving truck marker and a per-hour risk ribbon on the timeline that
show where the selected route's truck is at each forecast hour, play/pause animation, heatmap metric
switch (risk / wind / rain / snow), an opt-in [what-if storm](#what-if-simulated-storm) for calm days
(clearly marked as simulated), keyboard-accessible checkpoint list, light/dark basemaps, and a
responsive layout down to phone width.

## Quick start

Requirements: Python 3.12 with [uv](https://docs.astral.sh/uv/), Node 20.19+ (or 22+). No API keys are needed.

```bash
make install   # uv sync + npm ci + Playwright's Chromium
make dev       # Django on :8000 and Vite on :5173 (Vite proxies /api)
```

Open http://127.0.0.1:5173 and press **Try Dallas to Denver**, then **Plan routes**.

Without `make`:

```bash
cd backend && uv sync && DJANGO_DEBUG=1 uv run python manage.py runserver 127.0.0.1:8000
cd frontend && npm ci && npm run dev
```

Single-service production mode (Django serves the built React app): `make serve`, then open http://127.0.0.1:8000.
Configuration lives in environment variables; see [`.env.example`](.env.example).

## How it works

### Architecture

```mermaid
flowchart LR
  subgraph Browser["React + TypeScript (Vite)"]
    Form[Trip form] --> Planner[usePlanner hook]
    Planner --> Cards[Route cards and recommendation]
    Planner --> Map[MapLibre map]
    Timeline[0–48 h timeline] -- hour store --> Map
  end

  subgraph Django["Django + DRF"]
    Views[views: plan, heatmap, geocode, health] --> PlannerPy[planner.py]
    PlannerPy --> Domain
    PlannerPy --> Services
    subgraph Domain["domain/ (pure Python, no Django)"]
      Risk[risk.py] --- Sampling[sampling.py] --- Forecast[forecast.py]
      Scoring[scoring.py] --- Routes[routes.py] --- Corridor[corridor.py]
      Scenario[scenario.py]
    end
    subgraph Services["services/ (HTTP, retries, cache)"]
      OSRM[osrm.py] --- Meteo[weather.py] --- Geo[geocoding.py]
    end
  end

  Planner -- "POST /api/routes/plan" --> Views
  Planner -- "POST /api/heatmap" --> Views
  Form -- "GET /api/geocode" --> Views
  OSRM --> OSRMAPI[(OSRM public server)]
  Meteo --> OM[(Open-Meteo)]
  Geo --> Photon[(Photon / Nominatim)]
```

```mermaid
sequenceDiagram
  participant UI as Browser
  participant API as Django
  participant R as OSRM
  participant W as Open-Meteo
  UI->>API: POST /api/routes/plan
  API->>R: route with alternatives=3
  opt fewer than 3 distinct routes
    API->>R: via-point routes (left/right offsets, 2 at a time)
  end
  API->>API: sample checkpoints at 10/25/50 mi, interpolate ETAs
  API->>W: hourly forecasts, batches of 100 locations, in parallel
  API->>API: classify, score, rank
  API-->>UI: routes, checkpoints, summaries, recommendation
  UI->>API: POST /api/heatmap (simplified route lines)
  API->>W: 49 hourly frames for the corridor grid
  API-->>UI: columnar arrays [hour][node]
  Note over UI: scrubbing re-colours one raster, no network
```

The risk logic lives in `backend/routing/domain/` as plain Python with no Django or HTTP imports, so it
is easy to read, test exhaustively and reuse. `planner.py` wires it to the services; views only validate
input and format output.

### Trips that cannot be driven

A trip is refused with a reason, never planned along a guess (`services/osrm.py`, `services/geocoding.py`,
`views.py`, and the same checks in the trip form):

| Case | What happens |
| --- | --- |
| Place picked from the suggestions | Suggestions only come from North America (Photon `bbox`, Nominatim `countrycodes=us,ca,mx`). |
| Place typed and not picked ("London, United Kingdom") | The text is matched **worldwide** first. If its best match is abroad the field error names it: "London, England, United Kingdom is outside North America." Matching only within North America would have silently picked a "Kingdom Hall" in Oklahoma. |
| Coordinates outside North America (API) | 400 on that field: "Trips must start and end in North America (US, Canada or Mexico)." |
| A point OSRM can only reach by snapping far away (open sea, an island) | OSRM silently snaps to the nearest road, once 5,535 km away (New York → London snapped to Lisbon). Any endpoint snapped more than 5 km is rejected: 422 "No drivable road route found … The destination is 572 km from the nearest road that connects to the other end of the trip." |
| Routes that need a ferry | The public OSRM server rejects `exclude=ferry` ("Exclude flag combination is not supported"), so ferries are detected from route steps (`mode: "ferry"`) and those routes dropped. If every route needs one: 422 "… needs a ferry crossing, which this planner does not use for trucks." |
| Origin and destination less than 1 mile apart | Checked in the form (also for identical typed text) and again on the server **after** geocoding: 400 on `destination`, "Origin and destination are the same place (less than 1 mile apart)." |

### Three distinct routes

The public OSRM server often returns one or two routes even with `alternatives=3`, so the backend tops
them up (`domain/routes.py`, `planner.build_route_options`), but only with routes a dispatcher would
call different:

1. Ask OSRM for the route with alternatives.
2. If fewer than three distinct routes came back, route **origin → via → destination** through via points
   on a perpendicular to the trip's bearing, at these (position along the fastest route, sideways offset
   as a share of the straight-line distance) pairs, two requests at a time: (½, 15 %), (½, 30 %),
   (⅓, 20 %), (⅔, 20 %), (½, 45 %), each to the left and the right.
3. Via routes are cleaned of **there-and-back spurs**: a repeated coordinate marks a loop, which is cut
   out together with its per-segment durations.
4. A via route that still **turns back on itself at the via point** is rejected: the heading change across
   the via vertex, measured over 1 km and 2 km chords within 3 km of it, is at least 120° at both scales.
   This is the zig-zag up a farm road and back (Austin → San Antonio via FM 306) that loop removal alone
   cannot catch because the two directions use different carriageways. Real mountain switchbacks turn
   sharply at one scale only, so they pass.
5. A candidate is **too similar** to a chosen route when at least 90 % of either lies within 120 m of the
   other, or at least 80 % does and it has under 20 km of road of its own.
6. OSRM's best route is always kept. Remaining candidates are preferred if they take at most 1.6× the
   fastest route's time, then by duration. Routes are labelled A, B, C from fastest to slowest.
7. If fewer than three remain, the app shows what exists and a warning says why: "Only 2 genuinely
   different routes could be found for this trip. Other candidates were rejected because they shared most
   of their road with a route shown here, or doubled back on themselves to reach a detour point."

**Route names** (`domain/naming.py`) come from the road **refs** in OSRM's steps rather than its summary
("US Highway 287"): refs are normalised (`I 35` → `I-35`, `TX 130 Toll` → `TX-130 Toll`), a road
must carry at least 8 % of the route's distance, Interstates outrank US routes outrank state roads, at
most three are listed in driving order, and when two routes would read the same, each also lists the
longest road it uses that the other does not. Austin → San Antonio reads "via I-35", "via US-183, TX-130 Toll, I-10"
and "via I-35, FM-306, US-281".

### Truck timing: speed cap and hours of service

`domain/truck.py`. OSRM's car profile times each segment; the truck model adjusts that:

- **Speed cap**: every segment is slowed to at most `TRUCK_MAX_SPEED_MPH` = 65 mph (a common truck limit
  and fleet governor setting). On the public OSRM server's car speeds this rarely binds (it already
  uses ≤ 65 mph on almost every segment), but it is applied before any ETA so a faster profile could
  not make a truck arrive early.
- **Hours of service** (on by default, a checkbox in the form): a simplified FMCSA property-carrying
  model for one driver who starts the trip fresh, a **30-minute break after 8 h** of driving and a
  **10-hour rest after 11 h** of driving. Stops are placed at the exact mile where the driving clock
  hits those limits and push every later ETA, so the weather is checked when the truck really gets
  there. Dallas → Denver (~14.3 h of driving) becomes ~24.8 h: a break at 8 h and an overnight rest at 11 h.
  Not modelled: the 14-hour on-duty window, 60/70-hour weekly limits, loading time and sleeper-berth splits.
- Route cards show "Trip time" with drive time and stops; the map marks the stops (Z = rest, B = break),
  the timeline ribbon hatches the hours the truck is parked, and the truck marker waits there.

### Checkpoints and ETAs

`domain/sampling.py` walks the full-resolution route geometry by cumulative haversine distance and places
checkpoints at mile 0, every *N* miles, and always at the destination. The ETA at each checkpoint is the
departure time plus the **per-segment durations** (OSRM's, capped at 65 mph) accumulated to that point
(linearly interpolated inside a segment), plus every hours-of-service stop taken before it, so slow city
stretches, fast interstates and overnight rests are all timed.

**Time zones**: every time is shown in the browser's zone with its abbreviation ("Sat, 1:00 AM EST" on
the timeline, popups, checkpoint list and route cards), the departure field is labelled "Your local
time (EST)", and the API speaks UTC. A trip crossing a zone line is still shown in one zone, so ETAs
never jump backwards.

Each checkpoint represents the stretch of road halfway to its neighbours. These stretches tile the route
exactly, so "miles at each level" always add up to the route length. The plan response contains all
three intervals; the 10/25/50 toggle in the UI switches between them without a new request.

### Weather at the ETA

Open-Meteo hourly forecasts (`services/weather.py`), requested for many locations per call:

| Variable | Used as | Units |
| --- | --- | --- |
| `wind_speed_10m` | **Wind** (sustained, 10 m) | mph (Open-Meteo converts) |
| `rain` + `showers` | **Rain** rate. Showers are the convective part (thunderstorms) and are what produce the highest rates, so both count | requested in mm, converted to in/hr by us |
| `snowfall` | **Snow** rate | requested in **cm**, converted to in/hr by us |
| `wind_gusts_10m`, `temperature_2m` | Shown in popups for context only | mph, °F |

Unit conversions are explicit and tested (`domain/units.py`); inches are rounded to 4 decimals so float
noise cannot flip a boundary.

Which forecast hour applies (`domain/forecast.py`):

- **Instantaneous** values (wind, gusts, temperature) use the hour **nearest** the ETA (half past rounds up).
- **Accumulations** (rain, showers, snowfall) are totals over the *preceding* hour, so the value stamped
  `T` covers `(T−1h, T]`. The checkpoint uses the bucket that **contains** the ETA, which is directly an
  in/hr rate.
- ETAs beyond the forecast horizon (Open-Meteo serves about 16 days) get **no** forecast. Those miles are
  reported as *Unknown*, excluded from the average, and a warning is shown. Departures must be within
  the next 10 days and not in the past (15 minutes of grace).

To keep within the free API quota, weather is fetched at the nearest node of a 0.1° lattice (a checkpoint
is at most ~5.5 km from its node, comparable to the global models' resolution). Neighbouring checkpoints
across routes and intervals, and the heatmap grid, share one cached forecast per node. See
[Weather quota and failure handling](#weather-quota-and-failure-handling).

### Risk rules and boundary decisions

`domain/risk.py`. The table uses integer ranges ("25–34"), so the continuous boundaries are defined
explicitly:

| Condition | Low | Moderate | High | Severe | No Travel |
| --- | --- | --- | --- | --- | --- |
| Wind (mph) | < 25 | 25 ≤ w < 35 | 35 ≤ w < 45 | 45 ≤ w < 55 | **≥ 55** |
| Rain (in/hr) | < 0.10 | 0.10 ≤ r < 0.25 | 0.25 ≤ r < 0.50 | 0.50 ≤ r ≤ **1.00** | **> 1.00** |
| Snow (in/hr) | < 0.5 | 0.5 ≤ s < 1.0 | 1.0 ≤ s < 2.0 | 2.0 ≤ s ≤ **3.0** | **> 3.0** |

- Values between the table's integers (34.5 mph) belong to the lower band (< 35).
- Where two ranges share an endpoint (rain 0.25, 0.50; snow 1.0, 2.0) the value goes to the **higher**
  level, the conservative choice.
- Rain exactly 1.00 in/hr and snow exactly 3.0 in/hr are **Severe**; No Travel is strictly greater, as written.
- A checkpoint's level is the **maximum** across wind, rain and snow.

Load rules, applied after the weather level and only ever **escalating** it:

| Rule | Condition |
| --- | --- |
| No Travel for any load | wind ≥ 55 mph |
| No Travel | 45 ≤ wind < 55 mph **and** load > 30,000 lb (strict: 30,000 lb exactly does not trigger) |
| Severe | 35 ≤ wind < 45 mph **and** load > 40,000 lb (strict) |

Rules classify on **sustained** wind as the spec's "wind"; gusts are displayed but not scored. Popups
explain what set the level ("Severe because of the load rule. Wind 35–44 mph with load > 40,000 lb").

### Recommendation

`domain/scoring.py`. For each route: miles at each level, distance-weighted average risk
(Low 0 … No Travel 4), max level, and drive time. Routes are ranked **lexicographically**:

0. Fewest **No Travel** miles. The spec does not rank No Travel, but it is worse than Severe, so any
   route with No Travel miles is flagged *Not drivable* and can never beat a drivable one.
1. Fewest **Severe** miles
2. Fewest **High** miles
3. Lowest **average risk**
4. Shortest **travel time**

Miles are compared at 0.1 mi and average risk at 0.01 so float noise never decides a recommendation; a
full tie keeps the faster route. The API returns a `summary` of the decision that **names the values that
decided it** against the fastest route (so a recommendation that flips on 0.00 vs 0.02 average risk says
so instead of looking arbitrary) and, for every other route, the first criterion that separated it from
the winner, which the UI shows as sentences:

| Situation | Summary |
| --- | --- |
| Every route Low | "All routes are Low risk, so the fastest one is recommended." |
| Same risk everywhere | "All routes carry the same weather risk, so the fastest one is recommended." |
| Safer route is slower | "Route B has the least weather risk. Severe miles are equal; it has 0.0 mi of High conditions vs 25.0 mi on Route A. It takes 1h 30m longer than the fastest route (A), and the risk rules rank safety before time." |
| Decided by a small average | "Route B has the least weather risk. Severe and High miles are equal, so average risk decides: 0.00 vs 0.02 on Route A (0 = all Low, 4 = all No Travel), and even a small difference counts. …" |
| Safest is also fastest | "Route A is both the lowest-risk and the fastest option." |
| Every route has No Travel miles | "Every route crosses No Travel conditions at this departure. Route A has the fewest such miles; consider leaving later." |

### Corridor heatmap and timeline

- **Grid** (`domain/corridor.py`): a regular grid keeping nodes within a buffer (5 % of trip length,
  20–50 km) of any route, with the finest step that stays at or under `HEATMAP_MAX_POINTS` (250) nodes.
  Steps are multiples of the checkpoints' 0.1° lattice (so they share forecasts), and short trips may use
  0.05° (Houston → Galveston: 230 nodes at 0.05°; Austin → San Antonio 0.1°; Dallas → Denver
  0.4° × 0.3°). When it costs no resolution, the grid gets an extra half-step ring of nodes beyond
  the buffer so the edge of the field is interpolated rather than clipped. The response includes the step
  (`grid.lon_step`, `grid.lat_step`) so the browser can treat it as a grid, not a point cloud.
- **Time base**: hour 0 is the departure hour; the slider covers +0 to +48 h (49 frames). The heatmap
  endpoint accepts a departure up to 6 h in the past (plans allow 15 minutes), so Retry still works on
  a plan made an hour ago. Each node
  stores wind, rain, snow and the composite level **with the user's load applied**.
- **What the colour means** (`lib/heatRaster.ts`): the field encodes the forecast **value**, not point
  density. Each metric maps onto a continuous 0–5 score whose integer bands are the risk levels (wind
  25 mph is the start of Moderate, 55 mph the start of No Travel, and so on), so a hue always means the
  same thing as a checkpoint dot of that colour. Within a band the opacity rises with the value; at a
  threshold the two colours cross-fade over a short distance instead of switching on a hard line. Calm
  air is a faint green wash. The legend draws the same gradient with ticks at the band limits in real
  units (mph, in/hr) or, for the risk metric, the level names.
- **Rendering**: one MapLibre `image` source + `raster` layer covering the corridor. When a heatmap
  arrives, the browser builds a raster (up to 1024 px a side, rows evenly spaced in Web Mercator so it
  lines up with the basemap) and precomputes, for every pixel inside the corridor, the 16 grid nodes and
  weights of a clamped **Catmull-Rom** (bicubic) interpolation, falling back to bilinear at the grid
  edge or where a node has no data. The clamp keeps values between their surrounding nodes, so a sharp
  peak never overshoots into a band it does not reach. A per-pixel alpha fades the field out over the
  last 60 % of the buffer by **distance to the nearest route only**, and pixels past the outermost node use
the nearest node's value instead of going blank, so the field hugs the routes as a smooth band instead
of ending in grid-cell stair steps (a unit test fails on the old cell-shaped edge).
- **Smooth scrubbing**: all 49 frames arrive in one columnar response. Moving the slider writes one
  number into a tiny external store; at most once per animation frame the map runs a single
  multiply-add pass over the precomputed stencils into one reused `ImageData` and calls
  `updateImage`. No network requests, no layer or source re-creation, no React re-render of the map.
  On the E2E run (Dallas → Denver, ~560×590 px raster) the build takes ~120 ms once and each hour step
  ~33 ms median, two 60 fps frames; the suite asserts zero API requests while scrubbing.
- **Timeline**: play/pause, metric switch, and a 49-cell risk ribbon showing the selected route's risk at
  the truck's position for each hour (hatched while it is parked at a rest stop), while a truck marker
  moves along the route on the map. On phones it is a compact two-row bar (about 95 px) with the metric
  switch behind a **Layers** button, so the map keeps most of the screen.
- **Camera fit** (`map/fitPadding.ts`): the trip is fitted with padding computed from the **measured**
  boxes of everything floating over the map (planner panel, legend, timeline, banners, controls), and
  refitted by a `ResizeObserver` when they change size (the legend grows when the heatmap arrives) until
  the user moves the map. E2E tests assert both trip ends land inside the visible map, clear of every
  overlay, at 1440 × 900 and 390 × 844.
- **Degraded mode**: if the heatmap request fails, the plan stays on screen and the timeline says so
  ("Corridor heatmap unavailable: … Routes, checkpoints and the recommendation above are complete.") with
  a Retry button.

### What-if: simulated storm

On a calm day every route is Low risk, which makes it hard to see the risk rules work. The trip form has
a collapsed **What-if: simulate a storm** section (Off by default) with three presets:

| Preset | Raises | Core value | Exceeds |
| --- | --- | --- | --- |
| Windstorm | sustained wind (gusts × 1.3) | 62 mph | No Travel (≥ 55) |
| Downpour | rain rate | 1.3 in/hr | No Travel (> 1.0) |
| Blizzard | snowfall rate | 3.5 in/hr | No Travel (> 3.0) |

`domain/scenario.py` places one storm cell on the fastest route's middle checkpoint at the hour its truck
gets there (radius 12 % of the trip, 40–160 km), as a Gaussian bump in space and time (σ 5 h) drifting
east-north-east at a typical 24 km/h. It is overlaid on the **real** forecast with
`max(real, peak · intensity)`, so it never hides real weather, and then the unchanged pipeline runs:
forecast-hour selection, classification, load rules, scoring, recommendation and the heatmap. The core
crosses No Travel and the rings step down through Severe, High and Moderate, so the fastest route
usually loses to a detour, which is the point of the demo.

Simulated results are impossible to mistake for a forecast: a hazard-striped **Simulated weather**
banner sits on the map and above the results, the first API warning says "Do not use this plan for
dispatch", and the response echoes `scenario` with the storm's position and peak.

### Weather quota and failure handling

Open-Meteo's free tier allows roughly 600 calls/minute, 5,000/hour and 10,000/day, where a call covering
many locations counts per location. A fresh Dallas → Denver plan needs ~150 checkpoint locations and up
to 250 heatmap nodes. `services/weather.py` and `services/http.py` keep that cheap and survivable:

- **Dedupe and share**: checkpoints and heatmap nodes snap to the same 0.1° lattice and every interval
  (10/25/50 mi) shares the lookups, so the three intervals cost no more than the 10 mi one.
- **Shared cache keys**: forecasts are requested for a canonical window of at least 3 days, so trips
  departing a few hours apart reuse each other's cached nodes. Entries are fresh for 1 hour and kept for
  6 hours as a fallback.
- **Batching**: 100 locations per request, up to 4 batches in parallel. A batch that succeeds is cached
  even if another one fails, so a retry only pays for what is missing.
- **Point budget**: the heatmap grid is capped at `HEATMAP_MAX_POINTS` (250).
- **Retry/backoff**: timeouts, 5xx and per-minute 429s are retried with exponential backoff and
  `Retry-After`. Hourly or daily quota 429s are **not** retried (they cannot succeed within a request).
- **Degraded mode**: if Open-Meteo fails, nodes with a cached copy up to 6 hours old are served from it
  and the response says how many (`stats.stale_points`, plus a warning in the UI). If the heatmap fails,
  the plan is still shown with a Retry button. Only if there is nothing to fall back on does the API
  return 502 with Open-Meteo's own message ("Hourly API request limit exceeded").
- **Cache backend**: a file cache locally (survives restarts); on Vercel there is no writable disk, so it
  is per-instance memory unless `REDIS_URL` / `KV_URL` points at a shared Redis (recommended, e.g. Upstash).

**Why not fetch the heatmap from the browser?** Fetching Open-Meteo directly from each browser would
spread the quota across users' IPs, but it would mean a second copy of the risk rules and load logic in
TypeScript deciding the colours, no cross-user cache, no way to use an API key without exposing it, and
the what-if storm would have to be reimplemented client-side too. The server keeps one authoritative
risk implementation and one cache shared by everyone; with the deduplication above, a repeated corridor
costs zero upstream calls. For heavy use, set `OPEN_METEO_API_KEY` (commercial tier) rather than moving
the logic to the browser.

## API reference

All endpoints are JSON under `/api/`.

### `POST /api/routes/plan`

```json
{
  "origin": { "label": "Dallas, Texas", "lat": 32.7767, "lon": -96.797 },
  "destination": "Denver, CO",
  "departure": "2026-12-05T15:00:00Z",
  "load_weight_lb": 42000,
  "intervals_miles": [10, 25, 50],
  "scenario": null
}
```

`origin`/`destination` are either `{lat, lon, label?}` in North America or free text (geocoded, see
[Trips that cannot be driven](#trips-that-cannot-be-driven)). `departure` is ISO 8601 (naive values are
UTC) within the next 10 days. `load_weight_lb` is 0–100,000. `intervals_miles` is optional (default all
three). `hours_of_service` is optional (default `true`). `scenario` is optional: `null` (real weather)
or `"wind"`, `"rain"`, `"snow"` for a [simulated storm](#what-if-simulated-storm).

Response (abridged):

```json
{
  "routes": [{ "id": "A", "name": "via US-287, I-25", "source": "primary",
               "tags": ["fastest", "shortest"], "distance_mi": 795.1,
               "drive_s": 51420, "duration_s": 89220,
               "stops": [{ "kind": "break", "mile": 452.3, "lon": -101.2, "lat": 35.1,
                           "start": "2026-12-05T23:00:00Z", "end": "2026-12-05T23:30:00Z" },
                         { "kind": "rest", "mile": 615.8, "...": "..." }],
               "geometry": [[-96.797, 32.776], "..."] }],
  "analyses": {
    "25": {
      "recommendation": {
        "route_id": "B", "ranking": ["B", "C", "A"], "decided_by": "high_miles",
        "summary": "Route B has the least weather risk. It takes 0h 52m longer than the fastest route (A), and the risk rules rank safety before time.",
        "comparisons": [{ "route_id": "A", "criterion": "high_miles", "winner_value": 0.0,
                          "other_value": 25.0, "text": "Fewer High miles than Route A: 0.0 mi vs 25.0 mi" }]
      },
      "routes": {
        "A": {
          "summary": { "rank": 3, "distance_mi": 795.1, "duration_s": 51420,
                       "miles_by_level": { "low": 770.1, "moderate": 0, "high": 25.0, "severe": 0,
                                           "no_travel": 0, "unknown": 0 },
                       "avg_risk": 0.06, "max_level": "high", "drivable": true },
          "checkpoints": [{ "index": 3, "kind": "waypoint", "mile": 75.0, "lat": 33.4, "lon": -97.9,
                            "eta": "2026-12-05T16:21:07Z", "segment_miles": [62.5, 87.5],
                            "weather": { "valid_time": "2026-12-05T16:00:00Z", "wind_mph": 36.2,
                                         "gust_mph": 51.0, "rain_in_hr": 0.0, "snow_in_hr": 0.0, "temp_f": 41 },
                            "risk": { "level": "severe", "score": 3, "label": "Severe",
                                      "factors": { "wind": "high", "rain": "low", "snow": "low" },
                                      "triggered_by": ["load"],
                                      "load_rule": "Wind 35–44 mph with load > 40,000 lb → Severe" } }]
        }
      }
    }
  },
  "corridor": [[[-96.797, 32.776], "..."]],
  "thresholds": { "wind": [{ "level": "moderate", "value": 25.0, "inclusive": true }, "..."] },
  "warnings": [],
  "scenario": null,
  "stats": { "weather_points": 143, "stale_points": 0, "elapsed_ms": 3120 }
}
```

With a scenario, `scenario` is `{ "kind": "wind", "label": "High-wind front", "lon": …, "lat": …,
"peak_time": "…", "radius_km": 95.4, "peak": 62.0, "unit": "mph" }` and `warnings[0]` starts with
"Simulated weather".

### `POST /api/heatmap`

Body: `{ "lines": [[[lon, lat], ...], ...], "departure": "...", "load_weight_lb": 42000, "scenario": null }`
(send back the plan's `corridor`, up to 3 lines, and its `scenario` storm object if any, so the heatmap
shows the same storm). Response: `points` ([lon, lat] per node), `grid` (`lon_step`, `lat_step` in
degrees), `times` (49 ISO hours), `wind_mph`, `rain_in_hr`, `snow_in_hr`, `risk` (level 0–4 with load
rules, `null` where no forecast), each indexed `[hour][node]`, plus `spacing_km`, `buffer_km`,
`thresholds`, `scenario` and `warnings` (stale data, simulation).

### `GET /api/geocode?q=Denver&limit=6`

`{ "results": [{ "label": "Denver, Colorado, United States", "name": "Denver", "detail": "Colorado, United States", "lat": 39.74, "lon": -104.99 }] }`

### `GET /api/health`

`{ "status": "ok" }`

### Errors

| Status | Body | When |
| --- | --- | --- |
| 400 | DRF field errors, e.g. `{"departure": ["Departure time is in the past."]}` | Invalid input; unknown place; place outside North America; origin and destination under 1 mile apart |
| 422 | `{"error": "no_route", "detail": "No drivable road route found between these places. ..."}` | No road between the points, an endpoint more than 5 km from a connected road, or only ferry routes |
| 429 | DRF throttle message | More than `THROTTLE_PLAN` (default 30/min) plans per client |
| 502 | `{"error": "upstream_unavailable", "detail": "Open-Meteo is unavailable right now (rate limited: ...)"}` | Third-party failure after retries |

## Testing

```bash
make test        # backend pytest (327) + frontend Vitest (98), no network
make lint        # ruff, ESLint, Prettier, strict TypeScript
make e2e         # Playwright against the real local stack (17 tests; starts Django and Vite)
make test-live   # backend checks against the real OSRM / Open-Meteo / Photon
```

- **Backend (pytest)**: every wind/rain/snow boundary (24.9/25, 34.9/35, 0.0999/0.10, 1.00/1.0001,
  3.0/3.0001, …), every load rule boundary (30,000 vs 30,000.5 lb, 44.99 vs 45 mph, 54.9 vs 55),
  "rules only escalate", unit conversions, checkpoint count/spacing/ETA monotonicity/endpoints at 10,
  25 and 50 mi, ETA from variable segment speeds, forecast-hour selection, scoring and each tie-break
  level of the recommendation and the decisive values it names, loop removal, turn-back detection at
  via points (a synthetic FM 306 zig-zag) vs real switchbacks, the 90 %/80 % similarity rule and the
  3-route fill with its "fewer routes" warning, road-ref route names, the 65 mph cap and hours-of-service
  stops (exact placement, ETAs after a rest, weather looked up at the delayed ETA), endpoint snap
  distance, ferry detection, North America geocoding (typed foreign places rejected, not swapped for a
  local near-miss), same-place after geocoding, the heatmap's 6 h past-departure window, corridor grid
  (fine 0.05° lattice, edge margin ring),
  HTTP retry/backoff/429 handling (quota 429s not retried), Open-Meteo batching, partial-batch caching and
  stale fallback, the storm scenario (shape, drift, max-overlay, placement, end-to-end through the
  planner), the recommendation summaries, the Vercel entry point and settings (run in a subprocess with
  `VERCEL=1`), and every endpoint with mocked HTTP (respx) including validation and error mapping.
- **Live checks** (`-m live`): Dallas → Denver returns 3 plausible routes, and one checkpoint's wind is
  cross-checked against an independent direct Open-Meteo request.
- **Frontend (Vitest + Testing Library)**: the frontend's mirror of the thresholds, timeline
  interpolation, the heat raster (passes exactly through node values, reproduces linear fields, never
  overshoots a peak, fades at the corridor edge by distance with no grid-cell steps, NaN fallback, colour
  scale and legend), fit padding from overlay boxes, rest stops in the truck position and ribbon, time
  zone labels, every form error shown at once, what-if form and
  simulated banner, heatmap failure and retry, API error handling, form validation and load-rule hints,
  combobox keyboard behaviour, results/recommendation rendering, timeline slider and playback.
- **End-to-end (Playwright, real services)**: plan Dallas → Denver through the autocomplete, 3 routes and
  one recommendation, interval switching without a new request, checkpoint popups from the map canvas and
  from the list, route selection reflected on the map, 0–48 h scrubbing with **zero** API requests and a
  measured per-hour update time, play/pause, metric switch, truck marker movement, the legend's unit
  ticks, a what-if windstorm (route A gains Severe/No Travel miles, the recommendation moves off it, and
  the rendered heat value at grid nodes equals the node's wind score), a blizzard on the snow layer, the
  heatmap-failure degraded mode, loading and error states (all form errors at once), light theme, a
  390 px mobile layout without horizontal scroll, and **trip checks**: New York → "London, United
  Kingdom" refused in the UI, coordinates abroad (400) and at sea (422) refused by the API, the same
  place twice caught before any request, Austin → San Antonio routes pairwise distinct (never ≥ 90 %
  shared, ≥ 80 % only with ≥ 20 km of own road) with no out-and-back spur, and both trip ends inside the
  visible map and clear of every overlay on desktop and phone. Screenshots land in
  `docs/screenshots/`.

## Deployment

The app is deployment-ready but not deployed.

**Vercel (one project)**: `vercel.json` builds the static Vite app (`frontend/dist`) and deploys
`api/index.py`, which exposes the Django WSGI app as one Python 3.12 function (`maxDuration` 60 s).
Rewrites send `/api/*` to the function and everything else to `index.html` (SPA fallback); hashed assets
are cached as immutable.

1. Import the repository in Vercel; leave the framework preset empty and the root directory as the repo
   root (the build and install commands come from `vercel.json`).
2. Set `DJANGO_SECRET_KEY`. Optional: `REDIS_URL` or `KV_URL` (shared cache across instances, strongly
   recommended for the weather quota), `OPEN_METEO_API_KEY` + `OPEN_METEO_BASE_URL`.

What changes on Vercel (`config/settings.py`, keyed on the `VERCEL` env var): `.vercel.app` and
`VERCEL_URL` are added to `ALLOWED_HOSTS`; the cache is Redis when configured, else per-instance memory
(there is no writable disk); upstream timeouts drop to 10 s with 2 retries so a request fits well inside
60 s. There is no database to write to (the app is stateless). Python dependencies come from the root
`requirements.txt`, exported from `backend/uv.lock` (`make requirements`; a test fails if they drift).

Check it locally without an account: `make vercel-check` calls the function's WSGI app with `VERCEL=1`,
and `make vercel-build` runs `vercel build` to produce `.vercel/output` (nothing is uploaded).

**Single service (recommended)**: the root `Dockerfile` builds the React app, pre-compresses it, and runs
Django with gunicorn + WhiteNoise serving both `/api` and the SPA (hashed assets cached as immutable).

```bash
docker build -t weather-truck-routing .
docker run --rm -p 8000:8000 -e DJANGO_ALLOWED_HOSTS=localhost,127.0.0.1 weather-truck-routing
```

- **Render**: `render.yaml` is a Blueprint for that image (health check `/api/health`, generated secret
  key). Push to GitHub, then *New → Blueprint* in Render.
- **Fly.io / Railway / Cloud Run**: use the same Dockerfile; set `DJANGO_ALLOWED_HOSTS`,
  `DJANGO_CSRF_TRUSTED_ORIGINS`, `DJANGO_SECRET_KEY` and `DJANGO_REQUIRE_SECRET=1`. The container listens
  on `$PORT`.

**Split frontend (Netlify etc.) + API elsewhere**: build `frontend/` with
`VITE_API_BASE_URL=https://your-api.example.com` (build command `npm run build`, output `dist`, SPA
fallback to `index.html`), and add the frontend origin to the API's `CORS_ALLOWED_ORIGINS`.

**Production notes**

- Open-Meteo's free tier is for non-commercial use (see
  [quota handling](#weather-quota-and-failure-handling)). For heavier or commercial use set `OPEN_METEO_API_KEY` and
  `OPEN_METEO_BASE_URL=https://customer-api.open-meteo.com`. When a quota is hit, the UI shows
  Open-Meteo's own message (for example "Hourly API request limit exceeded").
- The public OSRM demo server is best-effort. Point `OSRM_BASE_URL` at a self-hosted OSRM (or a truck
  profile such as Valhalla/GraphHopper behind an adapter) for production.
- `CACHE_DIR` should be on a volume shared by workers; the image defaults to `/tmp/wtr-cache`.

## Assumptions and limitations

- Routing uses OSRM's **car** profile with speeds capped at 65 mph; truck restrictions (height, weight,
  hazmat) are not modelled. Hours of service are a simplified one-driver model (see
  [Truck timing](#truck-timing-speed-cap-and-hours-of-service)).
- Trips are limited to North America (US, Canada, Mexico) and to road-only routes (no ferries).
- "Wind" means sustained 10 m wind; gusts are informational.
- Checkpoint weather comes from a node ≤ ~5.5 km away (0.1° lattice) to share lookups.
- The heatmap shows forecasts at fixed hours across the corridor; route risk uses each checkpoint's own
  ETA. The timeline's risk ribbon and truck marker connect the two.
- Heatmap colours interpolate between grid nodes (~10–30 km apart); the authoritative levels are the
  checkpoint classifications from the backend. The risk metric interpolates the node levels, so it shows
  where a level changes, not an exact boundary.
- The what-if storm is a fixed idealised cell, not a meteorological model.
- On Vercel without Redis each function instance has its own cache, so cache hits are less frequent.
- Times are shown in the browser's time zone, labelled with its abbreviation, and sent to the API in UTC.

## Project layout

```
backend/
  config/                 Django settings (env-driven), URLs (API + SPA fallback), WSGI
  routing/
    domain/               Pure logic: risk, units, geo, sampling, forecast, scoring, routes, naming,
                          truck (speed cap, hours of service), corridor, scenario (what-if storm)
    services/             OSRM, Open-Meteo, Photon/Nominatim clients; HTTP retries and caching
    planner.py            Use-cases: build route options, plan trip, build heatmap
    presenters.py         JSON shaping and recommendation sentences
    serializers.py        Request validation
    views.py, urls.py     Endpoints
  tests/                  pytest suite (+ opt-in live tests)
frontend/
  src/api/                Typed client and response types
  src/components/         Trip form, place combobox, results, route cards, timeline, legend
  src/map/                MapView (MapLibre), layer definitions, popup builder, fit padding
  src/lib/                Risk scale, heat raster (interpolation + colours), heatmap frames,
                          timeline maths, formatting, hour store
  e2e/                    Playwright tests against the real stack
docs/
  screenshots/            Captured by the Playwright run
  LOOM_SCRIPT.md          Walkthrough outline
api/index.py              Vercel Python function (Django WSGI app)
vercel.json               Vercel build, function and rewrites
requirements.txt          Python deps for Vercel (exported from backend/uv.lock)
Dockerfile, render.yaml   Single-service deployment
Makefile                  install / dev / test / lint / e2e / serve / docker / vercel-check / vercel-build
```
