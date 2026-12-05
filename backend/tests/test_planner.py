"""Planner integration with mocked OSRM/Open-Meteo: 3-route guarantee, risk, recommendation."""

from __future__ import annotations

import itertools
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from typing import Any

import httpx
import pytest
import respx

from routing import planner
from routing.domain.geo import LonLat
from routing.domain.risk import RiskLevel

from .conftest import OPEN_METEO, OSRM, osrm_response, osrm_route_json, weather_side_effect

ORIGIN: LonLat = (-100.0, 35.0)
DEST: LonLat = (-95.0, 35.0)


def through(*points: LonLat, steps: int = 60) -> list[LonLat]:
    out: list[LonLat] = [points[0]]
    for a, b in itertools.pairwise(points):
        for i in range(1, steps + 1):
            t = i / steps
            out.append((round(a[0] + (b[0] - a[0]) * t, 6), round(a[1] + (b[1] - a[1]) * t, 6)))
    return out


def parse_waypoints(request: httpx.Request) -> list[LonLat]:
    path = request.url.path.split("/route/v1/driving/")[1]
    return [tuple(map(float, p.split(","))) for p in path.split(";")]  # type: ignore[misc]


def osrm_handler(
    primary_routes: list[list[LonLat]] | None = None, via_calls: list[Any] | None = None
):
    """2 waypoints → ``primary_routes`` (default: a straight line); 3 → a route via the middle."""

    def handler(request: httpx.Request) -> httpx.Response:
        wps = parse_waypoints(request)
        if len(wps) == 2:
            routes = primary_routes or [through(ORIGIN, DEST)]
            return httpx.Response(200, json=osrm_response(*(osrm_route_json(r) for r in routes)))
        if via_calls is not None:
            via_calls.append(wps[1])
        return httpx.Response(
            200, json=osrm_response(osrm_route_json(through(*wps), summary="US 54", legs=2))
        )

    return handler


def calm(_lon: float, _lat: float) -> dict[str, Any]:
    return {}


def storm_on_direct_route(lon: float, lat: float) -> dict[str, Any]:
    """40 mph wind in a band crossing the straight route; light rain north of 35.4°N."""
    if -98.0 <= lon <= -97.0 and abs(lat - 35.0) < 0.1:
        return {"wind_mph": 40.0}
    if lat > 35.4:
        return {"rain_mm": 3.0}  # 0.118 in/hr → Moderate
    return {}


def mock_weather(day_start: datetime, conditions: Any = calm, hours: int = 72) -> None:
    respx.get(f"{OPEN_METEO}/v1/forecast").mock(
        side_effect=weather_side_effect(day_start, hours, conditions)
    )


def request(departure: datetime, load: float = 42_000) -> planner.TripRequest:
    return planner.TripRequest(
        origin=planner.Location(*ORIGIN, label="Origin"),
        destination=planner.Location(*DEST, label="Destination"),
        departure=departure,
        load_lb=load,
    )


