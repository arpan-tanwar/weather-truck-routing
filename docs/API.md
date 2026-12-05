# API reference

All endpoints are JSON under `/api/`.

## `POST /api/routes/plan`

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
[Trips that cannot be driven](DESIGN.md#trips-that-cannot-be-driven)). `departure` is ISO 8601 (naive values are
UTC) within the next 10 days. `load_weight_lb` is 0–100,000. `intervals_miles` is optional (default all
three). `hours_of_service` is optional (default `true`). `scenario` is optional: `null` (real weather)
or `"wind"`, `"rain"`, `"snow"` for a [simulated storm](DESIGN.md#what-if-simulated-storm).

Response (abridged):

```json
{
  "request": { "origin": { "label": "Dallas, Texas", "lat": 32.7767, "lon": -96.797 },
               "destination": { "label": "Denver, Colorado, United States", "...": "..." },
               "departure": "2026-12-05T15:00:00Z", "load_weight_lb": 42000,
               "hours_of_service": true },
  "routes": [{ "id": "A", "name": "via US-287, I-25",
               "tags": ["fastest", "shortest"], "distance_mi": 795.1,
               "drive_s": 51420, "duration_s": 89220,
               "stops": [{ "kind": "break", "mile": 452.3, "lon": -101.2, "lat": 35.1,
                           "start": "2026-12-05T23:00:00Z", "end": "2026-12-05T23:30:00Z" },
                         { "kind": "rest", "mile": 615.8, "...": "..." }],
               "geometry": [[-96.797, 32.776], "..."] }],
  "analyses": {
    "25": {
      "recommendation": {
        "route_id": "B", "ranking": ["B", "C", "A"],
        "summary": "Route B has the least weather risk. It takes 0h 52m longer than the fastest route (A), and the risk rules rank safety before time.",
        "comparisons": [{ "route_id": "A", "text": "Fewer High miles than Route A: 0.0 mi vs 25.0 mi" }]
      },
      "routes": {
        "A": {
          "summary": { "rank": 3, "distance_mi": 795.1, "duration_s": 51420,
                       "miles_by_level": { "low": 770.1, "moderate": 0, "high": 25.0, "severe": 0,
                                           "no_travel": 0, "unknown": 0 },
                       "avg_risk": 0.06, "drivable": true },
          "checkpoints": [{ "index": 3, "kind": "waypoint", "mile": 75.0, "lat": 33.4, "lon": -97.9,
                            "eta": "2026-12-05T16:21:07Z", "timezone": "America/Chicago",
                            "segment_miles": [62.5, 87.5],
                            "weather": { "valid_time": "2026-12-05T16:00:00Z",
                                         "precip_hour_end": "2026-12-05T17:00:00Z", "wind_mph": 36.2,
                                         "gust_mph": 51.0, "rain_in_hr": 0.0, "snow_in_hr": 0.0, "temp_f": 41 },
                            "risk": { "level": "severe",
                                      "factors": { "wind": "high", "rain": "low", "snow": "low" },
                                      "triggered_by": ["load"],
                                      "load_rule": "Wind 35–44 mph with load > 40,000 lb → Severe" } }]
        }
      }
    }
  },
  "corridor": [[[-96.797, 32.776], "..."]],
  "weather_grid": { "lon_step": 0.1, "lat_step": 0.1 },
  "thresholds": { "wind": [{ "level": "moderate", "value": 25.0, "inclusive": true }, "..."] },
  "warnings": [],
  "scenario": null,
  "stats": { "weather_points": 143, "stale_points": 0, "elapsed_ms": 3120 }
}
```

`timezone` is the checkpoint's IANA zone (from Open-Meteo), for showing its ETA in local time; `null`
if unknown. `weather_grid` is the lattice the plan's weather was fetched on (0.1° unless the trip would
need more than 280 locations; see [quota](DESIGN.md#weather-quota-and-failure-handling)); send it back
with the heatmap request. `stats` is diagnostic: forecast locations used, how many were served from a
stale cache, and server time. When routes tie on every criterion the comparison text says so: "Ties
with Route C on risk and travel time; Route B is listed first by its letter."

With a scenario, `scenario` is `{ "kind": "wind", "label": "High-wind front", "lon": …, "lat": …,
"peak_time": "…", "radius_km": 95.4, "peak": 62.0, "unit": "mph" }` and `warnings[0]` starts with
"Simulated weather".

## `POST /api/heatmap`

Body: `{ "lines": [[[lon, lat], ...], ...], "departure": "...", "load_weight_lb": 42000, "weather_grid": {"lon_step": 0.1, "lat_step": 0.1}, "scenario": null }`
(send back the plan's `corridor`, up to 3 lines, its `weather_grid` so the grid reuses the plan's cached
forecasts, and its `scenario` storm object if any, so the heatmap shows the same storm; `weather_grid`
steps are 0.1–4.0° in whole multiples of 0.1°, optional). Response: `points` ([lon, lat] per node), `grid` (`lon_step`, `lat_step` in
degrees), `times` (49 ISO hours), `wind_mph`, `rain_in_hr`, `snow_in_hr`, `risk` (level 0–4 with load
rules, `null` where no forecast), each indexed `[hour][node]`, plus `buffer_km`,
`thresholds`, `scenario` and `warnings` (stale data, simulation).

`weather.valid_time` is the forecast hour used for wind, gusts and temperature (nearest the ETA);
`weather.precip_hour_end` ends the one-hour bucket whose rain and snow totals apply (the bucket that
contains the ETA).

## `GET /api/geocode?q=Denver&limit=6`

`{ "results": [{ "label": "Denver, Colorado, United States", "name": "Denver", "detail": "Colorado, United States", "lat": 39.74, "lon": -104.99 }] }`

## `GET /api/health`

`{ "status": "ok" }`

## Errors

| Status | Body | When |
| --- | --- | --- |
| 400 | DRF field errors, e.g. `{"departure": ["Departure time is in the past."]}` | Invalid input; unknown place; place outside North America; origin and destination under 1 mile apart |
| 422 | `{"error": "no_route", "detail": "No drivable road route found between these places. ..."}` | No road between the points (OSRM `NoRoute`/`NoSegment`/`NoMatch`, e.g. an island: "… No road connects them (for example, one of them is on an island)."), an endpoint more than 5 km from a connected road, or only ferry routes |
| 502 | `{"error": "routing_rejected", "detail": "The routing engine could not process this trip (TooBig). ..."}` | OSRM refused the request itself (an error code not about the trip); OSRM's own message is never shown |
| 429 | DRF throttle message | More than `THROTTLE_PLAN` (default 30/min) plans per client |
| 503 | `{"error": "upstream_busy", "detail": "… will work again in about 60 seconds.", "retry_after_s": 60}` + `Retry-After` header | Open-Meteo's per-minute quota is used up; the browser retries the heatmap by itself |
| 502 | `{"error": "upstream_unavailable", "detail": "Open-Meteo is unavailable right now (rate limited: ...)"}` | Third-party failure after retries |
