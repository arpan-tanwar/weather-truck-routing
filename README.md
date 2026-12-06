# Headwind: weather-aware truck routing

**Live demo: https://weather-truck-routing-peach.vercel.app** · Source: https://github.com/arpan-tanwar/weather-truck-routing

Pick the safest of three truck routes by the weather the truck will **actually drive into**. For each
route, Headwind checks the forecast at the hour the truck reaches every checkpoint (every 10, 25 or 50
miles), applies the wind / rain / snow thresholds and the load-weight rules, and recommends a route by
No Travel, Severe and High miles, then average risk, then door-to-door travel time. It says why in one
sentence. A 0–48 h corridor heatmap with a scrubbable timeline shows how the weather moves around the
trip.

React + TypeScript + MapLibre in the browser; Django + DRF on the server; OSRM for routes, Open-Meteo
for forecasts, Photon for place search. No API keys needed.

![Dallas to Denver, desktop](docs/screenshots/desktop-dallas-denver.png)

| What-if windstorm (simulated) | Heatmap close-up | Checkpoint popup | Phone |
| --- | --- | --- | --- |
| ![windstorm](docs/screenshots/desktop-whatif-windstorm.png) | ![zoom](docs/screenshots/desktop-heatmap-zoom.png) | ![popup](docs/screenshots/desktop-checkpoint-popup.png) | ![mobile](docs/screenshots/mobile-results-scrolled.png) |
| **Seattle → Atlanta (bounded weather lattice)** | **Light theme** | **Phone, light** | **Checkpoint ETAs in local time** |
| ![coast to coast](docs/screenshots/desktop-seattle-atlanta.png) | ![light](docs/screenshots/desktop-light.png) | ![mobile light](docs/screenshots/mobile-light.png) | ![ETAs](docs/screenshots/mobile-light-checkpoints.png) |

## Quick start

