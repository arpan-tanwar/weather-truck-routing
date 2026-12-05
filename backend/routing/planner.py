"""Trip planning use-cases: route options → checkpoints → weather → risk → recommendation.

This module wires the pure ``domain`` logic to the external ``services``. It has
no Django request/response concerns; views call it with validated input.
"""

from __future__ import annotations

import logging
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, timedelta

from .domain.corridor import CorridorGrid, build_corridor_grid, longest_line_km, point_budget
from .domain.forecast import ForecastSample, HourlyForecast, sample_at
from .domain.geo import LonLat, simplify
from .domain.lattice import FINE, Lattice, choose_lattice
from .domain.naming import distinct_names
from .domain.risk import Assessment, assess
from .domain.routes import RouteCandidate, clean_via, select_distinct, via_points
from .domain.sampling import ALLOWED_INTERVALS_MILES, Checkpoint, locate, sample_checkpoints
from .domain.scenario import PRESETS, Storm, apply_storm, place_storm
from .domain.scoring import Recommendation, RouteScore, ScoredSegment, recommend, score_route
from .domain.truck import StopKind, cap_speed, clock_s, hos_stops
from .services import osrm, weather
from .services.http import ExternalServiceError

logger = logging.getLogger(__name__)

ROUTE_IDS = ("A", "B", "C")
WANTED_ROUTES = 3
# Open-Meteo serves today + 15 days. Request dates are the location's *local*
# dates (``timezone=auto``), up to a day behind UTC in North America, so the last
# requested date stays one day inside that.
FORECAST_HORIZON_DAYS = 14
HEATMAP_HOURS = 48
# Every request starts the day before the departure's UTC date (local dates lag
# UTC) and spans at least this many days, which covers the 48 h heatmap. A
# location's cached forecast serves any window it covers, so the heatmap reuses
# what the plan fetched, also for trips longer than this.
MIN_WINDOW_DAYS = 4
# Free tier: the most weather locations a plan may use (see domain.lattice). With
# the heatmap's ``HEATMAP_MAX_POINTS`` this keeps a cold plan + heatmap within
# ~500 of Open-Meteo's ~600 locations per minute, however long the trip.
PLAN_MAX_LOCATIONS = 280


@dataclass(frozen=True)
class Location:
    lon: float
    lat: float
    label: str = ""

    @property
    def lonlat(self) -> LonLat:
        return (self.lon, self.lat)


@dataclass(frozen=True)
class TripRequest:
    origin: Location
    destination: Location
    departure: datetime  # timezone-aware
    load_lb: float
    intervals: tuple[int, ...] = ALLOWED_INTERVALS_MILES
    scenario: str | None = None  # what-if storm preset (see domain.scenario)
    # Add hours-of-service breaks and rests to ETAs (see domain.truck).
    hours_of_service: bool = True


@dataclass(frozen=True)
class PlacedStop:
    """A break or rest at its place and time on one route."""

    kind: StopKind
    distance_m: float
    position: LonLat
    start: datetime
    end: datetime


@dataclass
class RouteOption:
    id: str
    candidate: RouteCandidate  # durations already capped to truck speed
    tags: list[str] = field(default_factory=list)
    # Main highways in driving order ("I-35", "US-287"), see domain.naming.
    roads: list[str] = field(default_factory=list)
    # Hours-of-service stops for the requested departure (empty when disabled).
    stops: list[PlacedStop] = field(default_factory=list)

    @property
    def drive_s(self) -> float:
        return self.candidate.duration_s

    @property
    def trip_s(self) -> float:
        """Door to door: driving plus breaks and rests."""
        return self.drive_s + sum((s.end - s.start).total_seconds() for s in self.stops)

    @property
    def name(self) -> str:
        if self.roads:
            return "via " + ", ".join(self.roads)
        summary = self.candidate.summary
        return f"via {summary}" if summary else f"Route {self.id}"


@dataclass(frozen=True)
class AssessedCheckpoint:
    checkpoint: Checkpoint
    sample: ForecastSample | None
    assessment: Assessment | None
    timezone: str | None = None  # IANA zone of the checkpoint's weather location


@dataclass(frozen=True)
class RouteAnalysis:
    route: RouteOption
    checkpoints: list[AssessedCheckpoint]
    score: RouteScore


@dataclass(frozen=True)
class IntervalAnalysis:
    interval_miles: int
    routes: list[RouteAnalysis]
    recommendation: Recommendation


