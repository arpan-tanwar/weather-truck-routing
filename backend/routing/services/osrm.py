"""OSRM routing client (public demo server by default)."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from django.conf import settings

from ..domain.geo import LonLat, haversine_m
from ..domain.routes import RouteCandidate, RouteSource
from .http import ExternalServiceError, cache_key, cached, get_json

ROUTE_CACHE_TTL_S = 6 * 3600
NO_ROUTE_CODES = frozenset({"NoRoute", "NoSegment", "NoMatch"})


class NoRouteError(Exception):
    """OSRM could not connect the given points by road."""


def _summary(route: dict[str, Any]) -> str:
    names: list[str] = []
    for leg in route.get("legs", []):
        for part in (leg.get("summary") or "").split(","):
            name = part.strip()
            if name and name not in names:
                names.append(name)
    return ", ".join(names[:3])


def parse_route(route: dict[str, Any], source: RouteSource) -> RouteCandidate:
    coords: list[LonLat] = [(float(c[0]), float(c[1])) for c in route["geometry"]["coordinates"]]
    durations: list[float] = []
    distances: list[float] = []
    for leg in route.get("legs", []):
        annotation = leg.get("annotation") or {}
        durations.extend(float(x) for x in annotation.get("duration", []))
        distances.extend(float(x) for x in annotation.get("distance", []))
    n_segments = len(coords) - 1
    if len(durations) != n_segments or len(distances) != n_segments:
        # Fall back to spreading the total duration proportionally to segment length.
        distances = [haversine_m(coords[i], coords[i + 1]) for i in range(n_segments)]
        total_m = sum(distances) or 1.0
        total_s = float(route.get("duration", 0.0))
        durations = [total_s * d / total_m for d in distances]
    return RouteCandidate(
        coords=coords,
        segment_durations_s=durations,
        segment_distances_m=distances,
        summary=_summary(route),
        source=source,
    )


def fetch_routes(waypoints: Sequence[LonLat], *, alternatives: bool) -> list[RouteCandidate]:
    """Route through ``waypoints`` in order. The first result is OSRM's best route."""
    rounded = [(round(lon, 5), round(lat, 5)) for lon, lat in waypoints]
    path = ";".join(f"{lon},{lat}" for lon, lat in rounded)
    url = f"{settings.OSRM_BASE_URL.rstrip('/')}/route/v1/driving/{path}"
    params = {
        "alternatives": "3" if alternatives else "false",
        "overview": "full",
        "geometries": "geojson",
        "steps": "true",  # needed for leg summaries ("I 35W, US 287")
        "annotations": "duration,distance",
        "continue_straight": "false",
    }

    def load() -> dict[str, Any]:
        return get_json("OSRM", url, params, ok_statuses=(200, 400))

    data = cached(cache_key("osrm", [url, params]), ROUTE_CACHE_TTL_S, load)
    code = data.get("code")
    if code in NO_ROUTE_CODES:
        raise NoRouteError(data.get("message") or "No drivable route between these points")
    if code != "Ok" or not data.get("routes"):
        raise ExternalServiceError("OSRM", data.get("message") or f"unexpected response {code!r}")
    via = len(waypoints) > 2
    out: list[RouteCandidate] = []
    for i, route in enumerate(data["routes"]):
        source: RouteSource = "via" if via else ("primary" if i == 0 else "alternative")
        candidate = parse_route(route, source)
        if via:
            candidate.via = waypoints[1]
        out.append(candidate)
    return out
