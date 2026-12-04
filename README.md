# Headwind: weather-aware truck routing

A React + Django app that helps a truck driver pick the safest of three routes. For every route it checks
the forecast **at the hour the truck will actually reach each checkpoint**, applies the wind / rain / snow
thresholds and the load-weight rules, and recommends a route by Severe miles, High miles, average risk
and drive time. A 0–48 hour corridor heatmap with a scrubbable timeline shows how the weather moves
around the trip.

![Dallas to Denver, desktop](docs/screenshots/desktop-dallas-denver.png)

| Checkpoint popup | Corridor heatmap (snow) | Mobile |
| --- | --- | --- |
| ![popup](docs/screenshots/desktop-checkpoint-popup.png) | ![heatmap](docs/screenshots/desktop-heatmap-snow.png) | ![mobile](docs/screenshots/mobile-results.png) |

---

## Contents

- [What it does](#what-it-does)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
  - [Architecture](#architecture)
  - [Three distinct routes](#three-distinct-routes)
  - [Checkpoints and ETAs](#checkpoints-and-etas)
  - [Weather at the ETA](#weather-at-the-eta)
  - [Risk rules and boundary decisions](#risk-rules-and-boundary-decisions)
  - [Recommendation](#recommendation)
  - [Corridor heatmap and timeline](#corridor-heatmap-and-timeline)
- [API reference](#api-reference)
- [Testing](#testing)
- [Deployment](#deployment)
- [Assumptions and limitations](#assumptions-and-limitations)
- [Project layout](#project-layout)

## What it does

| Requirement | Where |
| --- | --- |
| Origin, destination, departure date/time, load weight | Trip form with debounced place autocomplete (Photon), load presets and a live hint explaining which load rule applies |
| 3 route options from a routing API | OSRM alternatives, topped up with via-point detours and de-duplicated ([details](#three-distinct-routes)) |
| Weather every 10 / 25 / 50 mi at the truck's ETA | All three intervals are computed in one request, so the 10/25/50 toggle is instant |
| Risk from the thresholds and load rules | Pure Python risk engine, every boundary unit-tested |
| Recommend the best route | Lexicographic ranking with a sentence per competitor explaining why it lost |
| Routes, checkpoints, risk levels, ETAs, summaries on a map | MapLibre GL map, selectable routes, risk-coloured checkpoints with popups, route cards with stacked risk bars |
| Corridor heatmap with a 0–48 h slider | Grid along all three routes, 49 hourly frames shipped once, scrubbing never hits the network |

Extras that serve the core flow: a moving truck marker and a per-hour risk ribbon on the timeline that
show where the selected route's truck is at each forecast hour, play/pause animation, heatmap metric
switch (risk / wind / rain / snow), keyboard-accessible checkpoint list, light/dark basemaps, and a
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
  Note over UI: scrubbing swaps prebuilt frames, no network
```

The risk logic lives in `backend/routing/domain/` as plain Python with no Django or HTTP imports, so it
is easy to read, test exhaustively and reuse. `planner.py` wires it to the services; views only validate
input and format output.

### Three distinct routes

The public OSRM server often returns one or two routes even with `alternatives=3`, so the backend
guarantees three where the road network allows it (`domain/routes.py`, `planner.build_route_options`):

1. Ask OSRM for the route with alternatives.
2. If fewer than three distinct routes came back, compute **via points** on a perpendicular to the
   origin→destination bearing through the midpoint of the fastest route, offset left and right by 15 %,
   then 30 %, then 45 % of the straight-line distance. Each is routed origin → via → destination, two
   requests at a time.
3. Via routes are cleaned of **there-and-back spurs**: OSRM repeats node coordinates when a route
   doubles back to touch a via point, so any repeated coordinate marks a loop that is cut out together
   with its per-segment durations.
4. **Duplicates are rejected**: a candidate is a duplicate of a chosen route when at least 90 % of each
   route lies within 120 m of the other (sampled every 1 km against a spatial hash of segments).
5. OSRM's best route is always kept. Remaining candidates are preferred if they take at most 1.6× the
   fastest route's time, then by duration. Routes are labelled A, B, C from fastest to slowest and
   named after OSRM's road summary ("via I 70, US 40").

If the network genuinely has fewer distinct roads (short urban trips, islands), the app shows what exists
and says so.

### Checkpoints and ETAs

`domain/sampling.py` walks the full-resolution route geometry by cumulative haversine distance and places
checkpoints at mile 0, every *N* miles, and always at the destination. The ETA at each checkpoint is the
departure time plus the **OSRM per-segment durations** accumulated to that point (linearly interpolated
inside a segment), so slow city stretches and fast interstates are timed realistically.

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
across routes and intervals share one cached forecast. Responses are cached for an hour in a file cache
that survives restarts.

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
full tie keeps the faster route. The API returns, for every other route, the first criterion that
separated it from the winner, which the UI shows as sentences ("Fewer High miles than Route A: 0.0 mi vs
25.0 mi"). If every route has No Travel miles, the UI says no route is safe at that departure and
suggests leaving later.

### Corridor heatmap and timeline

- **Grid** (`domain/corridor.py`): a regular lon/lat grid over the routes' bounding box, keeping nodes
  within a buffer (5 % of trip length, 20–50 km) of any route, with spacing chosen to stay at or under
  300 nodes.
- **Time base**: hour 0 is the departure hour; the slider covers +0 to +48 h (49 frames). Each node
  stores wind, rain, snow and the composite level **with the user's load applied**.
- **Smooth scrubbing**: the browser receives all 49 frames in one compact columnar response
  (~150 KB), prebuilds one small GeoJSON collection per hour per metric, and on slider input swaps the
  map source's data, coalesced to at most one update per animation frame. The hour lives in a tiny
  external store, so scrubbing re-renders only the timeline readout; map layers are created once and
  updated imperatively. The E2E suite checks that scrubbing makes **zero** API requests and measures the
  time per hour step.
- **Rendering**: a MapLibre heatmap layer whose radius tracks a fixed ground distance (1.3 grid spacings)
  at every zoom, intensity calibrated so the blended density matches each node's score, and a colour
  ramp aligned with the risk bands. Calm weather stays a faint green wash; risk escalates through
  yellow, orange, red and purple.
- **Timeline**: play/pause, metric switch, and a 49-cell risk ribbon showing the selected route's risk at
  the truck's position for each hour, while a truck marker moves along the route on the map.

## API reference

All endpoints are JSON under `/api/`.

### `POST /api/routes/plan`

```json
{
  "origin": { "label": "Dallas, Texas", "lat": 32.7767, "lon": -96.797 },
  "destination": "Denver, CO",
  "departure": "2026-12-05T15:00:00Z",
  "load_weight_lb": 42000,
  "intervals_miles": [10, 25, 50]
}
```

`origin`/`destination` are either `{lat, lon, label?}` or free text (geocoded, first match).
`departure` is ISO 8601 (naive values are UTC) within the next 10 days. `load_weight_lb` is 0–100,000.
`intervals_miles` is optional (default all three).

Response (abridged):

```json
{
  "routes": [{ "id": "A", "name": "via US Highway 287, I 25", "source": "primary",
               "tags": ["fastest", "shortest"], "distance_mi": 795.1, "duration_s": 51420,
               "geometry": [[-96.797, 32.776], "..."] }],
  "analyses": {
    "25": {
      "recommendation": {
        "route_id": "B", "ranking": ["B", "C", "A"], "decided_by": "high_miles",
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
  "stats": { "weather_points": 143, "elapsed_ms": 3120 }
}
```

### `POST /api/heatmap`

Body: `{ "lines": [[[lon, lat], ...], ...], "departure": "...", "load_weight_lb": 42000 }` (send back the
plan's `corridor`, up to 3 lines). Response: `points` ([lon, lat] per node), `times` (49 ISO hours),
`wind_mph`, `rain_in_hr`, `snow_in_hr`, `risk` (level 0–4 with load rules), each indexed `[hour][node]`,
plus `spacing_km`, `buffer_km` and `thresholds`.

### `GET /api/geocode?q=Denver&limit=6`

`{ "results": [{ "label": "Denver, Colorado, United States", "name": "Denver", "detail": "Colorado, United States", "lat": 39.74, "lon": -104.99 }] }`

### `GET /api/health`

`{ "status": "ok" }`

### Errors

| Status | Body | When |
| --- | --- | --- |
| 400 | DRF field errors, e.g. `{"departure": ["Departure time is in the past."]}` | Invalid input, unknown place name |
| 422 | `{"error": "no_route", "detail": "..."}` | No drivable road between the points |
| 429 | DRF throttle message | More than `THROTTLE_PLAN` (default 30/min) plans per client |
| 502 | `{"error": "upstream_unavailable", "detail": "Open-Meteo is unavailable right now (rate limited: ...)"}` | Third-party failure after retries |

## Testing

```bash
make test        # backend pytest + frontend Vitest (no network)
make lint        # ruff, ESLint, Prettier, strict TypeScript
make e2e         # Playwright against the real local stack (starts Django and Vite)
make test-live   # backend checks against the real OSRM / Open-Meteo / Photon
```

- **Backend (pytest)**: every wind/rain/snow boundary (24.9/25, 34.9/35, 0.0999/0.10, 1.00/1.0001,
  3.0/3.0001, …), every load rule boundary (30,000 vs 30,000.5 lb, 44.99 vs 45 mph, 54.9 vs 55),
  "rules only escalate", unit conversions, checkpoint count/spacing/ETA monotonicity/endpoints at 10,
  25 and 50 mi, ETA from variable segment speeds, forecast-hour selection, scoring and each tie-break
  level of the recommendation, loop removal, overlap de-duplication and the 3-route fill, corridor grid,
  HTTP retry/backoff/429 handling, Open-Meteo batching and caching, and every endpoint with mocked HTTP
  (respx) including validation and error mapping.
- **Live checks** (`-m live`): Dallas → Denver returns 3 plausible routes, and one checkpoint's wind is
  cross-checked against an independent direct Open-Meteo request.
- **Frontend (Vitest + Testing Library)**: the frontend's mirror of the thresholds, timeline
  interpolation, heatmap frame building, API error handling, form validation and load-rule hints,
  combobox keyboard behaviour, results/recommendation rendering, timeline slider and playback.
- **End-to-end (Playwright, real services)**: plan Dallas → Denver through the autocomplete, 3 routes and
  one recommendation, interval switching without a new request, checkpoint popups from the map canvas and
  from the list, route selection reflected on the map, 0–48 h scrubbing with **zero** API requests and a
  measured per-hour update time, play/pause, metric switch, truck marker movement, loading and error
  states, light theme, and a 390 px mobile layout without horizontal scroll. Screenshots land in
  `docs/screenshots/`.

## Deployment

The app is deployment-ready but not deployed.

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

**Split frontend (Vercel / Netlify) + API elsewhere**: build `frontend/` with
`VITE_API_BASE_URL=https://your-api.example.com` (build command `npm run build`, output `dist`, SPA
fallback to `index.html`), and add the frontend origin to the API's `CORS_ALLOWED_ORIGINS`.

**Production notes**

- Open-Meteo's free tier is for non-commercial use and allows roughly 5,000 location-calls per hour; a
  fresh plan uses about 150 checkpoint locations plus up to 300 heatmap nodes, and repeated trips are
  served from cache. For heavier or commercial use set `OPEN_METEO_API_KEY` and
  `OPEN_METEO_BASE_URL=https://customer-api.open-meteo.com`. When a quota is hit, the UI shows
  Open-Meteo's own message (for example "Hourly API request limit exceeded").
- The public OSRM demo server is best-effort. Point `OSRM_BASE_URL` at a self-hosted OSRM (or a truck
  profile such as Valhalla/GraphHopper behind an adapter) for production.
- `CACHE_DIR` should be on a volume shared by workers; the image defaults to `/tmp/wtr-cache`.

## Assumptions and limitations

- Routing uses OSRM's **car** profile; truck restrictions (height, weight, hazmat) are not modelled.
  ETAs therefore assume car-like speeds and no rest breaks (hours-of-service rules are out of scope).
- "Wind" means sustained 10 m wind; gusts are informational.
- Checkpoint weather comes from a node ≤ ~5.5 km away (0.1° lattice) to share lookups.
- The heatmap shows forecasts at fixed hours across the corridor; route risk uses each checkpoint's own
  ETA. The timeline's risk ribbon and truck marker connect the two.
- Heatmap colours are a visual gradient on the same 0–4 scale; the authoritative levels are the
  checkpoint classifications from the backend.
- Times are shown in the browser's time zone and sent to the API in UTC.

## Project layout

```
backend/
  config/                 Django settings (env-driven), URLs (API + SPA fallback), WSGI
  routing/
    domain/               Pure logic: risk, units, geo, sampling, forecast, scoring, routes, corridor
    services/             OSRM, Open-Meteo, Photon/Nominatim clients; HTTP retries and caching
    planner.py            Use-cases: build route options, plan trip, build heatmap
    presenters.py         JSON shaping and recommendation sentences
    serializers.py        Request validation
    views.py, urls.py     Endpoints
  tests/                  pytest suite (+ opt-in live tests)
frontend/
  src/api/                Typed client and response types
  src/components/         Trip form, place combobox, results, route cards, timeline, legend
  src/map/                MapView (MapLibre), layer definitions, popup builder
  src/lib/                Risk scale, heatmap frames, timeline maths, formatting, hour store
  e2e/                    Playwright tests against the real stack
docs/
  screenshots/            Captured by the Playwright run
  LOOM_SCRIPT.md          Walkthrough outline
Dockerfile, render.yaml   Single-service deployment
Makefile                  install / dev / test / lint / e2e / serve / docker
```
