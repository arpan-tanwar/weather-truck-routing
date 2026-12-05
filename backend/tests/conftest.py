from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime, time, timedelta
from typing import Any

import pytest
from django.core.cache import cache

from routing.domain.geo import LonLat, cumulative_distances_m, decode_polyline, encode_polyline
from routing.domain.units import METERS_PER_MILE
from routing.services import http as http_service

OSRM = "https://osrm.test"
OPEN_METEO = "https://meteo.test"
PHOTON = "https://photon.test"
NOMINATIM = "https://nominatim.test"


@pytest.fixture(autouse=True)
def _test_settings(settings: Any) -> Iterator[None]:
    settings.OSRM_BASE_URL = OSRM
    settings.OPEN_METEO_BASE_URL = OPEN_METEO
    settings.PHOTON_BASE_URL = PHOTON
    settings.NOMINATIM_BASE_URL = NOMINATIM
    settings.HTTP_RETRY_BASE_DELAY_S = 0.0
    settings.HTTP_RETRIES = 2
    settings.OPEN_METEO_API_KEY = ""
    settings.CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
    settings.REST_FRAMEWORK = {
        **settings.REST_FRAMEWORK,
        "DEFAULT_THROTTLE_RATES": {"plan": "1000/min", "geocode": "1000/min"},
    }
    http_service._client = None
    cache.clear()
    yield
    cache.clear()
    http_service._client = None


def straight_line(
    start: LonLat = (-100.0, 35.0), end_lon: float = -95.0, step_deg: float = 0.05
) -> list[LonLat]:
    """An east-west polyline along a parallel, vertices every ``step_deg`` of longitude."""
    n = round((end_lon - start[0]) / step_deg)
    return [(round(start[0] + i * step_deg, 6), start[1]) for i in range(n + 1)]


def constant_speed_durations(coords: list[LonLat], mph: float = 60.0) -> list[float]:
    cum = cumulative_distances_m(coords)
    mps = mph * METERS_PER_MILE / 3600
    return [(cum[i + 1] - cum[i]) / mps for i in range(len(coords) - 1)]


def osrm_route_json(
    coords: list[LonLat],
    mph: float = 60.0,
    summary: str = "I 40",
    legs: int = 1,
    ferry: bool = False,
    via_at: int | None = None,
) -> dict[str, Any]:
    """OSRM's route JSON. With ``legs=2``, ``via_at`` is the vertex index of the via
    point (default: the middle vertex)."""
    durations = constant_speed_durations(coords, mph)
    cum = cumulative_distances_m(coords)
    distances = [cum[i + 1] - cum[i] for i in range(len(coords) - 1)]
    # Split annotations across legs like OSRM does (joint vertex shared).
    leg_objs = []
    per = via_at if via_at is not None else max(1, len(durations) // legs)
    for i in range(legs):
        lo = i * per
        hi = len(durations) if i == legs - 1 else (i + 1) * per
        leg_objs.append(
            {
                "summary": summary,
                "distance": sum(distances[lo:hi]),
                "duration": sum(durations[lo:hi]),
                "annotation": {"duration": durations[lo:hi], "distance": distances[lo:hi]},
                "steps": [{"mode": "ferry" if ferry and i == 0 else "driving"}],
            }
        )
    return {
        "geometry": encode_polyline(coords, 6),
        "distance": sum(distances),
        "duration": sum(durations),
        "legs": leg_objs,
    }


def osrm_response(*routes: dict[str, Any], snap_m: tuple[float, ...] = ()) -> dict[str, Any]:
    """OSRM's JSON. ``snap_m`` gives each waypoint's snap distance (default: on the road)."""
    first = decode_polyline(routes[0]["geometry"], 6) if routes else [(0.0, 0.0)]
    snaps = snap_m or (0.0, 0.0)
    waypoints = [
        {"name": "", "distance": d, "location": first[0] if i == 0 else first[-1]}
        for i, d in enumerate(snaps)
    ]
    return {"code": "Ok", "routes": list(routes), "waypoints": waypoints}


def hourly_payload(
    start: datetime,
    hours: int,
    wind_mph: float | list[float] = 5.0,
    rain_mm: float | list[float] = 0.0,
    showers_mm: float | list[float] = 0.0,
    snow_cm: float | list[float] = 0.0,
    lat: float = 35.0,
    lon: float = -100.0,
    timezone: str = "America/Chicago",
) -> dict[str, Any]:
    def series(v: float | list[float]) -> list[float]:
        return v if isinstance(v, list) else [v] * hours

    base = int(start.replace(minute=0, second=0, microsecond=0).timestamp())
    return {
        "latitude": lat,
        "longitude": lon,
        "timezone": timezone,
        "hourly": {
            "time": [base + 3600 * i for i in range(hours)],
            "wind_speed_10m": series(wind_mph),
            "wind_gusts_10m": [w * 1.4 for w in series(wind_mph)],
            "rain": series(rain_mm),
            "showers": series(showers_mm),
            "snowfall": series(snow_cm),
            "temperature_2m": [40.0] * hours,
        },
    }


@pytest.fixture
def departure() -> datetime:
    return (datetime.now(UTC) + timedelta(hours=2)).replace(minute=0, second=0, microsecond=0)


@pytest.fixture
def day_start(departure: datetime) -> datetime:
    return datetime.combine(departure.date(), time(0), tzinfo=UTC)


def weather_side_effect(
    start: datetime,
    hours: int = 24 * 4,
    conditions: Any = None,
    calls: list[Any] | None = None,
) -> Any:
    """respx side effect answering multi-location Open-Meteo requests.

    ``conditions(lon, lat)`` returns keyword overrides for ``hourly_payload``.
    """
    import httpx

    def handler(request: httpx.Request) -> httpx.Response:
        if calls is not None:
            calls.append(request)
        lats = [float(x) for x in request.url.params["latitude"].split(",")]
        lons = [float(x) for x in request.url.params["longitude"].split(",")]
        body = []
        for lat, lon in zip(lats, lons, strict=True):
            extra = conditions(lon, lat) if conditions else {}
            body.append(hourly_payload(start, hours, lat=lat, lon=lon, **extra))
        return httpx.Response(200, json=body if len(body) > 1 else body[0])

    return handler
