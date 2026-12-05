"""Open-Meteo hourly forecast client with multi-location batching and caching.

Open-Meteo accepts comma-separated latitude/longitude lists, so checkpoints and
heatmap nodes are fetched in batches of ``BATCH_SIZE`` with a few batches in
flight at once. Units requested: wind in mph (server-side conversion),
precipitation in metric (rain/showers mm, snowfall cm) which we convert to
inches explicitly (see ``domain.units``), temperature in °F. Points arrive
already snapped to the trip's weather lattice (``domain.lattice``).

``timezone=auto`` makes Open-Meteo name each location's IANA time zone (shown
with checkpoint ETAs); timestamps stay Unix seconds in UTC, but the requested
dates are then *local* dates, which is why ``planner.forecast_date_range``
starts a day early.
"""

from __future__ import annotations

import logging
import time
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

logger = logging.getLogger(__name__)

BATCH_SIZE = 100
# Plan and heatmap need at most a few hundred locations: a few batches in flight
# fetch them in one round trip. (Open-Meteo's quota counts locations, not
# concurrent requests.)
MAX_PARALLEL_BATCHES = 4
FORECAST_FRESH_S = 60 * 60  # refetch after an hour (models update hourly at best)
FORECAST_STALE_S = 6 * 60 * 60  # keep older copies as a fallback when Open-Meteo fails
HOURLY_VARIABLES = "wind_speed_10m,wind_gusts_10m,rain,showers,snowfall,temperature_2m"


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
        timezone=payload.get("timezone") or None,
    )


def _cache_key(point: LonLat) -> str:
    """One entry per location, whatever the dates: it serves any window it covers."""
    return f"wtr:om2:{point[0]:.4f}:{point[1]:.4f}"


# A cache entry: (fetched at, first date, last date, forecast).
Entry = tuple[float, date, date, HourlyForecast]


def _covering(entry: object, start: date, end: date) -> Entry | None:
    if not (isinstance(entry, tuple) and len(entry) == 4):
        return None
    _, first, last, _ = entry
    return entry if first <= start and last >= end else None  # type: ignore[return-value]


def _fetch_batch(points: Sequence[LonLat], start: date, end: date) -> list[HourlyForecast]:
    params = {
        "latitude": ",".join(f"{p[1]:.4f}" for p in points),
        "longitude": ",".join(f"{p[0]:.4f}" for p in points),
        "hourly": HOURLY_VARIABLES,
        "wind_speed_unit": "mph",
        "temperature_unit": "fahrenheit",
        "timezone": "auto",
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


class ForecastSet(dict[LonLat, HourlyForecast]):
    """Forecasts by point, plus how many came from the stale fallback."""

    stale_points: int = 0


def fetch_forecasts(points: Iterable[LonLat], start: date, end: date) -> ForecastSet:
    """Hourly forecasts for every (already snapped) point between two dates inclusive.

    Each location has one cache entry, which serves any request whose dates it
    covers: the 48 h heatmap reuses the forecasts a plan fetched even when the
    plan's window is longer (a multi-day trip). Entries younger than
    ``FORECAST_FRESH_S`` are used as is. Older ones are refreshed, but kept for
    ``FORECAST_STALE_S``: if Open-Meteo then fails (quota, outage) and every point
    still has a stale copy, those are served instead and counted in
    ``stale_points`` so the caller can say so. Batches that succeed are cached
    even when another batch fails, so a retry only asks for what is missing.
    """
    unique = list(dict.fromkeys(points))
    keys = {p: _cache_key(p) for p in unique}
    hits: dict[str, object] = cache.get_many(list(keys.values())) if unique else {}
    now = time.time()
    result = ForecastSet()
    stale: dict[LonLat, HourlyForecast] = {}
    for p, k in keys.items():
        entry = _covering(hits.get(k), start, end)
        if entry is None:
            continue
        fetched_at, _, _, forecast = entry
        if now - fetched_at < FORECAST_FRESH_S:
            result[p] = forecast
        else:
            stale[p] = forecast
    missing = [p for p in unique if p not in result]
    if not missing:
        return result

    batches = list(_chunks(missing, BATCH_SIZE))
    workers = max(1, min(MAX_PARALLEL_BATCHES, len(batches)))
    failure: ExternalServiceError | None = None
    to_cache: dict[str, Entry] = {}
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = [(batch, pool.submit(_fetch_batch, batch, start, end)) for batch in batches]
        for batch, future in futures:
            try:
                forecasts = future.result()
            except ExternalServiceError as exc:
                failure = failure or exc
                continue
            for point, forecast in zip(batch, forecasts, strict=True):
                result[point] = forecast
                to_cache[keys[point]] = (now, start, end, forecast)
    if to_cache:
        cache.set_many(to_cache, FORECAST_STALE_S)
    if failure is None:
        return result

    unresolved = [p for p in missing if p not in result]
    if any(p not in stale for p in unresolved):
        raise failure
    logger.warning("Open-Meteo failed (%s); serving %d stale forecasts", failure, len(unresolved))
    for p in unresolved:
        result[p] = stale[p]
    result.stale_points = len(unresolved)
    return result
