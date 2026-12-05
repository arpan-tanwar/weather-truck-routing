"""HTTP API: validation, response shape and error mapping (external services mocked)."""

from __future__ import annotations

from datetime import UTC, datetime, time, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx
from django.test import Client

from routing.views import SAME_PLACE

from .conftest import (
    OPEN_METEO,
    OSRM,
    PHOTON,
    osrm_response,
    osrm_route_json,
    weather_side_effect,
)
from .test_planner import DEST, ORIGIN, osrm_handler, storm_on_direct_route, through

PLAN = "/api/routes/plan"
HEATMAP = "/api/heatmap"


@pytest.fixture
def api() -> Client:
    return Client()


def body(when: datetime, **overrides: Any) -> dict[str, Any]:
    data: dict[str, Any] = {
        "origin": {"label": "Origin", "lon": ORIGIN[0], "lat": ORIGIN[1]},
        "destination": {"label": "Destination", "lon": DEST[0], "lat": DEST[1]},
        "departure": when.isoformat(),
        "load_weight_lb": 42_000,
    }
    data.update(overrides)
    return data


def post(api: Client, url: str, data: dict[str, Any]) -> Any:
    return api.post(url, data=data, content_type="application/json")


@pytest.fixture
def mocked(departure: datetime) -> Any:
    with respx.mock(assert_all_called=False) as router:
        router.get(url__startswith=OSRM).mock(side_effect=osrm_handler())
        start = datetime.combine(departure.date(), time(0), tzinfo=UTC)
        router.get(f"{OPEN_METEO}/v1/forecast").mock(
            side_effect=weather_side_effect(start, 96, storm_on_direct_route)
        )
        yield router


def test_health(api: Client) -> None:
    res = api.get("/api/health")
    assert res.status_code == 200
    assert res.json() == {"status": "ok"}


class TestPlanValidation:
    @pytest.mark.parametrize(
        ("overrides", "field"),
        [
            ({"load_weight_lb": -1}, "load_weight_lb"),
            ({"load_weight_lb": 100_001}, "load_weight_lb"),
            ({"load_weight_lb": "heavy"}, "load_weight_lb"),
            ({"intervals_miles": [15]}, "intervals_miles"),
            ({"intervals_miles": []}, "intervals_miles"),
            ({"departure": "not a date"}, "departure"),
            ({"origin": {"lat": 95, "lon": 0}}, "lat"),
            ({"origin": {"lat": 10}}, "lon"),
            ({"origin": 42}, "origin"),
            ({"origin": "   "}, "origin"),
        ],
    )
    def test_field_errors(
        self, api: Client, departure: datetime, overrides: dict[str, Any], field: str
    ) -> None:
        res = post(api, PLAN, body(departure, **overrides))
        assert res.status_code == 400
        assert field in str(res.json())

    def test_missing_fields(self, api: Client) -> None:
        res = post(api, PLAN, {})
        assert res.status_code == 400
        assert set(res.json()) >= {"origin", "destination", "departure", "load_weight_lb"}

    def test_departure_in_past(self, api: Client) -> None:
        past = datetime.now(UTC) - timedelta(hours=2)
        res = post(api, PLAN, body(past))
        assert res.status_code == 400
        assert "past" in res.json()["departure"][0]

    def test_departure_too_far_ahead(self, api: Client) -> None:
        future = datetime.now(UTC) + timedelta(days=11)
        res = post(api, PLAN, body(future))
        assert res.status_code == 400
        assert "10 days" in res.json()["departure"][0]

    def test_same_origin_and_destination(self, api: Client, departure: datetime) -> None:
        res = post(
            api,
            PLAN,
            body(departure, destination={"lat": ORIGIN[1], "lon": ORIGIN[0] + 0.01}),  # ~0.6 mi
        )
        assert res.status_code == 400
        assert res.json() == {"destination": [SAME_PLACE]}

    def test_same_place_typed_twice_is_rejected_after_geocoding(
        self, api: Client, departure: datetime
    ) -> None:
        """'Dallas, TX' in both fields used to bypass the check and plan a 0 mi trip."""
        with respx.mock(assert_all_called=False) as router:
            router.get(f"{PHOTON}/api/").mock(
                return_value=httpx.Response(
                    200,
                    json={
                        "features": [
                            {
                                "geometry": {"coordinates": [-96.797, 32.7767]},
                                "properties": {"name": "Dallas", "state": "Texas"},
                            }
                        ]
                    },
                )
            )
            osrm_route = router.get(url__startswith=OSRM)
            res = post(api, PLAN, body(departure, origin="Dallas, TX", destination="Dallas, TX"))
        assert res.status_code == 400
        assert res.json() == {"destination": [SAME_PLACE]}
        assert not osrm_route.called

    def test_locations_outside_north_america(self, api: Client, departure: datetime) -> None:
        res = post(api, PLAN, body(departure, destination={"lat": 51.5072, "lon": -0.1276}))
        assert res.status_code == 400
        assert "North America" in str(res.json()["destination"])