class TestRouteOptions:
    @respx.mock
    def test_fills_to_three_with_via_routes(self) -> None:
        via_calls: list[LonLat] = []
        respx.get(url__startswith=OSRM).mock(side_effect=osrm_handler(via_calls=via_calls))
        options = planner.build_route_options(ORIGIN, DEST)
        assert [o.id for o in options] == ["A", "B", "C"]
        assert [o.candidate.source for o in options] == ["primary", "via", "via"]
        assert len(via_calls) == 2  # first pair of offsets was enough
        assert via_calls[0][1] > 35 > via_calls[1][1]  # one north, one south
        durations = [o.candidate.duration_s for o in options]
        assert durations == sorted(durations)
        assert "fastest" in options[0].tags
        assert "shortest" in options[0].tags
        assert options[1].name == "via US 54"

    @respx.mock
    def test_uses_osrm_alternatives_when_distinct(self) -> None:
        via_calls: list[LonLat] = []
        alts = [
            through(ORIGIN, DEST),
            through(ORIGIN, (-97.5, 36.0), DEST),
            through(ORIGIN, (-97.5, 34.0), DEST),
        ]
        respx.get(url__startswith=OSRM).mock(side_effect=osrm_handler(alts, via_calls))
        options = planner.build_route_options(ORIGIN, DEST)
        assert len(options) == 3
        assert via_calls == []
        assert {o.candidate.source for o in options} == {"primary", "alternative"}

    @respx.mock
    def test_duplicate_alternatives_are_replaced(self) -> None:
        via_calls: list[LonLat] = []
        near_copy = [(lon, lat + 0.0003) for lon, lat in through(ORIGIN, DEST)]
        respx.get(url__startswith=OSRM).mock(
            side_effect=osrm_handler([through(ORIGIN, DEST), near_copy], via_calls)
        )
        options = planner.build_route_options(ORIGIN, DEST)
        assert len(options) == 3
        assert len(via_calls) == 2
        assert sum(o.candidate.source == "alternative" for o in options) == 0

    @respx.mock
    def test_keeps_trying_offsets_when_vias_collapse(self) -> None:
        """If via routes snap back onto the main road, larger offsets are tried."""
        calls: list[LonLat] = []

        def handler(request: httpx.Request) -> httpx.Response:
            wps = parse_waypoints(request)
            if len(wps) == 3:
                calls.append(wps[1])
                # Small offsets produce the same road; larger ones a real detour.
                if abs(wps[1][1] - 35.0) < 1.0:
                    return httpx.Response(
                        200, json=osrm_response(osrm_route_json(through(ORIGIN, DEST)))
                    )
                return httpx.Response(200, json=osrm_response(osrm_route_json(through(*wps))))
            return httpx.Response(200, json=osrm_response(osrm_route_json(through(ORIGIN, DEST))))

        respx.get(url__startswith=OSRM).mock(side_effect=handler)
        options = planner.build_route_options(ORIGIN, DEST)
        assert len(options) == 3
        assert len(calls) == 4

    @respx.mock
    def test_via_routes_that_turn_back_are_rejected(self) -> None:
        """A via route that drives out to the via point and turns back (a zig-zag off
        the main road) is not offered; the planner tries the next offsets instead."""
        calls: list[LonLat] = []

        def handler(request: httpx.Request) -> httpx.Response:
            wps = parse_waypoints(request)
            if len(wps) == 2:
                return httpx.Response(
                    200, json=osrm_response(osrm_route_json(through(ORIGIN, DEST)))
                )
            calls.append(wps[1])
            via = wps[1]
            if len(calls) <= 2:  # first pair: straight out to the via, then back
                coords = through(ORIGIN, (via[0], 35.0), via, (via[0] + 0.3, 35.0), DEST)
                body = osrm_route_json(coords, legs=2, via_at=120, summary="FM 306")
            else:
                body = osrm_route_json(through(*wps), legs=2, summary="US 54")
            return httpx.Response(200, json=osrm_response(body))

        respx.get(url__startswith=OSRM).mock(side_effect=handler)
        options = planner.build_route_options(ORIGIN, DEST)
        assert len(options) == 3
        assert len(calls) == 4
        assert "FM 306" not in {o.candidate.summary for o in options}

    @respx.mock
    def test_via_failures_are_skipped(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            if len(parse_waypoints(request)) == 3:
                return httpx.Response(400, json={"code": "NoRoute"})
            return httpx.Response(200, json=osrm_response(osrm_route_json(through(ORIGIN, DEST))))

        respx.get(url__startswith=OSRM).mock(side_effect=handler)
        options = planner.build_route_options(ORIGIN, DEST)
        assert [o.id for o in options] == ["A"]


class TestFerries:
    @respx.mock
    def test_ferry_routes_are_dropped(self) -> None:
        """OSRM's fastest route boards a ferry; the road alternative becomes Route A."""

        def handler(request: httpx.Request) -> httpx.Response:
            wps = parse_waypoints(request)
            if len(wps) == 3:
                return httpx.Response(200, json=osrm_response(osrm_route_json(through(*wps))))
            return httpx.Response(
                200,
                json=osrm_response(
                    osrm_route_json(through(ORIGIN, DEST), ferry=True),
                    osrm_route_json(through(ORIGIN, (-97.5, 36.0), DEST), summary="US 54"),
                ),
            )

        respx.get(url__startswith=OSRM).mock(side_effect=handler)
        options = planner.build_route_options(ORIGIN, DEST)
        assert not any(o.candidate.uses_ferry for o in options)
        # OSRM's ferry route (its "primary") is gone; its road alternative is kept.
        assert "primary" not in {o.candidate.source for o in options}
        assert "US 54" in {o.candidate.summary for o in options}

    @respx.mock
    def test_ferry_only_trip_is_no_route(self) -> None:
        respx.get(url__startswith=OSRM).mock(
            return_value=httpx.Response(
                200, json=osrm_response(osrm_route_json(through(ORIGIN, DEST), ferry=True))
            )
        )
        with pytest.raises(planner.osrm.NoRouteError, match="ferry"):
            planner.build_route_options(ORIGIN, DEST)


class TestPlanTrip:
    @respx.mock
    def test_recommends_safest_route_with_explanations(
        self, departure: datetime, day_start: datetime
    ) -> None:
        respx.get(url__startswith=OSRM).mock(side_effect=osrm_handler())
        mock_weather(day_start, storm_on_direct_route)
        plan = planner.plan_trip(request(departure, load=42_000))

        assert [a.interval_miles for a in plan.analyses] == [10, 25, 50]
        ten = plan.analyses[0]
        by_id = {r.route.id: r for r in ten.routes}
        # Direct route: 40 mph wind + 42,000 lb → Severe via the load rule.
        a_levels = [c.assessment.level for c in by_id["A"].checkpoints if c.assessment]
        assert RiskLevel.SEVERE in a_levels
        severe_cp = next(
            c for c in by_id["A"].checkpoints if c.assessment and c.assessment.level == 3
        )
        assert severe_cp.assessment is not None
        assert severe_cp.assessment.load_rule is not None
        assert by_id["A"].score.miles(RiskLevel.SEVERE) > 0
        # Northern detour gets Moderate rain; southern is calm → southern wins on avg risk.
        assert by_id["B"].score.miles(RiskLevel.MODERATE) > 0
        assert ten.recommendation.route_id == "C"
        assert ten.recommendation.ranking == ["C", "B", "A"]
        assert ten.recommendation.decided_by == "avg_risk"
        assert {c.criterion for c in ten.recommendation.comparisons} == {
            "avg_risk",
            "severe_miles",
        }
        assert plan.warnings == []

    @respx.mock
    def test_lighter_load_is_high_not_severe(
        self, departure: datetime, day_start: datetime
    ) -> None:
        respx.get(url__startswith=OSRM).mock(side_effect=osrm_handler())
        mock_weather(day_start, storm_on_direct_route)
        plan = planner.plan_trip(request(departure, load=20_000))
        a = next(r for r in plan.analyses[0].routes if r.route.id == "A")
        assert a.score.miles(RiskLevel.SEVERE) == 0
        assert a.score.miles(RiskLevel.HIGH) > 0

    @respx.mock
    def test_checkpoint_eta_and_weather_alignment(
        self, departure: datetime, day_start: datetime
    ) -> None:
        respx.get(url__startswith=OSRM).mock(side_effect=osrm_handler())
        mock_weather(day_start)
        plan = planner.plan_trip(request(departure))
        fifty = next(a for a in plan.analyses if a.interval_miles == 50)
        route_a = next(r for r in fifty.routes if r.route.id == "A")
        cps = route_a.checkpoints
        assert cps[0].checkpoint.eta == departure
        for c in cps:
            assert c.sample is not None
            # Instantaneous values come from the hour nearest the ETA.
            assert abs((c.sample.valid_time - c.checkpoint.eta).total_seconds()) <= 1800
        total = sum(c.checkpoint.represented_m for c in cps)
        assert total == pytest.approx(route_a.route.candidate.distance_m)

    @respx.mock
    def test_truck_speed_cap_and_hours_of_service(
        self, departure: datetime, day_start: datetime
    ) -> None:
        """OSRM's car time (80 mph) is capped to 65 mph; a long trip gets a break and a
        10 h rest, which push the later checkpoints' ETAs and the trip time."""
        far = (-86.0, 35.0)  # ~790 mi due east

        def handler(request: httpx.Request) -> httpx.Response:
            wps = parse_waypoints(request)
            coords = through(*([wps[0], far] if len(wps) == 2 else [wps[0], wps[1], far]))
            return httpx.Response(200, json=osrm_response(osrm_route_json(coords, mph=80)))

        respx.get(url__startswith=OSRM).mock(side_effect=handler)
        mock_weather(day_start, hours=24 * 4)
        req = planner.TripRequest(
            origin=planner.Location(*ORIGIN),
            destination=planner.Location(*far),
            departure=departure,
            load_lb=30_000,
            intervals=(50,),
        )
        plan = planner.plan_trip(req)
        route = plan.routes[0]
        miles = route.candidate.distance_m / 1609.344
        assert route.drive_s == pytest.approx(miles / 65 * 3600, rel=1e-6)
        assert [s.kind for s in route.stops] == ["break", "rest"]
        assert route.trip_s == pytest.approx(route.drive_s + 10.5 * 3600)
        rest = route.stops[1]
        assert rest.end - rest.start == timedelta(hours=10)
        analysis = next(r for r in plan.analyses[0].routes if r.route.id == route.id)
        assert analysis.score.duration_s == pytest.approx(route.trip_s)
        last = analysis.checkpoints[-1]
        assert last.checkpoint.eta == departure + timedelta(seconds=route.trip_s)
        assert last.sample is not None
        # The weather is read for the hour the truck really gets there (after the rest).
        assert abs((last.sample.valid_time - last.checkpoint.eta).total_seconds()) <= 1800

        no_hos = planner.plan_trip(replace(req, hours_of_service=False))
        assert no_hos.routes[0].stops == []
        assert no_hos.routes[0].trip_s == pytest.approx(route.drive_s)

    @respx.mock
    def test_beyond_forecast_horizon_is_unknown(
        self, departure: datetime, day_start: datetime
    ) -> None:
        respx.get(url__startswith=OSRM).mock(side_effect=osrm_handler())
        # Forecast ends ~1 hour after departure; the 4–5 h trip runs past it.
        hours = int((departure - day_start).total_seconds() // 3600) + 2
        mock_weather(day_start, hours=hours)
        plan = planner.plan_trip(request(departure))
        a = next(r for r in plan.analyses[0].routes if r.route.id == "A")
        assert a.score.unknown_miles > 0
        assert any("unavailable" in w for w in plan.warnings)

    @respx.mock
    def test_warns_when_fewer_than_three_routes(
        self, departure: datetime, day_start: datetime
    ) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            if len(parse_waypoints(request)) == 3:
                return httpx.Response(400, json={"code": "NoRoute"})
            return httpx.Response(200, json=osrm_response(osrm_route_json(through(ORIGIN, DEST))))

        respx.get(url__startswith=OSRM).mock(side_effect=handler)
        mock_weather(day_start)
        plan = planner.plan_trip(request(departure))
        assert len(plan.routes) == 1
        assert plan.warnings[0].startswith("Only one route could be found for this trip.")


class TestForecastWindow:
    def test_clips_to_horizon(self) -> None:
        today = date(2030, 1, 1)
        start = datetime(2030, 1, 10, tzinfo=UTC)
        end = datetime(2030, 1, 20, tzinfo=UTC)
        assert planner.forecast_date_range(start, end, today) == (
            date(2030, 1, 9),  # local dates lag UTC: start a day early
            date(2030, 1, 15),  # today + 14, one day inside Open-Meteo's horizon
        )

    def test_starts_a_day_early_and_spans_four_days(self) -> None:
        """Local dates (timezone=auto) lag UTC: 02:00 UTC on the 3rd is the 2nd in Denver."""
        today = date(2030, 1, 1)
        departure = datetime(2030, 1, 3, 2, tzinfo=UTC)
        trip = planner.forecast_date_range(departure, departure + timedelta(hours=6), today)
        heat = planner.forecast_date_range(departure, departure + timedelta(hours=48), today)
        assert trip == heat == (date(2030, 1, 2), date(2030, 1, 5))

    def test_long_trip_window_covers_the_heatmap_window(self) -> None:
        """A 5-day trip asks for more days; its cached forecasts still serve the heatmap."""
        today = date(2030, 1, 1)
        departure = datetime(2030, 1, 2, 23, tzinfo=UTC)
        trip = planner.forecast_date_range(departure, departure + timedelta(days=5), today)
        heat = planner.forecast_date_range(departure, departure + timedelta(hours=48), today)
        assert trip is not None
        assert heat is not None
        assert trip[0] == heat[0]
        assert trip[1] > heat[1]

    def test_entirely_beyond_horizon(self) -> None:
        today = date(2030, 1, 1)
        start = datetime(2030, 2, 1, tzinfo=UTC)
        assert planner.forecast_date_range(start, start + timedelta(days=1), today) is None


class TestHeatmap:
    @respx.mock
    def test_grid_hours_and_levels(self, departure: datetime, day_start: datetime) -> None:
        def windy(lon: float, lat: float) -> dict[str, Any]:
            return {"wind_mph": 47.0} if lon > -97 else {}

        mock_weather(day_start, windy, hours=24 * 4)
        hm = planner.build_heatmap([through(ORIGIN, DEST)], departure, load_lb=35_000)
        assert len(hm.times) == 49
        assert hm.times[0] == departure.replace(minute=0)
        assert hm.times[-1] - hm.times[0] == timedelta(hours=48)
        assert len(hm.cells) == 49
        assert all(len(row) == len(hm.grid.points) for row in hm.cells)
        levels = {c.level for c in hm.cells[0]}
        # 47 mph + 35,000 lb > 30,000 → No Travel east of -97; calm elsewhere.
        assert levels == {0, 4}

    @pytest.mark.parametrize(("scale", "expected"), [(False, 220), (True, 352)])
    def test_node_budget_grows_with_length_only_when_keyed(
        self, departure: datetime, monkeypatch: pytest.MonkeyPatch, scale: bool, expected: int
    ) -> None:
        """Free tier: a coast-to-coast plan already uses most of the per-minute quota."""
        seen: list[int] = []

        def grid(lines: Any, max_points: int, lattice: Any) -> Any:
            seen.append(max_points)
            raise RuntimeError("stop after choosing the budget")

        monkeypatch.setattr(planner, "build_corridor_grid", grid)
        coast_to_coast = [(-122.3 + 0.38 * i, 47.6 - 0.14 * i) for i in range(101)]  # ~4,000 km
        with pytest.raises(RuntimeError):
            planner.build_heatmap([coast_to_coast], departure, 20_000, scale_with_length=scale)
        assert seen == [expected]
