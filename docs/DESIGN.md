# Design notes

How Headwind turns three routes and a forecast into a recommendation. The [README](../README.md) has the short version; the HTTP contract is in [API.md](API.md).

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
- [Testing](#testing)
- [Assumptions and limitations](#assumptions-and-limitations)

## Architecture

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
  API->>W: hourly forecasts at the trip's lattice nodes (≤ 280), batches of 100
  API->>API: classify, score, rank
  API-->>UI: routes, checkpoints, summaries, recommendation
  UI->>API: POST /api/heatmap (route lines + weather_grid)
  API->>W: grid nodes not cached yet (≤ 220 in all)
  API-->>UI: columnar arrays [hour][node]
  Note over UI: scrubbing re-colours one raster, no network
```

The risk logic lives in `backend/routing/domain/` as plain Python with no Django or HTTP imports, so it
is easy to read, test exhaustively and reuse. `planner.py` wires it to the services; views only validate
input and format output.

## Trips that cannot be driven

A trip is refused with a reason, never planned along a guess (`services/osrm.py`, `services/geocoding.py`,
`views.py`, and the same checks in the trip form):

| Case | What happens |
| --- | --- |
| Place picked from the suggestions | Suggestions only come from North America (Photon `bbox`, Nominatim `countrycodes=us,ca,mx`). |
| Place typed and not picked ("London") | Resolved like the first suggestion the driver would have seen: the first North American match whose name matches the text before the first comma (London, Ontario). Qualifiers after the comma must fit that match; if they fit a place abroad instead, it is refused by name: "London, United Kingdom" gives "London, England, United Kingdom is outside North America." A name with no North American match at all ("Tokyo") is refused the same way. |
| Coordinates outside North America (API) | 400 on that field: "Trips must start and end in North America (US, Canada or Mexico)." |
| A point OSRM can only reach by snapping far away (open sea, an island) | OSRM silently snaps to the nearest road, once 5,535 km away (New York → London snapped to Lisbon). Any endpoint snapped more than 5 km is rejected: 422 "No drivable road route found … The destination is 572 km from the nearest road that connects to the other end of the trip." |
| OSRM error codes | Every OSRM `code` maps to our own message, never OSRM's text ("Impossible route between points"). `NoRoute`, `NoSegment`, `NoMatch` → 422 "No drivable road route found between these places. No road connects them (for example, one of them is on an island)."; request-shaped codes (`InvalidQuery`, `TooBig`, …) → 502 `routing_rejected` naming the code; anything unknown → 502 `upstream_unavailable`. |
| Routes that need a ferry | The public OSRM server rejects `exclude=ferry` ("Exclude flag combination is not supported"), so ferries are detected from route steps (`mode: "ferry"`) and those routes dropped. If every route needs one: 422 "… needs a ferry crossing, which this planner does not use for trucks." |
| Origin and destination less than 1 mile apart | Checked in the form (also for identical typed text) and again on the server **after** geocoding: 400 on `destination`, "Origin and destination are the same place (less than 1 mile apart)." |

## Three distinct routes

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

## Truck timing: speed cap and hours of service

`domain/truck.py`. OSRM's car profile times each segment; the truck model adjusts that:

- **Speed cap**: every segment is slowed to at most `TRUCK_MAX_SPEED_MPH` = 65 mph (a common truck limit
  and fleet governor setting). On the public OSRM server's car speeds this rarely binds (it already
  uses ≤ 65 mph on almost every segment), but it is applied before any ETA so a faster profile could
  not make a truck arrive early.
- **Hours of service** (on by default; in the form's folded **Trip options**): a simplified FMCSA property-carrying
  model for one driver who starts the trip fresh, a **30-minute break after 8 h** of driving and a
  **10-hour rest after 11 h** of driving. Stops are placed at the exact mile where the driving clock
  hits those limits and push every later ETA, so the weather is checked when the truck really gets
  there. Dallas → Denver (~14.3 h of driving) becomes ~24.8 h: a break at 8 h and an overnight rest at 11 h.
  Not modelled: the 14-hour on-duty window, 60/70-hour weekly limits, loading time and sleeper-berth splits.
- Route cards show **Travel time**, door to door (driving plus every stop), with the driving time and
  stops under it; the map marks the stops (Z = rest, B = break),
  the timeline ribbon hatches the hours the truck is parked, and the truck marker waits there.

## Checkpoints and ETAs

`domain/sampling.py` walks the full-resolution route geometry by cumulative haversine distance and places
checkpoints at mile 0, every *N* miles, and always at the destination. The ETA at each checkpoint is the
departure time plus the **per-segment durations** (OSRM's, capped at 65 mph) accumulated to that point
(linearly interpolated inside a segment), plus every hours-of-service stop taken before it, so slow city
stretches, fast interstates and overnight rests are all timed.

**Time zones**: the API speaks UTC and gives each checkpoint its IANA zone (`timezone`, from Open-Meteo's
`timezone=auto`). A place's times are shown in that place's zone with its abbreviation: checkpoint rows
and popups ("Tue, 11:00 AM MST" in Denver, "Tue, 12:00 PM CST" in Dallas), the route card's arrival (the
destination's zone) and rest-stop tooltips (the nearest checkpoint's zone). The **timeline** is one
continuous clock, so it stays in a single zone, the viewer's, labelled "your time"; the departure field
is labelled "Your local time (CST)" too. An unknown zone falls back to the browser's.

Each checkpoint represents the stretch of road halfway to its neighbours. These stretches tile the route
exactly, so "miles at each level" always add up to the route length. The plan response contains all
three intervals; the 10/25/50 toggle in the UI switches between them without a new request.

## Weather at the ETA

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
- Popups say both: "Wind, gusts and temperature: forecast for 3:00 AM EST. Rain and snow: totals for
  3:00–4:00 AM EST." The API returns the bucket's end as `weather.precip_hour_end` next to `valid_time`.
- ETAs beyond the forecast horizon (Open-Meteo serves about 16 days) get **no** forecast. Those miles are
  reported as *Unknown*, excluded from the average, and a warning is shown. Departures must be within
  the next 10 days and not in the past (15 minutes of grace).

Weather is fetched at the nearest node of a lattice (`domain/lattice.py`), not at each checkpoint, so
neighbouring checkpoints across routes and intervals share one lookup. The lattice is 0.1° unless that
would need more than 280 locations; see [Weather quota and failure handling](#weather-quota-and-failure-handling).

## Risk rules and boundary decisions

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

## Recommendation

`domain/scoring.py`. For each route: miles at each level, distance-weighted average risk
(Low 0 … No Travel 4), max level, and travel time (door to door, including rest stops). Routes are ranked **lexicographically**:

0. Fewest **No Travel** miles. The spec does not rank No Travel, but it is worse than Severe, so any
   route with No Travel miles is flagged *Not drivable* and can never beat a drivable one.
1. Fewest **Severe** miles
2. Fewest **High** miles
3. Lowest **average risk**
4. Shortest **travel time**

Miles are compared at 0.1 mi and average risk at 0.01 so float noise never decides a recommendation.
Routes equal on every criterion, travel time included, are a **full tie**: the earlier letter is listed
first, and the text says exactly that ("Ties with Route C on risk and travel time; Route B is listed
first by its letter.") rather than inventing a reason. The API returns a `summary` of the decision that **names the values that
decided it** against the fastest route (so a recommendation that flips on 0.00 vs 0.02 average risk says
so instead of looking arbitrary) and, for every other route, the first criterion that separated it from
the winner, which the UI shows as sentences:

| Situation | Summary |
| --- | --- |
| Every route Low | "All routes are Low risk, so the fastest one is recommended." |
| Same risk everywhere | "All routes carry the same weather risk, so the fastest one is recommended." |
| Same risk and same time | "All routes are Low risk, and Route A takes the same time as Route B, so it is listed first by its letter." |
| Safer route is slower | "Route B has the least weather risk. Severe miles are equal; it has 0.0 mi of High conditions vs 25.0 mi on Route A. It takes 1h 30m longer than the fastest route (A), and the risk rules rank safety before time." |
| Decided by a small average | "Route B has the least weather risk. Severe and High miles are equal, so average risk decides: 0.00 vs 0.02 on Route A (0 = all Low, 4 = all No Travel), and even a small difference counts. …" |
| Safest is also fastest | "Route A is both the lowest-risk and the fastest option." |
| Every route has No Travel miles | "Every route crosses No Travel conditions at this departure. Route A has the fewest such miles; consider leaving later." |

## Corridor heatmap and timeline

- **Grid** (`domain/corridor.py`): a regular lon/lat grid keeping nodes within a buffer (5 % of trip
  length, 20–50 km) of any route, with the east-west step widened by 1/cos(latitude) so cells stay close
  to square on the ground. Steps are 0.05° or whole multiples of 0.1°. The finest grid holding at most
  `HEATMAP_MAX_POINTS` (220) nodes is found first; then the first grid **aligned** with the plan's weather
  lattice (each step a multiple or a divisor of the lattice step, so nodes land on lattice nodes and reuse
  the plan's cached forecasts) is used if it is at most 10 % coarser. When it still fits, a half-step
  margin ring beyond the buffer lets the edge be interpolated rather than clipped. The browser sends the
  plan's `weather_grid` back with the heatmap request; the response carries the grid steps so the
  browser treats it as a grid, not a point cloud.
- **How coarse it gets**: the node count grows with corridor *area*, about length × 2 × buffer, so a
  fixed budget means spacing grows roughly with the square root of trip length. Measured with the real
  OSRM routes on 5 Dec 2026 (no weather calls needed to count):

  | Trip | Longest route | Plan lattice (lat × lon) | Plan locations | Heatmap nodes, step | Shared | Cold total |
  | --- | --- | --- | --- | --- | --- | --- |
  | Austin → San Antonio | 162 km | 0.1° (≤ 7 km) | 25 | 196, 0.05° × 0.1° (~10 km) | 25 | 196 |
  | Dallas → Denver | 1,418 km | 0.1° (≤ 7 km) | 235 | 182, 0.4° × 0.4° (~44 km) | 13 | 404 |
  | Chicago → New York | 1,500 km | 0.1° (≤ 7 km) | 193 | 184, 0.3° × 0.4° (~34 km) | 13 | 364 |
  | Seattle → Atlanta | 4,452 km | 0.3° × 0.4° (≤ 24 km) | 277 | 181, 0.6° × 0.8° (~68 km) | 78 | 380 |
  | Miami → Seattle | 5,462 km | 0.4° × 0.5° (≤ 32 km) | 268 | 212, 0.6° × 0.8° (~71 km) | 13 | 467 |

  "Shared" heatmap nodes are already in the cache from the plan, so the cold total is what one new trip
  costs against the per-minute quota. Smoothing hides the cells, but a coast-to-coast field is a regional
  overview: route risk always comes from the checkpoints. With `OPEN_METEO_API_KEY` set, the plan keeps
  the 0.1° lattice and the heatmap budget grows with the longest route (1× up to 1,500 km, up to 1.6×).
- **Time base**: hour 0 is the departure hour; the slider covers +0 to +48 h (49 frames). The heatmap
  endpoint accepts a departure up to 6 h in the past (plans allow 15 minutes), so Retry still works on
  a plan made an hour ago. Each node
  stores wind, rain, snow and the composite level **with the user's load applied**.
- **What the colour means** (`lib/heatRaster.ts`): the field encodes the forecast **value**, not point
  density, and a hue always means the same as a checkpoint dot of that colour.
  - **Risk** (the default layer) is discrete: each node holds the backend's level (load rules applied),
    the field is interpolated **in space only**, and every pixel takes the flat colour of the nearest
    level. A Low node next to a threshold stays Low-green rather than blending toward Moderate; the
    legend is five hard-edged blocks.
  - **Wind, rain, snow** are continuous: each maps onto a 0–5 score whose integer bands are the levels
    (wind 25 mph starts Moderate, 55 mph No Travel), opacity rises within a band and colours cross-fade
    briefly at a threshold. The legend draws the same gradient with ticks at the limits in mph or in/hr.
  - Calm air is a faint green wash.
- **Rendering**: one MapLibre `image` source + `raster` layer covering the corridor. When a heatmap
  arrives, the browser builds a raster (up to 1024 px a side, rows evenly spaced in Web Mercator so it
  lines up with the basemap) and precomputes, for every pixel inside the corridor, the 16 grid nodes and
  weights of a clamped **Catmull-Rom** (bicubic) interpolation. Two rings of *ghost* nodes around the
  grid take, each hour, the mean of their neighbours, so the field stays continuous out to the corridor
  edge instead of switching scheme cell by cell (that switch showed as stair steps on coarse
  coast-to-coast grids, most on the flat-coloured Risk layer; a unit test measures the seam); where a
  node has no data it falls back to bilinear. The clamp keeps values between their surrounding nodes, so a sharp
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
  the truck's position for each hour (hatched while it is parked at a rest stop; the first cell is the
  departure itself), while a truck marker moves along the route on the map. The marker follows the
  road: its mile is interpolated between checkpoint ETAs, then placed on the route geometry (cumulative
  distances computed once per route, binary search per frame), so it never cuts a corner. Near either
  end of the trip the pin stands taller so it does not cover the origin or destination marker. On phones it is a compact two-row bar (about 95 px) with the metric
  switch behind a **Layers** button, so the map keeps most of the screen.
- **Camera fit** (`map/fitPadding.ts`): the trip is fitted with padding computed from the **measured**
  boxes of everything floating over the map (planner panel, legend, timeline, banners, controls), and
  refitted by a `ResizeObserver` when they change size (the legend grows when the heatmap arrives) until
  the user moves the map. E2E tests assert both trip ends land inside the visible map, clear of every
  overlay, at 1440 × 900 and 390 × 844.
- **Degraded mode**: if the heatmap request fails, the plan stays on screen and the timeline says so
  ("Corridor heatmap unavailable: … Routes, checkpoints and the recommendation above are complete.") with
  a **Retry now** button. When the failure is Open-Meteo's per-minute limit (503 with `retry_after_s`)
  the browser retries by itself, at most twice, with a countdown.
- **Re-planning keeps the map**: while a new plan loads, the last plan stays on the map, dimmed, with a
  "Planning the new trip · previous plan shown" pill. If the new request fails, nothing changes on the
  map (the heatmap belongs to the last plan that succeeded) and an error banner says the previous plan is
  still shown. The camera fits a trip only when a **new** plan arrives (keyed on the plan object), so a
  failure or a re-render never snaps back a view the driver has panned (unit tests in
  `App.test.tsx` and `usePlanner.test.tsx`; E2E "a failed re-plan keeps the previous plan and its
  heatmap").

## What-if: simulated storm

On a calm day every route is Low risk, which makes it hard to see the risk rules work. The form's folded
**Trip options** box has a **What-if storm** switch (Off by default; the box's summary names the storm and
is tinted while one is on) with three presets:

| Preset | Raises | Core value | Exceeds |
| --- | --- | --- | --- |
| Windstorm | sustained wind; the popup's gusts follow at 1.3 × sustained | 62 mph | No Travel (≥ 55) |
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

## Weather quota and failure handling

Open-Meteo's free tier allows roughly 600 locations/minute, 5,000/hour and 10,000/day: a request for
many locations counts each one. A coast-to-coast trip has ~1,300 checkpoints (three routes at 10, 25 and
50 mi), so checkpoints are never fetched where they are.

- **One lattice per trip, bounded** (`domain/lattice.py`): each checkpoint takes the forecast of the
  nearest node of a regular lon/lat lattice, and checkpoints sharing a node (other routes, other
  intervals, neighbours) share one lookup. The lattice is the finest near-square one, in 0.1° multiples,
  on which the trip needs at most `WEATHER_PLAN_MAX_LOCATIONS` (280) nodes. Short and medium trips get
  0.1° (a checkpoint is ≤ ~7 km from its node, about the resolution of the models behind Open-Meteo);
  Seattle → Atlanta gets 0.3° × 0.4° (≤ 24 km), Miami → Seattle 0.4° × 0.5° (≤ 32 km). That is the
  **resolution trade-off**: on the longest trips a checkpoint's weather may come from a point up to
  ~30 km away, which still resolves fronts and storm systems but can blur a small convective cell. With
  `OPEN_METEO_API_KEY` set there is no small per-minute quota and the lattice stays 0.1°.
- **Plan + heatmap stay under the minute**: the plan is capped at 280 locations and the heatmap at 220
  nodes, laid on the same lattice where possible (see the table in
  [Corridor heatmap](#corridor-heatmap-and-timeline)), so a cold trip costs at most 500 and usually far
  less (Seattle → Atlanta 380, Miami → Seattle 467), below ~600/minute by construction.
- **Cache shared across trips**: one entry per location holds its forecast and the dates it covers, and
  serves any request inside them. Every request starts the day before the departure's UTC date (local
  dates lag UTC in North America) and spans at least 4 days, so the heatmap (49 h) always reuses the
  plan's entries, and other trips departing within a day or two reuse them as well; a trip longer than
  that window fetches its longer window once. Entries are fresh for 1 hour and kept for 6 hours as a
  fallback.
- **Batching**: 100 locations per request, up to 4 batches in parallel. A batch that succeeds is cached
  even if another one fails, so a retry only pays for what is missing.
- **Retry/backoff**: timeouts, 5xx and short 429s ("too many concurrent requests", or a `Retry-After`
  of 5 s or less) are retried with exponential backoff. A **per-minute** quota 429 is not slept on inside
  the request: the API answers at once with 503 `upstream_busy`, `retry_after_s` and a `Retry-After`
  header ("… will work again in about 60 seconds"), and the browser retries the heatmap by itself.
  Hourly or daily quota 429s are not retried at all (they cannot succeed soon).
- **Degraded mode**: if Open-Meteo fails, nodes with a cached copy up to 6 hours old are served from it
  and the response says how many (`stats.stale_points`, plus a warning in the UI). If the heatmap fails,
  the plan is still shown with a Retry button. Only if there is nothing to fall back on does the API
  return 502 with Open-Meteo's own message ("Hourly API request limit exceeded").
- **Cache backend**: a file cache locally (survives restarts); on Vercel there is no writable disk, so it
  is per-instance memory unless `REDIS_URL` / `KV_URL` points at a shared Redis (recommended, e.g. Upstash).

**Long trips and latency.** A cold coast-to-coast plan is dominated by OSRM: the main request plus
rounds of via-point requests for the third route. Our own work is small: OSRM geometry comes as
`polyline6`, cumulative distances are computed once per route and reused for sampling, resampling and
via points, and the overlap test uses at most 2,000 samples per route. The browser shows slower,
explained progress stages for trips over 900 straight-line miles.

Measured on 6 Dec 2026 through the real endpoints, in-process, free tier (no key), starting from an
empty cache:

| Trip | Plan | Locations fetched by the plan | Heatmap | Locations fetched by the heatmap | Total |
| --- | --- | --- | --- | --- | --- |
| Seattle → Atlanta | 200 in 8.3 s, lattice 0.3° × 0.4° | 277 (3 batches) | 200 in 3.0 s, 181 nodes | 103 (78 were cached by the plan) | 380 |
| Miami → Seattle, 70 s later | 200 in 7.7 s, lattice 0.4° × 0.5° | 269 (3 batches) | 200 in 0.5 s, 212 nodes | 33 (the rest cached by the plan and the Seattle trip) | 302 |

Both stayed well inside the ~600/minute quota and neither heatmap needed the automatic retry. OSRM is most
of the plan time; each weather batch took about 1 s.

**Why not fetch the heatmap from the browser?** Fetching Open-Meteo directly from each browser would
spread the quota across users' IPs, but it would mean a second copy of the risk rules and load logic in
TypeScript deciding the colours, no cross-user cache, no way to use an API key without exposing it, and
the what-if storm would have to be reimplemented client-side too. The server keeps one authoritative
risk implementation and one cache shared by everyone; with the deduplication above, a repeated corridor
costs zero upstream calls. For heavy use, set `OPEN_METEO_API_KEY` (commercial tier) rather than moving
the logic to the browser.


## Testing

- **Backend (pytest)**: every wind/rain/snow boundary (24.9/25, 34.9/35, 0.0999/0.10, 1.00/1.0001,
  3.0/3.0001, …), every load rule boundary (30,000 vs 30,000.5 lb, 44.99 vs 45 mph, 54.9 vs 55),
  "rules only escalate", unit conversions, checkpoint count/spacing/ETA monotonicity/endpoints at 10,
  25 and 50 mi, ETA from variable segment speeds, forecast-hour selection, scoring and each tie-break
  level of the recommendation and the decisive values it names, loop removal, turn-back detection at
  via points (a synthetic FM 306 zig-zag) vs real switchbacks, the 90 %/80 % similarity rule and the
  3-route fill with its "fewer routes" warning, road-ref route names, the 65 mph cap and hours-of-service
  stops (exact placement, ETAs after a rest, weather looked up at the delayed ETA), endpoint snap
  distance, ferry detection, every OSRM error code mapped to our own message, North America geocoding
  (typed "London" resolves to Ontario, "London, United Kingdom" is refused by name), same-place after
  geocoding, the heatmap's 6 h past-departure window, the weather lattice (finest within 280 locations,
  bounded on coast-to-coast checkpoint sets, a node never further than half a cell diagonal), forecast
  windows and cache coverage, corridor grid (edge margin ring, finest grid within the budget, aligned
  with the plan's lattice, near-square cells, budget scaling only with an API key), checkpoint time
  zones, unused response fields absent, polyline6 decoding, the precipitation-bucket end time,
  HTTP retry/backoff/429 handling (hourly/daily quota 429s not retried, per-minute 429s answered at once
  as 503 with `retry_after_s`), Open-Meteo batching, partial-batch caching and
  stale fallback, the storm scenario (shape, drift, max-overlay, placement, end-to-end through the
  planner), the recommendation summaries, the Vercel entry point and settings (run in a subprocess with
  `VERCEL=1`), the full-tie wording, and every endpoint with mocked HTTP (respx) including validation
  and error mapping.
- **Live checks** (`-m live`): Dallas → Denver returns 3 plausible routes, and one checkpoint's wind is
  cross-checked against an independent direct Open-Meteo request.
- **Frontend (Vitest + Testing Library)**: the frontend's mirror of the thresholds, timeline
  interpolation (the truck on the road geometry, the departure hour on the ribbon), the heat raster (passes exactly through node values, reproduces linear fields, never
  overshoots a peak, fades at the corridor edge by distance with no grid-cell steps, NaN fallback, colour
  scale and legend, flat colours per level on the risk layer), fit padding from overlay boxes, rest stops
  in the truck position and ribbon, time zones (Denver MST, Dallas CST, fallback), every form error shown
  at once, the Trip options box and what-if form, the Shortest tag and tie text, keyboard order (form
  before map) and the skip link, the dimmed previous plan while re-planning, and the
  simulated banner, heatmap failure and retry, the planner hook (a failed re-plan keeps the previous plan
  and heatmap, automatic heatmap retry on 503, long-trip progress stages), the app shell (mobile scroll
  to the recommendation and its reduced-motion variant, selection following the recommendation across
  intervals unless picked), popup forecast-hour wording, API error handling, form validation and load-rule hints,
  combobox keyboard behaviour, results/recommendation rendering, timeline slider and playback.
- **End-to-end (Playwright, real services)**: plan Dallas → Denver through the autocomplete, 3 routes and
  one recommendation, interval switching without a new request, checkpoint popups from the map canvas and
  from the list, route selection reflected on the map, 0–48 h scrubbing with **zero** API requests and a
  measured per-hour update time, play/pause, metric switch, truck marker movement, the legend's unit
  ticks, a what-if windstorm (route A gains Severe/No Travel miles, the recommendation moves off it, and
  the rendered heat value at grid nodes equals the node's wind score), a blizzard on the snow layer, the
  heatmap-failure degraded mode, a failed re-plan that keeps the previous plan dimmed while loading and
  its heatmap and camera after, checkpoint ETAs in each place's zone (CST in Dallas, MST in Denver),
  loading and error states (all form errors at once), light theme, a
  390 px mobile layout without horizontal scroll, scrolled to the recommendation, with every control's
  touch target at least 44 px, and **trip checks**: New York → "London, United
  Kingdom" refused in the UI, Detroit → typed "London" planned to London, Ontario, Dallas → Honolulu
  refused in our words (never OSRM's "Impossible route"), coordinates abroad (400) and at sea (422) refused by the API, the same
  place twice caught before any request, Austin → San Antonio routes pairwise distinct (never ≥ 90 %
  shared, ≥ 80 % only with ≥ 20 km of own road) with no out-and-back spur, and both trip ends inside the
  visible map and clear of every overlay on desktop and phone. Screenshots land in
  `docs/screenshots/`.

## Assumptions and limitations

- Routing uses OSRM's **car** profile with speeds capped at 65 mph; truck restrictions (height, weight,
  hazmat) are not modelled. Hours of service are a simplified one-driver model (see
  [Truck timing](#truck-timing-speed-cap-and-hours-of-service)).
- Trips are limited to North America (US, Canada, Mexico) and to road-only routes (no ferries).
- "Wind" means sustained 10 m wind; gusts are informational.
- Checkpoint weather comes from the nearest lattice node: ≤ ~7 km away on most trips, up to ~30 km on
  coast-to-coast trips without an API key (see [quota](#weather-quota-and-failure-handling)).
- The heatmap shows forecasts at fixed hours across the corridor; route risk uses each checkpoint's own
  ETA. The timeline's risk ribbon and truck marker connect the two.
- Heatmap colours interpolate between grid nodes (about 10 km apart on short trips, 44 km on
  Dallas → Denver, ~70 km coast to coast; see [Corridor heatmap](#corridor-heatmap-and-timeline)); the
  authoritative levels are the checkpoint classifications from the backend. The risk layer shows where a
  level changes between nodes, not an exact boundary.
- The what-if storm is a fixed idealised cell, not a meteorological model.
- On Vercel without Redis each function instance has its own cache, so cache hits are less frequent.
- A place's times are shown in its own zone; the timeline uses the viewer's zone. The API speaks UTC.