class TestPlan:
    def test_full_response_shape(self, api: Client, departure: datetime, mocked: Any) -> None:
        res = post(api, PLAN, body(departure))
        assert res.status_code == 200, res.content
        data = res.json()
        assert [r["id"] for r in data["routes"]] == ["A", "B", "C"]
        assert data["request"]["hours_of_service"] is True
        for route in data["routes"]:
            assert route["distance_mi"] > 0
            assert route["duration_s"] > 0
            # A ~5 h trip: no hours-of-service stop, so trip time == driving time.
            assert route["stops"] == []
            assert route["duration_s"] == route["drive_s"]
            assert len(route["geometry"]) >= 2
        assert set(data["analyses"]) == {"10", "25", "50"}
        ten = data["analyses"]["10"]
        rec = ten["recommendation"]
        assert rec["route_id"] == "C"
        assert rec["ranking"] == ["C", "B", "A"]
        texts = [c["text"] for c in rec["comparisons"]]
        assert any(t.startswith("Fewer Severe miles than Route A: 0.0 mi vs") for t in texts)
        assert any(t.startswith("Lower average risk than Route B") for t in texts)

        summary = ten["routes"]["A"]["summary"]
        assert summary["rank"] == 3
        assert summary["miles_by_level"]["severe"] > 0
        assert set(summary["miles_by_level"]) == {
            "low",
            "moderate",
            "high",
            "severe",
            "no_travel",
            "unknown",
        }
        miles_total = sum(summary["miles_by_level"].values())
        assert miles_total == pytest.approx(summary["distance_mi"], abs=0.3)
        assert summary["drivable"] is True

        cps = ten["routes"]["A"]["checkpoints"]
        assert cps[0]["kind"] == "origin"
        assert cps[-1]["kind"] == "destination"
        assert cps[1]["mile"] == pytest.approx(10)
        assert cps[0]["eta"].endswith("Z")
        severe = next(c for c in cps if c["risk"]["level"] == "severe")
        assert severe["risk"]["triggered_by"] == ["load"]
        assert "40,000" in severe["risk"]["load_rule"]
        assert severe["weather"]["wind_mph"] == 40.0
        eta = datetime.fromisoformat(severe["eta"])
        precip_end = datetime.fromisoformat(severe["weather"]["precip_hour_end"])
        assert timedelta(0) <= precip_end - eta < timedelta(hours=1)
        assert data["thresholds"]["wind"][0]["value"] == 25.0
        assert len(data["corridor"]) == 3
        assert data["stats"]["weather_points"] > 0
        # Local time zone of each checkpoint, from Open-Meteo's timezone=auto.
        assert {c["timezone"] for c in cps} == {"America/Chicago"}
        assert data["weather_grid"] == {"lon_step": 0.1, "lat_step": 0.1}
        # Only what the browser uses: no derivable or internal fields.
        assert "elapsed_s" not in cps[0]
        assert set(severe["risk"]) == {"level", "factors", "triggered_by", "load_rule"}
        assert set(rec["comparisons"][0]) == {"route_id", "text"}
        assert "max_level" not in summary

    def test_weather_locations_are_bounded(
        self, api: Client, departure: datetime, mocked: Any, settings: Any
    ) -> None:
        """A tight budget coarsens the lattice instead of asking for more locations."""
        settings.WEATHER_PLAN_MAX_LOCATIONS = 20
        res = post(api, PLAN, body(departure))
        assert res.status_code == 200, res.content
        data = res.json()
        assert data["stats"]["weather_points"] <= 20
        assert data["weather_grid"]["lat_step"] > 0.1
        requested = {
            (lat, lon)
            for call in mocked.calls
            if "latitude" in call.request.url.params
            for lat, lon in zip(
                call.request.url.params["latitude"].split(","),
                call.request.url.params["longitude"].split(","),
                strict=True,
            )
        }
        assert len(requested) <= 20

    def test_api_key_keeps_the_fine_lattice(
        self, api: Client, departure: datetime, mocked: Any, settings: Any
    ) -> None:
        settings.WEATHER_PLAN_MAX_LOCATIONS = 20
        settings.OPEN_METEO_API_KEY = "key"
        data = post(api, PLAN, body(departure)).json()
        assert data["weather_grid"]["lat_step"] == 0.1
        assert data["stats"]["weather_points"] > 20

    def test_hours_of_service_can_be_turned_off(
        self, api: Client, departure: datetime, mocked: Any
    ) -> None:
        res = post(api, PLAN, body(departure, hours_of_service=False))
        assert res.status_code == 200
        assert res.json()["request"]["hours_of_service"] is False

    def test_interval_subset(self, api: Client, departure: datetime, mocked: Any) -> None:
        res = post(api, PLAN, body(departure, intervals_miles=[50, 25, 50]))
        assert res.status_code == 200
        assert set(res.json()["analyses"]) == {"25", "50"}

    def test_free_text_locations_are_geocoded(
        self, api: Client, departure: datetime, mocked: Any
    ) -> None:
        def photon(request: httpx.Request) -> httpx.Response:
            q = request.url.params["q"]
            lon, lat = ORIGIN if q == "Origin town" else DEST
            return httpx.Response(
                200,
                json={
                    "features": [
                        {"geometry": {"coordinates": [lon, lat]}, "properties": {"name": q}}
                    ]
                },
            )

        mocked.get(f"{PHOTON}/api/").mock(side_effect=photon)
        res = post(api, PLAN, body(departure, origin="Origin town", destination="Dest city"))
        assert res.status_code == 200
        assert res.json()["request"]["origin"]["label"] == "Origin town"

    def test_unknown_place(self, api: Client, departure: datetime, mocked: Any) -> None:
        mocked.get(f"{PHOTON}/api/").mock(return_value=httpx.Response(200, json={"features": []}))
        res = post(api, PLAN, body(departure, destination="Nowhereville"))
        assert res.status_code == 400
        assert "destination" in res.json()

    def test_typed_place_outside_north_america(
        self, api: Client, departure: datetime, mocked: Any
    ) -> None:
        mocked.get(f"{PHOTON}/api/").mock(
            return_value=httpx.Response(
                200,
                json={
                    "features": [
                        {
                            "geometry": {"coordinates": [-0.13, 51.51]},
                            "properties": {"name": "London", "country": "United Kingdom"},
                        }
                    ]
                },
            )
        )
        res = post(api, PLAN, body(departure, destination="London, United Kingdom"))
        assert res.status_code == 400
        assert res.json() == {
            "destination": [
                "London, United Kingdom is outside North America. "
                "Trips must start and end in the US, Canada or Mexico."
            ]
        }

    def test_no_route(self, api: Client, departure: datetime) -> None:
        """Dallas → Honolulu: OSRM's raw "Impossible route" text never reaches the user."""
        with respx.mock:
            respx.get(url__startswith=OSRM).mock(
                return_value=httpx.Response(
                    400, json={"code": "NoRoute", "message": "Impossible route between points"}
                )
            )
            res = post(api, PLAN, body(departure))
        assert res.status_code == 422
        assert res.json() == {
            "error": "no_route",
            "detail": "No drivable road route found between these places. No road connects "
            "them (for example, one of them is on an island).",
        }

    def test_routing_request_rejected(self, api: Client, departure: datetime) -> None:
        with respx.mock:
            respx.get(url__startswith=OSRM).mock(
                return_value=httpx.Response(
                    400, json={"code": "InvalidQuery", "message": "Query string malformed"}
                )
            )
            res = post(api, PLAN, body(departure))
        assert res.status_code == 502
        data = res.json()
        assert data["error"] == "routing_rejected"
        assert "(InvalidQuery)" in data["detail"]
        assert "malformed" not in data["detail"]

    def test_impossible_trip_is_no_route_not_a_plan(self, api: Client, departure: datetime) -> None:
        """OSRM snaps an unreachable endpoint onto a far-away road and answers 'Ok'."""
        with respx.mock:
            respx.get(url__startswith=OSRM).mock(
                return_value=httpx.Response(
                    200,
                    json=osrm_response(
                        osrm_route_json(through(ORIGIN, DEST)), snap_m=(3_900_000.0, 2.0)
                    ),
                )
            )
            res = post(api, PLAN, body(departure))
        assert res.status_code == 422
        assert res.json()["error"] == "no_route"
        assert res.json()["detail"].startswith("No drivable road route found")

    def test_upstream_down(self, api: Client, departure: datetime) -> None:
        with respx.mock:
            respx.get(url__startswith=OSRM).mock(return_value=httpx.Response(503))
            res = post(api, PLAN, body(departure))
        assert res.status_code == 502
        data = res.json()
        assert data["error"] == "upstream_unavailable"
        assert "OSRM" in data["detail"]

    def test_weather_per_minute_quota_says_when_to_retry(
        self, api: Client, departure: datetime
    ) -> None:
        reason = "Minutely API request limit exceeded. Please try again in one minute."
        with respx.mock:
            respx.get(url__startswith=OSRM).mock(side_effect=osrm_handler())
            respx.get(f"{OPEN_METEO}/v1/forecast").mock(
                return_value=httpx.Response(429, json={"error": True, "reason": reason})
            )
            res = post(api, PLAN, body(departure))
        assert res.status_code == 503
        assert res["Retry-After"] == "60"
        data = res.json()
        assert data["error"] == "upstream_busy"
        assert data["retry_after_s"] == 60
        assert "Minutely API request limit exceeded" in data["detail"]
        assert "about 60 seconds" in data["detail"]

    def test_weather_down(self, api: Client, departure: datetime) -> None:
        with respx.mock:
            respx.get(url__startswith=OSRM).mock(side_effect=osrm_handler())
            respx.get(f"{OPEN_METEO}/v1/forecast").mock(return_value=httpx.Response(500))
            res = post(api, PLAN, body(departure))
        assert res.status_code == 502
        assert "Open-Meteo" in res.json()["detail"]