@dataclass(frozen=True)
class TripPlan:
    request: TripRequest
    routes: list[RouteOption]
    analyses: list[IntervalAnalysis]
    warnings: list[str]
    weather_points: int
    lattice: Lattice = FINE
    storm: Storm | None = None
    stale_points: int = 0

    @property
    def mid_lat(self) -> float:
        return (self.request.origin.lat + self.request.destination.lat) / 2


# --------------------------------------------------------------------------- routes


FERRY_ONLY = (
    f"{osrm.NO_ROAD_ROUTE} Every route the routing engine found needs a ferry crossing, "
    "which this planner does not use for trucks."
)


def as_truck(candidate: RouteCandidate) -> RouteCandidate:
    """The candidate with its car durations capped to truck speed."""
    return replace(
        candidate,
        segment_durations_s=cap_speed(candidate.segment_durations_s, candidate.segment_distances_m),
    )


def _fetch_via(via: LonLat, origin: LonLat, destination: LonLat) -> RouteCandidate | None:
    try:
        routes = [
            as_truck(r) for r in osrm.fetch_routes([origin, via, destination], alternatives=False)
        ]
    except (osrm.NoRouteError, ExternalServiceError) as exc:
        logger.info("via route through %s skipped: %s", via, exc)
        return None
    if routes[0].uses_ferry:
        return None
    cleaned = clean_via(routes[0])
    if cleaned is None:
        logger.info("via route through %s skipped: it turns back on itself", via)
    return cleaned


def build_route_options(origin: LonLat, destination: LonLat) -> list[RouteOption]:
    """Up to three distinct routes: OSRM alternatives first, then via-point detours.

    Routes that board a ferry are dropped (trucks are planned on roads only).
    """
    candidates = [
        as_truck(c)
        for c in osrm.fetch_routes([origin, destination], alternatives=True)
        if not c.uses_ferry
    ]
    if not candidates:
        raise osrm.NoRouteError(FERRY_ONLY)
    chosen = select_distinct(candidates, WANTED_ROUTES)
    if len(chosen) < WANTED_ROUTES:
        vias = via_points(candidates[0])
        # Two at a time (left + right of the same offset) to stay polite to the public server.
        with ThreadPoolExecutor(max_workers=2) as pool:
            for i in range(0, len(vias), 2):
                pair = vias[i : i + 2]
                fetched = pool.map(lambda v: _fetch_via(v, origin, destination), pair)
                candidates.extend(c for c in fetched if c is not None)
                chosen = select_distinct(candidates, WANTED_ROUTES)
                if len(chosen) >= WANTED_ROUTES:
                    break

    chosen.sort(key=lambda c: c.duration_s)
    roads = distinct_names([c.road_steps for c in chosen])
    options = [
        RouteOption(id=ROUTE_IDS[i], candidate=c, roads=roads[i]) for i, c in enumerate(chosen)
    ]
    if options:
        options[0].tags.append("fastest")
        min(options, key=lambda o: o.candidate.distance_m).tags.append("shortest")
    return options


# --------------------------------------------------------------------------- weather


def _floor_hour(t: datetime) -> datetime:
    return t.astimezone(UTC).replace(minute=0, second=0, microsecond=0)


def forecast_date_range(start: datetime, end: datetime, today: date) -> tuple[date, date] | None:
    """Local dates to request for UTC times ``start``–``end`` (``None`` if beyond the horizon).

    Starts the day before ``start``'s UTC date, since local dates in North
    America lag UTC by 3–10 hours, and spans at least ``MIN_WINDOW_DAYS``.
    """
    last = today + timedelta(days=FORECAST_HORIZON_DAYS)
    first = max(start.astimezone(UTC).date(), today) - timedelta(days=1)
    stop = min(max(end.astimezone(UTC).date(), first + timedelta(MIN_WINDOW_DAYS - 1)), last)
    return (first, stop) if first <= stop else None


def _fetch_window(
    points: Sequence[LonLat], start: datetime, end: datetime, now: datetime
) -> weather.ForecastSet:
    window = forecast_date_range(start, end, now.astimezone(UTC).date())
    if window is None or not points:
        return weather.ForecastSet()
    return weather.fetch_forecasts(points, *window)