Requirements: Python 3.12 with [uv](https://docs.astral.sh/uv/), Node 20.19+ (or 22+).

```bash
make install   # uv sync + npm ci + Playwright's Chromium
make dev       # Django on :8000 and Vite on :5173 (Vite proxies /api)
```

Open http://127.0.0.1:5173, press **Try Dallas to Denver**, then **Plan routes**. Calm day? Open
**Trip options** and pick a what-if storm to watch the rules move the recommendation (clearly labelled
as simulated).

Without `make`: `cd backend && uv sync && DJANGO_DEBUG=1 uv run python manage.py runserver 127.0.0.1:8000`
and `cd frontend && npm ci && npm run dev`. Single-service production mode (Django serves the built
app): `make serve`, then http://127.0.0.1:8000. Configuration is environment variables; see
[`.env.example`](.env.example).

## Rules → code

Every rule of the brief lives in one place, as plain Python with no Django or HTTP imports
(`backend/routing/domain/`), and is unit-tested at its boundaries.

| Rule | Code | Decision |
| --- | --- | --- |
| Three route options | `domain/routes.py`, `planner.build_route_options` | OSRM alternatives, topped up with via-point detours; near-copies (≥ 90 % shared) and detours that double back are rejected, and the app says so when fewer than three distinct routes exist |
| Truck timing | `domain/truck.py` | 65 mph cap; simplified hours of service (30-min break after 8 h of driving, 10-h rest after 11 h), on by default |
| Checkpoints every 10 / 25 / 50 mi with ETAs | `domain/sampling.py` | By cumulative distance along the full geometry; ETA from OSRM's per-segment durations plus stops; all three intervals in one response, so the toggle is instant |
| Weather at the ETA | `domain/forecast.py`, `domain/lattice.py`, `services/weather.py` | Wind from the hour nearest the ETA; rain and snow from the hourly total that contains it; fetched at the nearest node of a lattice that is 0.1° unless the trip would need over 280 locations |
| Wind / rain / snow levels | `domain/risk.py` | Wind 25 / 35 / 45 / 55 mph; rain 0.10 / 0.25 / 0.50 / > 1.00 in/hr; snow 0.5 / 1.0 / 2.0 / > 3.0 in/hr; shared endpoints go to the higher level |
| Load rules | `domain/risk.py` | Wind ≥ 55 → No Travel for any load; 45–54 mph and > 30,000 lb → No Travel; 35–44 mph and > 40,000 lb → Severe; only ever escalate |
| Recommendation | `domain/scoring.py`, `presenters.py` | Lexicographic: No Travel miles, Severe miles, High miles, average risk, travel time; the summary names the deciding values |
| Corridor heatmap 0–48 h | `domain/corridor.py`, `frontend/src/lib/heatRaster.ts` | Finest grid within 220 nodes, aligned with the plan's lattice; 49 hourly frames sent once; bicubic raster re-coloured per hour with no network; one flat colour per level on the Risk layer |

The boundary choices (what 34.5 mph or exactly 1.00 in/hr means), the timing model, the grid sizes and
the quota arithmetic are explained in **[docs/DESIGN.md](docs/DESIGN.md)**. The HTTP contract is in
**[docs/API.md](docs/API.md)**.

## What you get

- **A recommendation you can check**: route cards with miles per level, average risk, travel time
  (driving plus rest stops) and arrival; a sentence per competitor saying why it lost ("Fewer High
  miles than Route A: 0.0 mi vs 25.0 mi").
- **The map**: three selectable routes, risk-coloured checkpoints with popups (ETA in that place's own
  time zone, wind, gusts, rain, snow, temperature, and what set the level), hours-of-service stops, trip
  ends drawn beneath the city labels.
- **The timeline**: a 0–48 h slider in your time zone with play/pause, a heatmap metric switch (risk,
  wind, rain, snow), a per-hour risk ribbon and a truck marker that follows the road to where the
  selected route's truck is each hour.
- **Honest failure**: impossible trips are refused with a reason in our own words (New York → London,
  Dallas → Honolulu, a point at sea, ferry-only routes, the same place twice); if the heatmap fails the
  plan stays with a Retry button (and retries by itself when Open-Meteo says "in a minute"); while a
  re-plan loads the previous plan stays on the map, dimmed, and if it fails nothing moves.
- **A calm default**: the form is places, departure and load. Extras live in a folded **Trip options**
  box whose summary always says what is on:
  - *Hours of service* (on): a solo driver's 30-min break after 8 h and 10-h rest after 11 h push later
    ETAs, so the weather is checked when the truck really gets there.
  - *What-if storm* (off): overlays a synthetic windstorm, downpour or blizzard on the real forecast to
    show the rules at work; results are marked simulated.
  - *Via routes* are automatic: when OSRM returns fewer than three distinct routes, detours through via
    points fill in, and the app says when fewer than three genuinely different roads exist.
  - *Quota handling* is invisible until needed: bounded weather locations per trip, a shared cache, and
    an automatic heatmap retry when Open-Meteo's per-minute limit is hit.
- **Keyboard and phones**: the form comes before the map in tab order, with a skip link to the results;
  on phones the map is on top with both trip ends in view, a compact timeline, the recommendation
  scrolled into view when it arrives, 44 px touch targets, AA contrast in light and dark.

## Testing

```bash
make test        # backend pytest (383) + frontend Vitest (131), no network
make lint        # ruff, ESLint, Prettier, strict TypeScript
make e2e         # Playwright against the real local stack (20 tests; starts Django and Vite)
make test-live   # backend checks against the real OSRM / Open-Meteo / Photon
```

What the suites cover is listed in [docs/DESIGN.md](docs/DESIGN.md#testing). The E2E run refreshes the
screenshots in `docs/screenshots/`.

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
  [quota handling](docs/DESIGN.md#weather-quota-and-failure-handling)). For heavier or commercial use
  set `OPEN_METEO_API_KEY` and `OPEN_METEO_BASE_URL=https://customer-api.open-meteo.com`. When a quota
  is hit, the UI shows Open-Meteo's own message (for example "Hourly API request limit exceeded").
- The public OSRM demo server is best-effort. Point `OSRM_BASE_URL` at a self-hosted OSRM (or a truck
  profile such as Valhalla/GraphHopper behind an adapter) for production.
- `CACHE_DIR` should be on a volume shared by workers; the image defaults to `/tmp/wtr-cache`.

## Assumptions and limitations

- Routing uses OSRM's **car** profile capped at 65 mph; truck restrictions (height, weight, hazmat) are
  not modelled, and hours of service are a simplified one-driver model.
- Trips are limited to North America and to road-only routes.
- "Wind" means sustained 10 m wind; gusts are shown for context only.
- The heatmap is a regional overview (nodes ~10 km apart on short trips, ~44 km on Dallas → Denver,
  ~70 km coast to coast); route risk always comes from each checkpoint's own forecast.
- To stay inside Open-Meteo's free per-minute quota, a trip's weather comes from at most 280 lattice
  nodes and its heatmap from at most 220 more: checkpoints are ≤ ~7 km from their node on most trips,
  up to ~30 km coast to coast (an API key keeps 0.1°). More in
  [docs/DESIGN.md](docs/DESIGN.md#weather-quota-and-failure-handling).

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
  src/map/                MapView (MapLibre) + hooks for the heat layer, camera fit and markers;
                          layer definitions, popup builder, fit padding, dev-only test hooks
  src/hooks/              usePlanner (plan + heatmap state, retries), progress stages
  src/styles/             One stylesheet per area (base, layout, form, results, map, timeline, …)
  src/lib/                Risk scale, heat raster (interpolation + colours), heatmap frames,
                          timeline maths, formatting, hour store
  e2e/                    Playwright tests against the real stack
docs/
  screenshots/            Captured by the Playwright run
  DESIGN.md               How it works: routes, timing, ETAs, weather, risk, ranking, heatmap, quota
  API.md                  Endpoints, request/response shapes, errors
  LOOM_SCRIPT.md          Walkthrough outline
api/index.py              Vercel Python function (Django WSGI app)
vercel.json               Vercel build, function and rewrites
requirements.txt          Python deps for Vercel (exported from backend/uv.lock)
Dockerfile, render.yaml   Single-service deployment
Makefile                  install / dev / test / lint / e2e / serve / docker / vercel-check / vercel-build
```