class TestHeatmap:
    def test_heatmap(self, api: Client, departure: datetime, mocked: Any) -> None:
        res = post(
            api,
            HEATMAP,
            {
                "lines": [[list(p) for p in through(ORIGIN, DEST, steps=10)]],
                "departure": departure.isoformat(),
                "load_weight_lb": 42_000,
            },
        )
        assert res.status_code == 200, res.content
        data = res.json()
        n = len(data["points"])
        assert n > 0
        assert len(data["times"]) == 49
        for key in ("wind_mph", "rain_in_hr", "snow_in_hr", "risk"):
            assert len(data[key]) == 49
            assert all(len(row) == n for row in data[key])
        assert max(max(row) for row in data["risk"]) == 3  # load-escalated wind band

    def test_heatmap_grid_follows_the_plans_weather_grid(
        self, api: Client, departure: datetime, mocked: Any
    ) -> None:
        """Echoing the plan's weather_grid lays the heatmap on the same lattice."""
        res = post(
            api,
            HEATMAP,
            {
                "lines": [[list(p) for p in through(ORIGIN, DEST, steps=10)]],
                "departure": departure.isoformat(),
                "load_weight_lb": 42_000,
                "weather_grid": {"lon_step": 0.4, "lat_step": 0.3},
            },
        )
        assert res.status_code == 200, res.content
        grid = res.json()["grid"]
        for step, lattice_step in ((grid["lon_step"], 0.4), (grid["lat_step"], 0.3)):
            big, small = max(step, lattice_step), min(step, lattice_step)
            assert round(big / small, 6).is_integer()

    @pytest.mark.parametrize(
        "weather_grid", [{"lon_step": 0.25, "lat_step": 0.3}, {"lon_step": 0.05, "lat_step": 0.1}]
    )
    def test_weather_grid_must_be_tenths(
        self, api: Client, departure: datetime, weather_grid: Any
    ) -> None:
        res = post(
            api,
            HEATMAP,
            {
                "lines": [[list(p) for p in through(ORIGIN, DEST, steps=10)]],
                "departure": departure.isoformat(),
                "load_weight_lb": 1,
                "weather_grid": weather_grid,
            },
        )
        assert res.status_code == 400
        assert "weather_grid" in res.json()

    @pytest.mark.parametrize(("hours_ago", "ok"), [(1, True), (5.9, True), (6.1, False)])
    def test_departure_from_an_earlier_plan(
        self, api: Client, mocked: Any, hours_ago: float, ok: bool
    ) -> None:
        """Retrying the heatmap of a 'leave now' plan an hour later must still work."""
        departure = datetime.now(UTC) - timedelta(hours=hours_ago)
        res = post(
            api,
            HEATMAP,
            {
                "lines": [[list(p) for p in through(ORIGIN, DEST, steps=10)]],
                "departure": departure.isoformat(),
                "load_weight_lb": 42_000,
            },
        )
        if ok:
            assert res.status_code == 200, res.content
        else:
            assert res.status_code == 400
            assert "past" in res.json()["departure"][0]

    @pytest.mark.parametrize(
        "lines",
        [[], [[[0, 0]]], [[[0, 0], [200, 0]]], [[[0, 0], [1, 1]]] * 4],
    )
    def test_validation(self, api: Client, departure: datetime, lines: Any) -> None:
        res = post(
            api,
            HEATMAP,
            {"lines": lines, "departure": departure.isoformat(), "load_weight_lb": 1},
        )
        assert res.status_code == 400
        assert "lines" in res.json()