def fewer_routes_warning(found: int) -> str:
    count = "Only one route" if found == 1 else f"Only {found} genuinely different routes"
    return (
        f"{count} could be found for this trip. Other candidates were rejected because they "
        "shared most of their road with a route shown here, or doubled back on themselves "
        "to reach a detour point."
    )


def stale_warning(stale_points: int) -> str:
    return (
        f"Open-Meteo is not answering right now, so {stale_points} forecast location(s) use "
        "the last copy fetched (up to 6 hours old)."
    )


def scenario_warning(storm: Storm) -> str:
    return (
        f"Simulated weather: a synthetic {storm.preset.label.lower()} is overlaid on the real "
        "forecast to demonstrate the risk engine. Do not use this plan for dispatch."
    )


def _place_scenario(kind: str, route: RouteOption, checkpoints: Sequence[Checkpoint]) -> Storm:
    """Centre the storm where the fastest route's truck is halfway, when it gets there."""
    half = route.candidate.distance_m / 2
    anchor = min(checkpoints, key=lambda cp: abs(cp.distance_m - half))
    return place_storm(kind, anchor.position, anchor.eta, route.candidate.distance_m / 1000)


# --------------------------------------------------------------------------- plan


def place_stops(route: RouteCandidate, departure: datetime) -> list[PlacedStop]:
    """Hours-of-service stops on a route: where the truck is and when it stops."""
    placed: list[PlacedStop] = []
    stops = hos_stops(route.duration_s)
    for stop in stops:
        distance_m, position = locate(
            route.coords, route.segment_durations_s, stop.driving_s, route.cum_m
        )
        start = departure + timedelta(seconds=clock_s(stop.driving_s, stops))
        placed.append(
            PlacedStop(
                kind=stop.kind,
                distance_m=distance_m,
                position=position,
                start=start,
                end=start + timedelta(seconds=stop.duration_s),
            )
        )
    return placed


def analyse_route(
    route: RouteOption,
    checkpoints: Sequence[Checkpoint],
    load_lb: float,
    forecasts: dict[LonLat, HourlyForecast],
    lattice: Lattice = FINE,
) -> RouteAnalysis:
    candidate = route.candidate
    assessed: list[AssessedCheckpoint] = []
    for cp in checkpoints:
        forecast = forecasts.get(lattice.snap(cp.position))
        sample = sample_at(forecast, cp.eta) if forecast else None
        assessment = assess(sample.conditions, load_lb) if sample else None
        timezone = forecast.timezone if forecast else None
        assessed.append(AssessedCheckpoint(cp, sample, assessment, timezone))
    score = score_route(
        route.id,
        [
            ScoredSegment(a.checkpoint.represented_m, a.assessment.level if a.assessment else None)
            for a in assessed
        ],
        duration_s=route.trip_s,
        distance_m=candidate.distance_m,
    )
    return RouteAnalysis(route=route, checkpoints=assessed, score=score)


def plan_trip(
    request: TripRequest,
    now: datetime | None = None,
    max_locations: int | None = PLAN_MAX_LOCATIONS,
) -> TripPlan:
    """Routes, checkpoints, weather at each ETA, risk and the recommendation.

    Weather is fetched on the finest lattice that needs at most ``max_locations``
    locations for every checkpoint of every route and interval (``None``: no
    limit, a keyed Open-Meteo plan; always 0.1°).
    """
    now = now or datetime.now(UTC)
    routes = build_route_options(request.origin.lonlat, request.destination.lonlat)
    if not routes:
        raise osrm.NoRouteError("No drivable route between these points")

    warnings: list[str] = []
    if len(routes) < WANTED_ROUTES:
        warnings.append(fewer_routes_warning(len(routes)))

    for route in routes:
        if request.hours_of_service:
            route.stops = place_stops(route.candidate, request.departure)

    # Sample every interval first so one batched weather request covers everything.
    sampled = {
        (route.id, interval): sample_checkpoints(
            route.candidate.coords,
            route.candidate.segment_durations_s,
            interval,
            request.departure,
            hos_stops(route.candidate.duration_s) if request.hours_of_service else (),
            cum_m=route.candidate.cum_m,
        )
        for route in routes
        for interval in request.intervals
    }
    all_checkpoints = [cp for cps in sampled.values() for cp in cps]
    lattice = choose_lattice((cp.position for cp in all_checkpoints), max_locations)
    points = sorted({lattice.snap(cp.position) for cp in all_checkpoints})
    last_eta = max(cp.eta for cp in all_checkpoints)
    fetched = _fetch_window(
        points, _floor_hour(request.departure), last_eta + timedelta(hours=1), now
    )
    if fetched.stale_points:
        warnings.append(stale_warning(fetched.stale_points))
    storm: Storm | None = None
    if request.scenario:
        finest = min(request.intervals)
        storm = _place_scenario(request.scenario, routes[0], sampled[(routes[0].id, finest)])
        warnings.insert(0, scenario_warning(storm))
    forecasts = apply_storm(storm, dict(fetched))

    analyses: list[IntervalAnalysis] = []
    for interval in request.intervals:
        route_analyses = [
            analyse_route(route, sampled[(route.id, interval)], request.load_lb, forecasts, lattice)
            for route in routes
        ]
        analyses.append(
            IntervalAnalysis(
                interval_miles=interval,
                routes=route_analyses,
                recommendation=recommend([r.score for r in route_analyses]),
            )
        )

    unknown = max((r.score.unknown_miles for a in analyses for r in a.routes), default=0.0)
    if unknown > 0:
        warnings.append(
            f"Forecast data is unavailable for up to {unknown:.0f} mi of the trip "
            "(beyond the ~15-day forecast horizon); those miles are marked Unknown."
        )
    return TripPlan(
        request=request,
        routes=routes,
        analyses=analyses,
        warnings=warnings,
        weather_points=len(points),
        lattice=lattice,
        storm=storm,
        stale_points=fetched.stale_points,
    )


