"""What-if storm overlay: domain maths, planner integration and API round trip."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
import respx
from django.test import Client

from routing import planner
from routing.domain import scenario
from routing.domain.forecast import HourlyForecast
from routing.domain.risk import RiskLevel
from routing.domain.scenario import PRESETS, Storm, apply_storm, place_storm, radius_for_trip

from .conftest import OSRM
from .test_planner import DEST, ORIGIN, mock_weather, osrm_handler, request, through

PEAK = datetime(2030, 1, 1, 12, tzinfo=UTC)


def storm(kind: str = "wind", radius_km: float = 100.0) -> Storm:
    return Storm(kind=kind, lon=-100.0, lat=35.0, peak_time=PEAK, radius_km=radius_km)


def flat_forecast(hours: int = 25, value: float | None = 0.0) -> HourlyForecast:
    start = int((PEAK - timedelta(hours=12)).timestamp())
    series = [value] * hours
    return HourlyForecast(
        times=[start + 3600 * i for i in range(hours)],
        wind_mph=list(series),
        gust_mph=list(series),
        rain_in_hr=list(series),
        snow_in_hr=list(series),
        temp_f=[40.0] * hours,
    )


class TestStormShape:
    def test_full_strength_at_centre_and_peak(self) -> None:
        assert storm().intensity((-100.0, 35.0), PEAK.timestamp()) == pytest.approx(1.0)

    def test_decays_with_distance_and_time(self) -> None:
        s = storm(radius_km=100)
        t = PEAK.timestamp()
        # One radius east (~1.1° of longitude at 35°N) is exp(-1/2).
        one_r_east = (-100.0 + 100 / (111.195 * 0.8192), 35.0)
        assert s.intensity(one_r_east, t) == pytest.approx(0.6065, abs=0.01)
        assert s.intensity((-90.0, 35.0), t) < 1e-6
        five_hours = t + 5 * 3600
        centre_then = s.centre_at(five_hours)
        assert s.intensity(centre_then, five_hours) == pytest.approx(0.6065, abs=0.001)
        assert s.intensity(centre_then, t + 72 * 3600) == 0.0

    def test_drifts_east_north_east(self) -> None:
        lon0, lat0 = storm().centre_at(PEAK.timestamp())
        lon1, lat1 = storm().centre_at(PEAK.timestamp() + 3 * 3600)
        assert (lon0, lat0) == (-100.0, 35.0)
        assert lon1 > lon0
        assert lat1 > lat0
        assert (lon1 - lon0) > (lat1 - lat0)

    @pytest.mark.parametrize(("trip_km", "radius"), [(10, 40), (500, 60), (5000, 160)])
    def test_radius_scales_with_trip(self, trip_km: float, radius: float) -> None:
        assert radius_for_trip(trip_km) == pytest.approx(radius)

    def test_core_crosses_every_level(self) -> None:
        # Every preset's core exceeds its No Travel limit, so the rings show all levels.
        assert PRESETS["wind"].peak >= 55
        assert PRESETS["rain"].peak > 1.0
        assert PRESETS["snow"].peak > 3.0


class TestOverlay:
    def test_wind_raises_wind_and_gusts_only(self) -> None:
        fc = flat_forecast(value=5.0)
        out = storm("wind").apply(fc, (-100.0, 35.0))
        peak_i = 12
        assert out.wind_mph[peak_i] == pytest.approx(62.0)
        assert out.gust_mph[peak_i] == pytest.approx(62.0 * scenario.GUST_FACTOR)
        assert out.rain_in_hr == fc.rain_in_hr
        assert out.snow_in_hr == fc.snow_in_hr
        assert out.wind_mph[0] == 5.0  # 12 h before the peak: real value kept

    def test_never_lowers_real_weather(self) -> None:
        fc = flat_forecast(value=80.0)
        assert storm("wind").apply(fc, (-100.0, 35.0)).wind_mph == fc.wind_mph

    def test_unknown_stays_unknown(self) -> None:
        fc = flat_forecast(value=None)
        assert storm("snow").apply(fc, (-100.0, 35.0)).snow_in_hr == fc.snow_in_hr

    def test_accumulations_use_mid_bucket(self) -> None:
        out = storm("rain").apply(flat_forecast(), (-100.0, 35.0))
        # The buckets ending at the peak and one hour later straddle it symmetrically.
        assert out.rain_in_hr[12] == pytest.approx(out.rain_in_hr[13], abs=1e-4)
        assert out.rain_in_hr[12] < PRESETS["rain"].peak

    def test_apply_storm_none_is_identity(self) -> None:
        forecasts = {(-100.0, 35.0): flat_forecast()}
        assert apply_storm(None, forecasts) is forecasts

    def test_place_storm(self) -> None:
        s = place_storm("snow", (-97.0, 36.0), PEAK, trip_km=800)
        assert (s.lon, s.lat, s.peak_time, s.radius_km) == (-97.0, 36.0, PEAK, 96.0)
        assert s.as_dict()["label"] == "Blizzard"
        assert s.as_dict()["peak_time"] == "2030-01-01T12:00:00Z"
        with pytest.raises(ValueError, match="unknown scenario"):
            place_storm("tornado", (0, 0), PEAK, 100)


class TestPlannerScenario:
    @respx.mock
    @pytest.mark.parametrize("kind", ["wind", "rain", "snow"])
    def test_storm_on_fastest_route_changes_the_recommendation(
        self, kind: str, departure: datetime, day_start: datetime
    ) -> None:
        respx.get(url__startswith=OSRM).mock(side_effect=osrm_handler())
        mock_weather(day_start)  # calm everywhere
        calm = planner.plan_trip(request(departure))
        assert calm.storm is None
        assert calm.analyses[0].recommendation.route_id == "A"  # all Low → fastest

        req = planner.TripRequest(**{**request(departure).__dict__, "scenario": kind})
        plan = planner.plan_trip(req)
        assert plan.storm is not None
        assert plan.storm.kind == kind
        assert plan.warnings[0].startswith("Simulated weather")
        ten = plan.analyses[0]
        a = next(r for r in ten.routes if r.route.id == "A")
        # The cell sits on route A's midpoint when the truck gets there.
        assert a.score.max_level == RiskLevel.NO_TRAVEL
        assert ten.recommendation.route_id != "A"

    @respx.mock
    def test_heatmap_shows_the_same_storm(self, departure: datetime, day_start: datetime) -> None:
        mock_weather(day_start, hours=24 * 4)
        s = Storm("wind", -97.5, 35.0, departure + timedelta(hours=3), 80.0)
        hm = planner.build_heatmap([through(ORIGIN, DEST)], departure, 20_000, storm=s)
        assert hm.storm is s
        peak_row = hm.cells[3]
        assert max(c.level or 0 for c in peak_row) == RiskLevel.NO_TRAVEL
        assert max(c.level or 0 for c in hm.cells[30]) == RiskLevel.LOW  # long gone


@pytest.fixture
def api() -> Client:
    return Client()


class TestScenarioApi:
    def _plan(self, api: Client, departure: datetime, **extra: Any) -> Any:
        body = {
            "origin": {"lon": ORIGIN[0], "lat": ORIGIN[1]},
            "destination": {"lon": DEST[0], "lat": DEST[1]},
            "departure": departure.isoformat(),
            "load_weight_lb": 34_000,
            **extra,
        }
        return api.post("/api/routes/plan", data=body, content_type="application/json")

    @respx.mock
    def test_plan_and_heatmap_round_trip(
        self, api: Client, departure: datetime, day_start: datetime
    ) -> None:
        respx.get(url__startswith=OSRM).mock(side_effect=osrm_handler())
        mock_weather(day_start, hours=24 * 4)
        res = self._plan(api, departure, scenario="wind")
        assert res.status_code == 200, res.content
        data = res.json()
        assert data["scenario"]["kind"] == "wind"
        assert data["scenario"]["label"] == "High-wind front"
        assert data["warnings"][0].startswith("Simulated weather")

        heat = api.post(
            "/api/heatmap",
            data={
                "lines": data["corridor"],
                "departure": data["request"]["departure"],
                "load_weight_lb": 34_000,
                "scenario": data["scenario"],
            },
            content_type="application/json",
        )
        assert heat.status_code == 200, heat.content
        hm = heat.json()
        assert hm["scenario"]["kind"] == "wind"
        assert max(max(v for v in row if v is not None) for row in hm["wind_mph"]) > 55

    @respx.mock
    def test_real_weather_is_the_default(
        self, api: Client, departure: datetime, day_start: datetime
    ) -> None:
        respx.get(url__startswith=OSRM).mock(side_effect=osrm_handler())
        mock_weather(day_start)
        data = self._plan(api, departure).json()
        assert data["scenario"] is None
        assert not any(w.startswith("Simulated") for w in data["warnings"])

    def test_rejects_unknown_scenario(self, api: Client, departure: datetime) -> None:
        res = self._plan(api, departure, scenario="tornado")
        assert res.status_code == 400
        assert "scenario" in res.json()

    def test_heatmap_rejects_oversized_storm(self, api: Client, departure: datetime) -> None:
        res = api.post(
            "/api/heatmap",
            data={
                "lines": [[[-100, 35], [-99, 35]]],
                "departure": departure.isoformat(),
                "load_weight_lb": 1,
                "scenario": {
                    "kind": "wind",
                    "lon": -100,
                    "lat": 35,
                    "peak_time": departure.isoformat(),
                    "radius_km": 5000,
                },
            },
            content_type="application/json",
        )
        assert res.status_code == 400
        assert "scenario" in res.json()