class TestGeocode:
    def test_search(self, api: Client) -> None:
        with respx.mock:
            respx.get(f"{PHOTON}/api/").mock(
                return_value=httpx.Response(
                    200,
                    json={
                        "features": [
                            {
                                "geometry": {"coordinates": [-104.99, 39.74]},
                                "properties": {"name": "Denver", "state": "Colorado"},
                            }
                        ]
                    },
                )
            )
            res = api.get("/api/geocode", {"q": "Denv"})
        assert res.status_code == 200
        assert res.json()["results"][0]["label"] == "Denver, Colorado"

    def test_query_too_short(self, api: Client) -> None:
        assert api.get("/api/geocode", {"q": "D"}).status_code == 400

    def test_upstream_failure(self, api: Client) -> None:
        with respx.mock:
            respx.get(f"{PHOTON}/api/").mock(return_value=httpx.Response(500))
            respx.get(url__startswith="https://nominatim.test").mock(
                return_value=httpx.Response(500)
            )
            res = api.get("/api/geocode", {"q": "Denver"})
        assert res.status_code == 502


class TestSpaFallback:
    def test_serves_index(self, api: Client, settings: Any, tmp_path: Path) -> None:
        (tmp_path / "index.html").write_text("<html>app</html>")
        settings.FRONTEND_DIST_DIR = tmp_path
        res = api.get("/some/client/route")
        assert res.status_code == 200
        assert b"app" in b"".join(res.streaming_content)

    def test_missing_build(self, api: Client, settings: Any, tmp_path: Path) -> None:
        settings.FRONTEND_DIST_DIR = tmp_path / "missing"
        assert api.get("/some/client/route").status_code == 404

    def test_api_404_is_not_spa(self, api: Client) -> None:
        assert api.get("/api/nope").status_code == 404


def test_cors_allows_dev_frontend(api: Client) -> None:
    res = api.options(
        PLAN,
        HTTP_ORIGIN="http://localhost:5173",
        HTTP_ACCESS_CONTROL_REQUEST_METHOD="POST",
    )
    assert res.headers.get("access-control-allow-origin") == "http://localhost:5173"
