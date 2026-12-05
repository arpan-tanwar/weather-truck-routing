"""OSRM routing client (public demo server by default)."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from django.conf import settings

from ..domain.geo import LonLat, decode_polyline, haversine_m
from ..domain.naming import RoadStep, split_refs
from ..domain.routes import RouteCandidate, RouteSource
from .http import ExternalServiceError, cache_key, cached, get_json

ROUTE_CACHE_TTL_S = 6 * 3600
# OSRM never answers "no route" for points on unconnected road networks: it
# snaps each coordinate to the nearest road it *can* connect, which for
# New York → London is a road in Lisbon. The snap distance it reports per
# waypoint is how we tell a real trip from that: an origin or destination
# further than this from its snapped road position is rejected.
MAX_ENDPOINT_SNAP_M = 5_000.0
NO_ROAD_ROUTE = "No drivable road route found between these places."

# OSRM's error codes (https://project-osrm.org/docs/v5.24.0/api/#responses) in our
# words; its own messages ("Impossible route between points") never reach users.
# These say the trip itself cannot be driven → NoRouteError (422 "no_route").
NO_ROUTE_REASONS = {
    "NoRoute": "No road connects them (for example, one of them is on an island).",
    "NoSegment": "One of them is too far from any road the routing engine knows.",
    "NoMatch": "No road connects them.",
}
# These say the request was malformed or the server cannot serve it →
# RoutingRequestError (502 "routing_rejected").
REQUEST_ERROR_CODES = frozenset(
    {
        "InvalidUrl",
        "InvalidService",
        "InvalidVersion",
        "InvalidOptions",
        "InvalidQuery",
        "InvalidValue",
        "TooBig",
        "NoTable",
        "NoTrips",
        "NotImplemented",
        "DisabledDataset",
    }
)


class NoRouteError(Exception):
    """OSRM could not connect the given points by road."""


class RoutingRequestError(Exception):
    """OSRM refused the request itself (an error code that is not about the trip)."""

    def __init__(self, code: str) -> None:
        super().__init__(
            f"The routing engine could not process this trip ({code}). "
            "Try places a little closer to a road, or try again later."
        )
        self.code = code


def _endpoint_snap_error(data: dict[str, Any]) -> str | None:
    """Explain why the trip is impossible if OSRM moved an endpoint far away."""
    waypoints = data.get("waypoints") or []
    if len(waypoints) < 2:
        return None
    for role, wp in (("origin", waypoints[0]), ("destination", waypoints[-1])):
        snapped_m = float(wp.get("distance") or 0.0)
        if snapped_m > MAX_ENDPOINT_SNAP_M:
            return (
                f"{NO_ROAD_ROUTE} The {role} is {snapped_m / 1000:,.0f} km from the nearest "
                "road that connects to the other end of the trip."
            )
    return None


def _summary(route: dict[str, Any]) -> str:
    names: list[str] = []
    for leg in route.get("legs", []):
        for part in (leg.get("summary") or "").split(","):
            name = part.strip()
            if name and name not in names:
                names.append(name)
    return ", ".join(names[:3])


def _road_steps(route: dict[str, Any]) -> tuple[RoadStep, ...]:
    return tuple(
        RoadStep(
            refs=split_refs(step.get("ref")),
            name=(step.get("name") or "").strip(),
            distance_m=float(step.get("distance") or 0.0),
        )
        for leg in route.get("legs", [])
        for step in leg.get("steps") or []
        if step.get("mode", "driving") == "driving"
    )


def _uses_ferry(route: dict[str, Any]) -> bool:
    return any(
        step.get("mode") == "ferry"
        for leg in route.get("legs", [])
        for step in leg.get("steps") or []
    )


def _geometry(geometry: str | dict[str, Any]) -> list[LonLat]:
    """Route geometry from ``polyline6`` (what we request) or GeoJSON."""
    if isinstance(geometry, str):
        return decode_polyline(geometry, 6)
    return [(float(c[0]), float(c[1])) for c in geometry["coordinates"]]


def parse_route(route: dict[str, Any], source: RouteSource) -> RouteCandidate:
    coords = _geometry(route["geometry"])
    durations: list[float] = []
    distances: list[float] = []
    legs = route.get("legs", [])
    for leg in legs:
        annotation = leg.get("annotation") or {}
        durations.extend(float(x) for x in annotation.get("duration", []))
        distances.extend(float(x) for x in annotation.get("distance", []))
    n_segments = len(coords) - 1
    # Legs share their joint vertex, so the first leg's segment count is the
    # index of the vertex where the route touches the via point.
    via_index: int | None = None
    if len(legs) > 1:
        via_index = len((legs[0].get("annotation") or {}).get("duration", [])) or None
    if len(durations) != n_segments or len(distances) != n_segments:
        via_index = None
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
        uses_ferry=_uses_ferry(route),
        via_index=via_index,
        road_steps=_road_steps(route),
    )


def fetch_routes(waypoints: Sequence[LonLat], *, alternatives: bool) -> list[RouteCandidate]:
    """Route through ``waypoints`` in order. The first result is OSRM's best route."""
    rounded = [(round(lon, 5), round(lat, 5)) for lon, lat in waypoints]
    path = ";".join(f"{lon},{lat}" for lon, lat in rounded)
    url = f"{settings.OSRM_BASE_URL.rstrip('/')}/route/v1/driving/{path}"
    params = {
        "alternatives": "3" if alternatives else "false",
        "overview": "full",
        # Encoded polylines are about half the size of GeoJSON arrays; a
        # coast-to-coast answer with alternatives is megabytes, and downloading
        # it is most of the routing time.
        "geometries": "polyline6",
        # Steps carry the leg summaries ("I 35W, US 287") and each step's travel
        # mode, which is how ferry crossings are detected: the public server
        # rejects ``exclude=ferry`` ("Exclude flag combination is not supported").
        "steps": "true",
        "annotations": "duration,distance",
        "continue_straight": "false",
    }

    def load() -> dict[str, Any]:
        return get_json("OSRM", url, params, ok_statuses=(200, 400))

    data = cached(cache_key("osrm", [url, params]), ROUTE_CACHE_TTL_S, load)
    code = data.get("code")
    if code in NO_ROUTE_REASONS:
        raise NoRouteError(f"{NO_ROAD_ROUTE} {NO_ROUTE_REASONS[code]}")
    if code in REQUEST_ERROR_CODES:
        raise RoutingRequestError(code)
    if code != "Ok":
        raise ExternalServiceError("OSRM", f"unexpected response code {code!r}")
    if not data.get("routes"):
        raise NoRouteError(f"{NO_ROAD_ROUTE} {NO_ROUTE_REASONS['NoRoute']}")
    if (problem := _endpoint_snap_error(data)) is not None:
        raise NoRouteError(problem)
    via = len(waypoints) > 2
    out: list[RouteCandidate] = []
    for i, route in enumerate(data["routes"]):
        source: RouteSource = "via" if via else ("primary" if i == 0 else "alternative")
        candidate = parse_route(route, source)
        if via:
            candidate.via = waypoints[1]
        out.append(candidate)
    return out
