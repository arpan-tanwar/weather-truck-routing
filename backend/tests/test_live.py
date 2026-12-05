"""Opt-in checks against the real third-party services: ``uv run pytest -m live``.

They verify the integration end-to-end and cross-check a checkpoint's weather
against an independent, direct Open-Meteo request.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest
from django.test import Client

from routing.domain.lattice import UNIT_DEG, Lattice

pytestmark = pytest.mark.live

DALLAS = {"label": "Dallas, TX", "lat": 32.7767, "lon": -96.797}
DENVER = {"label": "Denver, CO", "lat": 39.7392, "lon": -104.9903}


@pytest.fixture(autouse=True)
def _real_services(settings: Any) -> None:
    settings.OSRM_BASE_URL = "https://router.project-osrm.org"
    settings.OPEN_METEO_BASE_URL = "https://api.open-meteo.com"
    settings.PHOTON_BASE_URL = "https://photon.komoot.io"
    settings.NOMINATIM_BASE_URL = "https://nominatim.openstreetmap.org"
    settings.HTTP_RETRY_BASE_DELAY_S = 0.5


def test_dallas_to_denver_plan_is_plausible() -> None:
    departure = (datetime.now(UTC) + timedelta(hours=1)).replace(minute=0, second=0)
    res = Client().post(
        "/api/routes/plan",
        data={
            "origin": DALLAS,
            "destination": DENVER,
            "departure": departure.isoformat(),
            "load_weight_lb": 35_000,
        },
        content_type="application/json",
    )
    assert res.status_code == 200, res.content
    plan = res.json()
    assert len(plan["routes"]) == 3
    for route in plan["routes"]:
        assert 700 < route["distance_mi"] < 1100  # Dallas→Denver by road ≈ 790 mi
        assert 11 * 3600 < route["duration_s"] < 20 * 3600

    analysis = plan["analyses"]["25"]
    assert analysis["recommendation"]["route_id"] in {r["id"] for r in plan["routes"]}
    cps = analysis["routes"]["A"]["checkpoints"]
    etas = [c["eta"] for c in cps]
    assert etas == sorted(etas)

    # Cross-check a mid-route checkpoint against a direct Open-Meteo call.
    cp = cps[len(cps) // 2]
    grid = plan["weather_grid"]
    lattice = Lattice(round(grid["lon_step"] / UNIT_DEG), round(grid["lat_step"] / UNIT_DEG))
    node = lattice.snap((cp["lon"], cp["lat"]))
    assert cp["timezone"] in {"America/Chicago", "America/Denver"}
    direct = httpx.get(
        "https://api.open-meteo.com/v1/forecast",
        params={
            "latitude": node[1],
            "longitude": node[0],
            "hourly": "wind_speed_10m,rain,showers,snowfall",
            "wind_speed_unit": "mph",
            "precipitation_unit": "inch",  # Open-Meteo's own conversion, independent of ours
            "timezone": "GMT",
            "timeformat": "unixtime",
            "forecast_days": 4,
        },
        timeout=20,
    ).json()
    valid = int(datetime.fromisoformat(cp["weather"]["valid_time"]).timestamp())
    idx = direct["hourly"]["time"].index(valid)
    assert cp["weather"]["wind_mph"] == pytest.approx(
        direct["hourly"]["wind_speed_10m"][idx], abs=0.15
    )


def test_heatmap_live() -> None:
    departure = (datetime.now(UTC) + timedelta(hours=1)).replace(minute=0, second=0)
    res = Client().post(
        "/api/heatmap",
        data={
            "lines": [[[DALLAS["lon"], DALLAS["lat"]], [DENVER["lon"], DENVER["lat"]]]],
            "departure": departure.isoformat(),
            "load_weight_lb": 35_000,
        },
        content_type="application/json",
    )
    assert res.status_code == 200, res.content
    data = res.json()
    assert len(data["times"]) == 49
    assert len(data["points"]) > 50
    winds = [w for row in data["wind_mph"] for w in row if w is not None]
    assert winds
    assert 0 <= min(winds) <= max(winds) < 120


def test_geocode_live() -> None:
    res = Client().get("/api/geocode", {"q": "Denver"})
    assert res.status_code == 200
    top = res.json()["results"][0]
    assert top["lat"] == pytest.approx(39.74, abs=0.5)