def corridor_lines(
    routes: Sequence[RouteOption], tolerance_deg: float = 0.01
) -> list[list[LonLat]]:
    """Heavily simplified route lines (~1 km tolerance) the client sends back for the heatmap."""
    return [simplify(r.candidate.coords, tolerance_deg) for r in routes]


# --------------------------------------------------------------------------- heatmap


@dataclass(frozen=True)
class HeatmapCell:
    wind_mph: float | None
    rain_in_hr: float | None
    snow_in_hr: float | None
    level: int | None


@dataclass(frozen=True)
class Heatmap:
    grid: CorridorGrid
    times: list[datetime]
    cells: list[list[HeatmapCell]]  # [hour][point]
    storm: Storm | None = None
    stale_points: int = 0


def build_heatmap(
    lines: Sequence[Sequence[LonLat]],
    departure: datetime,
    load_lb: float,
    now: datetime | None = None,
    hours: int = HEATMAP_HOURS,
    storm: Storm | None = None,
    max_points: int = 220,
    scale_with_length: bool = False,
    lattice: Lattice = FINE,
) -> Heatmap:
    """The 0–48 h corridor forecast on at most ``max_points`` grid nodes.

    The grid is aligned with the plan's weather ``lattice``, so nodes near the
    routes reuse the forecasts the plan already fetched. With
    ``scale_with_length`` (a keyed Open-Meteo plan, no small per-minute quota)
    corridors longer than 1,500 km get proportionally more nodes, see
    ``corridor.point_budget``. On the free tier the budget stays fixed so plan
    and heatmap together stay within the per-minute quota.
    """
    now = now or datetime.now(UTC)
    budget = point_budget(longest_line_km(lines), max_points) if scale_with_length else max_points
    grid = build_corridor_grid(lines, max_points=budget, lattice=lattice)
    base = _floor_hour(departure)
    times = [base + timedelta(hours=h) for h in range(hours + 1)]
    fetched = _fetch_window(grid.points, times[0], times[-1], now)
    forecasts = apply_storm(storm, dict(fetched))
    empty = HeatmapCell(None, None, None, None)
    cells: list[list[HeatmapCell]] = []
    for t in times:
        row: list[HeatmapCell] = []
        for p in grid.points:
            fc = forecasts.get(p)
            sample = sample_at(fc, t) if fc else None
            if sample is None:
                row.append(empty)
                continue
            row.append(
                HeatmapCell(
                    wind_mph=sample.wind_mph,
                    rain_in_hr=sample.rain_in_hr,
                    snow_in_hr=sample.snow_in_hr,
                    level=int(assess(sample.conditions, load_lb).level),
                )
            )
        cells.append(row)
    return Heatmap(
        grid=grid, times=times, cells=cells, storm=storm, stale_points=fetched.stale_points
    )


SCENARIOS = tuple(PRESETS)
