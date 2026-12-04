"""Open-Meteo hourly forecast client with multi-location batching and caching.

Open-Meteo accepts comma-separated latitude/longitude lists, so checkpoints and
heatmap nodes are fetched in batches of ``BATCH_SIZE`` with a few batches in
flight at once. Units requested: wind in mph (server-side conversion),
precipitation in metric (rain/showers mm, snowfall cm) which we convert to
inches explicitly (see ``domain.units``), temperature in °F.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Sequence
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from typing import Any

from django.conf import settings
from django.core.cache import cache

from ..domain.forecast import HourlyForecast
from ..domain.geo import LonLat
from ..domain.units import cm_to_inches, mm_to_inches
from .http import ExternalServiceError, get_json

BATCH_SIZE = 100
MAX_PARALLEL_BATCHES = 4
FORECAST_CACHE_TTL_S = 60 * 60
HOURLY_VARIABLES = "wind_speed_10m,wind_gusts_10m,rain,showers,snowfall,temperature_2m"
# Weather is fetched at the nearest node of a 0.1° lon/lat lattice (a checkpoint is
# at most ~5.5 km from its node), comparable to the resolution of the global models
# behind Open-Meteo. Nearby checkpoints of different routes and intervals then share
# one cached forecast, which keeps a plan well inside the free API quota.
SNAP_DEG = 0.1


def snap(point: LonLat) -> LonLat:
    return (
        round(round(point[0] / SNAP_DEG) * SNAP_DEG, 4),
        round(round(point[1] / SNAP_DEG) * SNAP_DEG, 4),
    )


def _sum_optional(a: float | None, b: float | None) -> float | None:
    if a is None and b is None:
        return None
    return (a or 0.0) + (b or 0.0)


def _maybe(values: Sequence[float | None], i: int) -> float | None:
    return values[i] if i < len(values) else None


def parse_location(payload: dict[str, Any]) -> HourlyForecast:
    hourly = payload.get("hourly") or {}
    times = [int(t) for t in hourly.get("time", [])]
    n = len(times)
    wind = hourly.get("wind_speed_10m") or [None] * n
    gust = hourly.get("wind_gusts_10m") or [None] * n
    rain = hourly.get("rain") or [None] * n
    showers = hourly.get("showers") or [None] * n
    snow = hourly.get("snowfall") or [None] * n
    temp = hourly.get("temperature_2m") or [None] * n

    def inches_mm(v: float | None) -> float | None:
        return None if v is None else mm_to_inches(v)

    return HourlyForecast(
        times=times,
        wind_mph=[_maybe(wind, i) for i in range(n)],
        gust_mph=[_maybe(gust, i) for i in range(n)],
        rain_in_hr=[
            inches_mm(_sum_optional(_maybe(rain, i), _maybe(showers, i))) for i in range(n)
        ],
        snow_in_hr=[None if (s := _maybe(snow, i)) is None else cm_to_inches(s) for i in range(n)],
        temp_f=[_maybe(temp, i) for i in range(n)],
    )


def _cache_key(point: LonLat, start: date, end: date) -> str:
    return f"wtr:om:{point[0]:.4f}:{point[1]:.4f}:{start.isoformat()}:{end.isoformat()}"


def _fetch_batch(points: Sequence[LonLat], start: date, end: date) -> list[HourlyForecast]:
    params = {
        "latitude": ",".join(f"{p[1]:.4f}" for p in points),
        "longitude": ",".join(f"{p[0]:.4f}" for p in points),
        "hourly": HOURLY_VARIABLES,
        "wind_speed_unit": "mph",
        "temperature_unit": "fahrenheit",
        "timezone": "GMT",
        "timeformat": "unixtime",
        "start_date": start.isoformat(),
        "end_date": end.isoformat(),
    }
    if settings.OPEN_METEO_API_KEY:
        params["apikey"] = settings.OPEN_METEO_API_KEY
    url = f"{settings.OPEN_METEO_BASE_URL.rstrip('/')}/v1/forecast"
    data = get_json("Open-Meteo", url, params)
    if isinstance(data, dict):
        if data.get("error"):
            raise ExternalServiceError("Open-Meteo", str(data.get("reason", "error")))
        data = [data]
    if not isinstance(data, list) or len(data) != len(points):
        raise ExternalServiceError("Open-Meteo", "unexpected number of locations in response")
    return [parse_location(item) for item in data]


def _chunks(items: Sequence[LonLat], size: int) -> Iterable[Sequence[LonLat]]:
    for i in range(0, len(items), size):
        yield items[i : i + size]


def fetch_forecasts(
    points: Iterable[LonLat], start: date, end: date
) -> dict[LonLat, HourlyForecast]:
    """Hourly forecasts for every (already snapped) point between two UTC dates inclusive."""
    unique = list(dict.fromkeys(points))
    keys = {p: _cache_key(p, start, end) for p in unique}
    hits: dict[str, HourlyForecast] = cache.get_many(list(keys.values())) if unique else {}
    result: dict[LonLat, HourlyForecast] = {p: hits[k] for p, k in keys.items() if k in hits}
    missing = [p for p in unique if p not in result]
    if not missing:
        return result

    batches = list(_chunks(missing, BATCH_SIZE))
    workers = min(MAX_PARALLEL_BATCHES, len(batches))
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        fetched = list(pool.map(lambda b: _fetch_batch(b, start, end), batches))
    to_cache: dict[str, HourlyForecast] = {}
    for batch, forecasts in zip(batches, fetched, strict=True):
        for point, forecast in zip(batch, forecasts, strict=True):
            result[point] = forecast
            to_cache[keys[point]] = forecast
    cache.set_many(to_cache, FORECAST_CACHE_TTL_S)
    return result


def batches_needed(n_points: int) -> int:
    return math.ceil(n_points / BATCH_SIZE)
