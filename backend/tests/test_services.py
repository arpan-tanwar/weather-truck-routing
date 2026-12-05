from __future__ import annotations

from datetime import UTC, date, datetime
from typing import Any

import httpx
import pytest
import respx

from routing.services import geocoding, osrm, weather
from routing.services.http import ExternalServiceError, get_json

from .conftest import (
    NOMINATIM,
    OPEN_METEO,
    OSRM,
    PHOTON,
    hourly_payload,
    osrm_response,
    osrm_route_json,
    straight_line,
    weather_side_effect,
)

URL = "https://svc.test/x"


class TestGetJson:
    @respx.mock
    def test_retries_rate_limit_then_succeeds(self) -> None:
        route = respx.get(URL).mock(
            side_effect=[
                httpx.Response(429, headers={"Retry-After": "0"}),
                httpx.Response(503),
                httpx.Response(200, json={"ok": True}),
            ]
        )
        assert get_json("svc", URL) == {"ok": True}
        assert route.call_count == 3

    @respx.mock
    def test_gives_up_after_retries(self) -> None:
        route = respx.get(URL).mock(return_value=httpx.Response(502))
        with pytest.raises(ExternalServiceError, match="HTTP 502") as exc:
            get_json("svc", URL)
        assert exc.value.status == 502
        assert route.call_count == 3  # 1 + HTTP_RETRIES (2)

    @respx.mock
    def test_rate_limit_message(self) -> None:
        respx.get(URL).mock(return_value=httpx.Response(429))
        with pytest.raises(ExternalServiceError, match="rate limited"):
            get_json("svc", URL)

    @respx.mock
    def test_rate_limit_reason_is_surfaced(self) -> None:
        respx.get(URL).mock(
            return_value=httpx.Response(
                429, json={"error": True, "reason": "Hourly API request limit exceeded."}
            )
        )
        with pytest.raises(ExternalServiceError, match="Hourly API request limit exceeded"):
            get_json("svc", URL)

    @respx.mock
    @pytest.mark.parametrize("limit", ["Hourly", "Daily"])
    def test_exhausted_quota_is_not_retried(self, limit: str) -> None:
        reason = f"{limit} API request limit exceeded. Please try again later."
        route = respx.get(URL).mock(
            return_value=httpx.Response(429, json={"error": True, "reason": reason})
        )
        with pytest.raises(ExternalServiceError, match=f"{limit} API request limit"):
            get_json("svc", URL)
        assert route.call_count == 1

    @respx.mock
    def test_minutely_limit_fails_fast_with_a_retry_time(self) -> None:
        """Sleeping through retries cannot outlast a per-minute quota; say when instead."""
        reason = "Minutely API request limit exceeded. Please try again in one minute."
        route = respx.get(URL).mock(
            side_effect=[
                httpx.Response(429, json={"error": True, "reason": reason}),
                httpx.Response(200, json={"ok": True}),
            ]
        )
        with pytest.raises(ExternalServiceError, match="Minutely API request limit") as exc:
            get_json("svc", URL)
        assert exc.value.retry_after_s == 60
        assert route.call_count == 1

    @respx.mock
    def test_minutely_limit_uses_a_long_retry_after(self) -> None:
        reason = "Minutely API request limit exceeded."
        respx.get(URL).mock(
            return_value=httpx.Response(
                429, headers={"Retry-After": "42"}, json={"error": True, "reason": reason}
            )
        )
        with pytest.raises(ExternalServiceError) as exc:
            get_json("svc", URL)
        assert exc.value.retry_after_s == 42

    @respx.mock
    def test_minutely_limit_with_a_short_retry_after_is_retried(self) -> None:
        reason = "Minutely API request limit exceeded."
        route = respx.get(URL).mock(
            side_effect=[
                httpx.Response(
                    429, headers={"Retry-After": "1"}, json={"error": True, "reason": reason}
                ),
                httpx.Response(200, json={"ok": True}),
            ]
        )
        assert get_json("svc", URL) == {"ok": True}
        assert route.call_count == 2

    @respx.mock
    def test_timeouts_are_retried(self) -> None:
        route = respx.get(URL).mock(
            side_effect=[httpx.ReadTimeout("slow"), httpx.Response(200, json=[1])]
        )
        assert get_json("svc", URL) == [1]
        assert route.call_count == 2

    @respx.mock
    def test_network_error_after_retries(self) -> None:
        respx.get(URL).mock(side_effect=httpx.ConnectError("down"))
        with pytest.raises(ExternalServiceError, match="network error"):
            get_json("svc", URL)

    @respx.mock
    def test_client_errors_are_not_retried(self) -> None:
        route = respx.get(URL).mock(return_value=httpx.Response(404))
        with pytest.raises(ExternalServiceError, match="HTTP 404"):
            get_json("svc", URL)
        assert route.call_count == 1

    @respx.mock
    def test_invalid_json(self) -> None:
        respx.get(URL).mock(return_value=httpx.Response(200, text="<html>"))
        with pytest.raises(ExternalServiceError, match="invalid JSON"):
            get_json("svc", URL)

    @respx.mock
    def test_sends_descriptive_user_agent(self, settings: Any) -> None:
        route = respx.get(URL).mock(return_value=httpx.Response(200, json={}))
        get_json("svc", URL)
        assert route.calls[0].request.headers["User-Agent"] == settings.HTTP_USER_AGENT


class TestOsrm:
    @respx.mock
    def test_parses_routes_and_concatenates_legs(self) -> None:
        coords = straight_line(end_lon=-99)
        respx.get(url__startswith=OSRM).mock(
            return_value=httpx.Response(
                200, json=osrm_response(osrm_route_json(coords, legs=2, summary="I 40, US 54"))
            )
        )
        routes = osrm.fetch_routes([(-100, 35), (-99, 35)], alternatives=True)
        assert len(routes) == 1
        r = routes[0]
        assert r.coords == coords
        assert len(r.segment_durations_s) == len(coords) - 1
        assert r.summary == "I 40, US 54"
        assert r.source == "primary"

    @respx.mock
    def test_requests_full_geometry_with_annotations(self) -> None:
        route = respx.get(url__startswith=OSRM).mock(
            return_value=httpx.Response(200, json=osrm_response(osrm_route_json(straight_line())))
        )
        osrm.fetch_routes([(-100, 35), (-95, 35)], alternatives=True)
        params = route.calls[0].request.url.params
        assert params["alternatives"] == "3"
        assert params["overview"] == "full"
        assert params["geometries"] == "polyline6"
        assert "duration" in params["annotations"]
        assert "/route/v1/driving/-100,35;-95,35" in str(route.calls[0].request.url)

    @respx.mock
    def test_alternatives_and_via_sources(self) -> None:
        a, b = straight_line(), straight_line(start=(-100, 35.5))
        respx.get(url__startswith=OSRM).mock(
            return_value=httpx.Response(
                200, json=osrm_response(osrm_route_json(a), osrm_route_json(b))
            )
        )
        routes = osrm.fetch_routes([(-100, 35), (-95, 35)], alternatives=True)
        assert [r.source for r in routes] == ["primary", "alternative"]
        via = osrm.fetch_routes([(-100, 35), (-97, 36), (-95, 35)], alternatives=False)
        assert via[0].source == "via"
        assert via[0].via == (-97, 36)

    @respx.mock
    def test_responses_are_cached(self) -> None:
        route = respx.get(url__startswith=OSRM).mock(
            return_value=httpx.Response(200, json=osrm_response(osrm_route_json(straight_line())))
        )
        osrm.fetch_routes([(-100, 35), (-95, 35)], alternatives=True)
        osrm.fetch_routes([(-100, 35), (-95, 35)], alternatives=True)
        assert route.call_count == 1

    @respx.mock
    @pytest.mark.parametrize("code", ["NoRoute", "NoSegment", "NoMatch"])
    def test_no_route_codes_are_explained_in_our_words(self, code: str) -> None:
        respx.get(url__startswith=OSRM).mock(
            return_value=httpx.Response(
                400, json={"code": code, "message": "Impossible route between points"}
            )
        )
        with pytest.raises(osrm.NoRouteError) as info:
            osrm.fetch_routes([(0, 0), (1, 1)], alternatives=True)
        assert str(info.value).startswith(osrm.NO_ROAD_ROUTE)
        assert "Impossible" not in str(info.value)

    @respx.mock
    @pytest.mark.parametrize("code", sorted(osrm.REQUEST_ERROR_CODES))
    def test_request_error_codes(self, code: str) -> None:
        respx.get(url__startswith=OSRM).mock(
            return_value=httpx.Response(400, json={"code": code, "message": "raw text"})
        )
        with pytest.raises(osrm.RoutingRequestError) as info:
            osrm.fetch_routes([(0, 0), (1, 1)], alternatives=True)
        assert info.value.code == code
        assert "raw text" not in str(info.value)

    @respx.mock
    def test_unknown_code(self) -> None:
        respx.get(url__startswith=OSRM).mock(
            return_value=httpx.Response(400, json={"code": "Surprise", "message": "raw"})
        )
        with pytest.raises(ExternalServiceError, match="unexpected response code 'Surprise'"):
            osrm.fetch_routes([(0, 0), (1, 1)], alternatives=True)

    @respx.mock
    def test_ok_without_routes_is_no_route(self) -> None:
        respx.get(url__startswith=OSRM).mock(
            return_value=httpx.Response(200, json={"code": "Ok", "routes": []})
        )
        with pytest.raises(osrm.NoRouteError):
            osrm.fetch_routes([(0, 0), (1, 1)], alternatives=True)

    @respx.mock
    def test_endpoint_snapped_far_away_is_no_route(self) -> None:
        """New York → London: OSRM 'succeeds' by moving the origin to Lisbon (5,535 km)."""
        respx.get(url__startswith=OSRM).mock(
            return_value=httpx.Response(
                200,
                json=osrm_response(osrm_route_json(straight_line()), snap_m=(5_534_803.2, 0.7)),
            )
        )
        with pytest.raises(osrm.NoRouteError) as info:
            osrm.fetch_routes([(-74.0, 40.7), (-0.13, 51.5)], alternatives=True)
        assert str(info.value).startswith("No drivable road route found between these places.")
        assert "origin is 5,535 km" in str(info.value)

    @respx.mock
    @pytest.mark.parametrize(("snaps", "ok"), [((4_999.0, 10.0), True), ((10.0, 5_001.0), False)])
    def test_snap_threshold(self, snaps: tuple[float, float], ok: bool) -> None:
        respx.get(url__startswith=OSRM).mock(
            return_value=httpx.Response(
                200, json=osrm_response(osrm_route_json(straight_line()), snap_m=snaps)
            )
        )
        if ok:
            assert osrm.fetch_routes([(-100, 35), (-95, 35)], alternatives=True)
        else:
            with pytest.raises(osrm.NoRouteError, match="destination is 5 km"):
                osrm.fetch_routes([(-100, 35), (-95, 35)], alternatives=True)

    @respx.mock
    def test_via_point_snap_distance_is_ignored(self) -> None:
        """A via point is only a steering hint; it may sit far from any road."""
        respx.get(url__startswith=OSRM).mock(
            return_value=httpx.Response(
                200,
                json=osrm_response(osrm_route_json(straight_line()), snap_m=(1.0, 40_000.0, 1.0)),
            )
        )
        assert osrm.fetch_routes([(-100, 35), (-97, 36), (-95, 35)], alternatives=False)

    def test_ferry_steps_are_detected(self) -> None:
        coords = straight_line(end_lon=-99)
        assert osrm.parse_route(osrm_route_json(coords, ferry=True), "primary").uses_ferry
        assert not osrm.parse_route(osrm_route_json(coords), "primary").uses_ferry

    def test_annotation_mismatch_falls_back_to_proportional_durations(self) -> None:
        coords = straight_line(end_lon=-99)
        raw = osrm_route_json(coords)
        raw["legs"][0]["annotation"] = {}
        raw["duration"] = 3600.0
        cand = osrm.parse_route(raw, "primary")
        assert sum(cand.segment_durations_s) == pytest.approx(3600)
        assert len(cand.segment_durations_s) == len(coords) - 1


class TestWeather:
    def test_parse_converts_units_and_adds_showers(self) -> None:
        start = datetime(2030, 1, 1, tzinfo=UTC)
        payload = hourly_payload(
            start, 3, wind_mph=30.0, rain_mm=2.0, showers_mm=0.54, snow_cm=2.54
        )
        fc = weather.parse_location(payload)
        assert fc.wind_mph[0] == 30.0
        assert fc.rain_in_hr[0] == pytest.approx(0.1)  # (2.0 + 0.54) mm
        assert fc.snow_in_hr[0] == pytest.approx(1.0)  # 2.54 cm
        assert fc.times[1] - fc.times[0] == 3600

    def test_parse_handles_nulls(self) -> None:
        payload = {
            "hourly": {
                "time": [0, 3600],
                "wind_speed_10m": [5.0, None],
                "rain": [None, 1.0],
                "showers": [None, None],
                "snowfall": [None, 0.0],
            }
        }
        fc = weather.parse_location(payload)
        assert fc.rain_in_hr == [None, pytest.approx(1 / 25.4, abs=1e-4)]
        assert fc.snow_in_hr == [None, 0.0]
        assert fc.wind_mph == [5.0, None]
        assert fc.temp_f == [None, None]

    def test_parse_reads_the_location_time_zone(self) -> None:
        payload = hourly_payload(datetime(2030, 1, 1, tzinfo=UTC), 2)
        assert weather.parse_location(payload).timezone == "America/Chicago"
        del payload["timezone"]
        assert weather.parse_location(payload).timezone is None

    @respx.mock
    def test_one_cache_entry_serves_any_window_it_covers(self) -> None:
        """The heatmap's 4 days reuse a plan's 6-day fetch; a longer window refetches."""
        start = datetime(2030, 1, 1, tzinfo=UTC)
        calls: list[Any] = []
        respx.get(f"{OPEN_METEO}/v1/forecast").mock(
            side_effect=weather_side_effect(start, 24 * 6, calls=calls)
        )
        point = [(-100.0, 35.0)]
        weather.fetch_forecasts(point, date(2030, 1, 1), date(2030, 1, 6))
        weather.fetch_forecasts(point, date(2030, 1, 1), date(2030, 1, 4))
        weather.fetch_forecasts(point, date(2030, 1, 2), date(2030, 1, 5))
        assert len(calls) == 1
        weather.fetch_forecasts(point, date(2030, 1, 1), date(2030, 1, 8))
        assert len(calls) == 2
        assert calls[-1].url.params["end_date"] == "2030-01-08"

    @respx.mock
    def test_api_key_is_sent_when_configured(self, settings: Any) -> None:
        settings.OPEN_METEO_API_KEY = "secret"
        start = datetime(2030, 1, 1, tzinfo=UTC)
        calls: list[Any] = []
        respx.get(f"{OPEN_METEO}/v1/forecast").mock(
            side_effect=weather_side_effect(start, 24, calls=calls)
        )
        weather.fetch_forecasts([(-100.0, 35.0)], date(2030, 1, 1), date(2030, 1, 1))
        assert calls[0].url.params["apikey"] == "secret"

    @respx.mock
    def test_batches_and_caches(self) -> None:
        start = datetime(2030, 1, 1, tzinfo=UTC)
        calls: list[Any] = []
        respx.get(f"{OPEN_METEO}/v1/forecast").mock(
            side_effect=weather_side_effect(start, 24, calls=calls)
        )
        points = [(round(-100 + i * 0.05, 4), 35.0) for i in range(250)]
        out = weather.fetch_forecasts(points, date(2030, 1, 1), date(2030, 1, 1))
        assert len(out) == 250
        assert len(calls) == 3  # 100 + 100 + 50
        params = calls[0].url.params
        assert params["wind_speed_unit"] == "mph"
        assert params["timeformat"] == "unixtime"
        # Each location's own zone (for local ETAs); timestamps stay Unix UTC.
        assert params["timezone"] == "auto"
        assert "showers" in params["hourly"]
        assert "snowfall" in params["hourly"]
        assert "precipitation_unit" not in params  # metric, converted by us
        # Second call: all cached.
        weather.fetch_forecasts(points, date(2030, 1, 1), date(2030, 1, 1))
        assert len(calls) == 3
        # Partially new points → only the new ones are requested.
        weather.fetch_forecasts([*points[:5], (-80.0, 30.0)], date(2030, 1, 1), date(2030, 1, 1))
        assert len(calls) == 4
        assert calls[-1].url.params["latitude"] == "30.0000"

    @respx.mock
    def test_single_location_dict_response(self) -> None:
        start = datetime(2030, 1, 1, tzinfo=UTC)
        respx.get(f"{OPEN_METEO}/v1/forecast").mock(side_effect=weather_side_effect(start, 24))
        out = weather.fetch_forecasts([(-100.0, 35.0)], date(2030, 1, 1), date(2030, 1, 1))
        assert list(out) == [(-100.0, 35.0)]

    @respx.mock
    def test_location_count_mismatch(self) -> None:
        respx.get(f"{OPEN_METEO}/v1/forecast").mock(return_value=httpx.Response(200, json=[]))
        with pytest.raises(ExternalServiceError, match="unexpected number"):
            weather.fetch_forecasts([(-100.0, 35.0), (-99, 35)], date(2030, 1, 1), date(2030, 1, 1))

    @respx.mock
    def test_api_error(self) -> None:
        respx.get(f"{OPEN_METEO}/v1/forecast").mock(
            return_value=httpx.Response(200, json={"error": True, "reason": "bad date"})
        )
        with pytest.raises(ExternalServiceError, match="bad date"):
            weather.fetch_forecasts([(-100.0, 35.0)], date(2030, 1, 1), date(2030, 1, 1))

    def test_no_points(self) -> None:
        assert weather.fetch_forecasts([], date(2030, 1, 1), date(2030, 1, 1)) == {}

    @respx.mock
    def test_successful_batches_are_cached_when_another_fails(self) -> None:
        start = datetime(2030, 1, 1, tzinfo=UTC)
        ok = weather_side_effect(start, 24)
        failed_once: list[bool] = []

        def flaky(request: httpx.Request) -> httpx.Response:
            # The batch containing the westmost point fails the first time.
            if request.url.params["longitude"].startswith("-100.0000") and not failed_once:
                failed_once.append(True)
                return httpx.Response(400)
            return ok(request)

        route = respx.get(f"{OPEN_METEO}/v1/forecast").mock(side_effect=flaky)
        points = [(round(-100 + i * 0.05, 4), 35.0) for i in range(150)]
        day = date(2030, 1, 1)
        with pytest.raises(ExternalServiceError):
            weather.fetch_forecasts(points, day, day)
        assert route.call_count == 2
        out = weather.fetch_forecasts(points, day, day)
        assert len(out) == 150
        assert route.call_count == 3  # only the failed batch is asked again
        assert out.stale_points == 0

    @respx.mock
    def test_stale_copies_are_served_when_open_meteo_fails(self, monkeypatch: Any) -> None:
        start = datetime(2030, 1, 1, tzinfo=UTC)
        route = respx.get(f"{OPEN_METEO}/v1/forecast").mock(
            side_effect=weather_side_effect(start, 24)
        )
        points = [(-100.0, 35.0), (-99.0, 35.0)]
        day = date(2030, 1, 1)
        clock = [1_000_000.0]
        monkeypatch.setattr(weather.time, "time", lambda: clock[0])
        first = weather.fetch_forecasts(points, day, day)

        # Fresh for an hour: no new request.
        clock[0] += weather.FORECAST_FRESH_S - 1
        weather.fetch_forecasts(points, day, day)
        assert route.call_count == 1

        # Past an hour the copy is refreshed; when that fails, it is served stale.
        clock[0] += 2
        reason = "Hourly API request limit exceeded. Please try again in the next hour."
        route.mock(side_effect=None, return_value=httpx.Response(429, json={"reason": reason}))
        out = weather.fetch_forecasts(points, day, day)
        assert route.call_count == 2
        assert out.stale_points == 2
        assert out[(-100.0, 35.0)] == first[(-100.0, 35.0)]

        # A point never fetched before cannot be served stale: the error surfaces.
        with pytest.raises(ExternalServiceError, match="Hourly API request limit"):
            weather.fetch_forecasts([*points, (-98.0, 35.0)], day, day)


PHOTON_BODY = {
    "features": [
        {
            "geometry": {"coordinates": [-96.79, 32.77]},
            "properties": {"name": "Dallas", "state": "Texas", "country": "United States"},
        },
        {
            "geometry": {"coordinates": [-96.79, 32.77]},
            "properties": {"name": "Dallas", "state": "Texas", "country": "United States"},
        },
        {
            "geometry": {"coordinates": [-96.8, 32.78]},
            "properties": {
                "housenumber": "100",
                "street": "Main St",
                "city": "Dallas",
                "state": "Texas",
            },
        },
        {"geometry": {}, "properties": {"name": "Broken"}},
    ]
}


class TestGeocoding:
    @respx.mock
    def test_photon_results_are_labelled_and_deduped(self) -> None:
        respx.get(f"{PHOTON}/api/").mock(return_value=httpx.Response(200, json=PHOTON_BODY))
        results = geocoding.search("dallas")
        assert [r["label"] for r in results] == [
            "Dallas, Texas, United States",
            "100 Main St, Dallas, Texas",
        ]
        assert results[0]["lat"] == 32.77
        assert results[0]["lon"] == -96.79

    @respx.mock
    def test_falls_back_to_nominatim(self) -> None:
        respx.get(f"{PHOTON}/api/").mock(return_value=httpx.Response(503))
        respx.get(f"{NOMINATIM}/search").mock(
            return_value=httpx.Response(
                200,
                json=[
                    {
                        "display_name": "Denver, Colorado, United States",
                        "name": "Denver",
                        "lat": "39.74",
                        "lon": "-104.99",
                    }
                ],
            )
        )
        results = geocoding.search("denver")
        assert results[0]["name"] == "Denver"
        assert results[0]["lat"] == 39.74

    @respx.mock
    def test_search_is_limited_to_north_america(self) -> None:
        route = respx.get(f"{PHOTON}/api/").mock(
            return_value=httpx.Response(
                200,
                json={
                    "features": [
                        {
                            "geometry": {"coordinates": [-0.13, 51.51]},
                            "properties": {"name": "London", "country": "United Kingdom"},
                        },
                        {
                            "geometry": {"coordinates": [-81.25, 42.98]},
                            "properties": {"name": "London", "state": "Ontario"},
                        },
                    ]
                },
            )
        )
        results = geocoding.search("London")
        assert [r["label"] for r in results] == ["London, Ontario"]
        assert route.calls[0].request.url.params["bbox"] == "-170.0,14.0,-50.0,72.0"

    @respx.mock
    def test_nominatim_fallback_is_limited_to_north_america(self) -> None:
        respx.get(f"{PHOTON}/api/").mock(return_value=httpx.Response(503))
        route = respx.get(f"{NOMINATIM}/search").mock(return_value=httpx.Response(200, json=[]))
        assert geocoding.search("London") == []
        assert route.calls[0].request.url.params["countrycodes"] == "us,ca,mx"

    @respx.mock
    def test_cached(self) -> None:
        route = respx.get(f"{PHOTON}/api/").mock(return_value=httpx.Response(200, json=PHOTON_BODY))
        geocoding.search("Dallas")
        geocoding.search("  dallas ")
        assert route.call_count == 1


LONDON_UK = {
    "geometry": {"coordinates": [-0.13, 51.51]},
    "properties": {"name": "London", "state": "England", "country": "United Kingdom"},
}
KINGDOM_HALL_OK = {
    "geometry": {"coordinates": [-97.97, 35.53]},
    "properties": {"name": "Kingdom Hall", "state": "Oklahoma", "country": "United States"},
}


LONDON_ON = {
    "geometry": {"coordinates": [-81.25, 42.98]},
    "properties": {"name": "London", "state": "Ontario", "country": "Canada"},
}
DALLAS_TX = {
    "geometry": {"coordinates": [-96.79, 32.77]},
    "properties": {"name": "Dallas", "state": "Texas", "country": "United States"},
}


def photon_by_area(north_america: list[Any], world: list[Any]) -> Any:
    """Photon answering the North America search (bbox) and the worldwide one differently."""

    def handler(request: httpx.Request) -> httpx.Response:
        features = north_america if "bbox" in request.url.params else world
        return httpx.Response(200, json={"features": features})

    return handler


class TestResolve:
    @respx.mock
    def test_typed_place_abroad_is_rejected_not_swapped_for_a_local_near_miss(self) -> None:
        respx.get(f"{PHOTON}/api/").mock(side_effect=photon_by_area([KINGDOM_HALL_OK], [LONDON_UK]))
        with pytest.raises(geocoding.OutsideNorthAmerica) as info:
            geocoding.resolve("London, United Kingdom")
        assert info.value.place["label"] == "London, England, United Kingdom"

    @respx.mock
    def test_country_named_abroad_is_rejected_even_with_a_namesake_here(self) -> None:
        respx.get(f"{PHOTON}/api/").mock(side_effect=photon_by_area([LONDON_ON], [LONDON_UK]))
        with pytest.raises(geocoding.OutsideNorthAmerica):
            geocoding.resolve("London, United Kingdom")

    @respx.mock
    def test_bare_name_takes_the_first_north_american_suggestion(self) -> None:
        """'London' typed: London, Ontario, the first suggestion, not London, UK."""
        route = respx.get(f"{PHOTON}/api/").mock(
            side_effect=photon_by_area([LONDON_ON], [LONDON_UK])
        )
        place = geocoding.resolve("London")
        assert place is not None
        assert place["label"] == "London, Ontario, Canada"
        assert route.call_count == 1  # the suggestions search only

    @respx.mock
    def test_qualifier_found_in_the_suggestion(self) -> None:
        respx.get(f"{PHOTON}/api/").mock(side_effect=photon_by_area([LONDON_ON], [LONDON_UK]))
        place = geocoding.resolve("london, ontario")
        assert place is not None
        assert place["label"] == "London, Ontario, Canada"

    @respx.mock
    def test_abbreviated_state_keeps_the_north_american_match(self) -> None:
        respx.get(f"{PHOTON}/api/").mock(side_effect=photon_by_area([DALLAS_TX], [DALLAS_TX]))
        place = geocoding.resolve("Dallas, TX")
        assert place is not None
        assert place["label"] == "Dallas, Texas, United States"

    @respx.mock
    def test_no_namesake_here_and_abroad_is_rejected(self) -> None:
        tokyo = {
            "geometry": {"coordinates": [139.7, 35.7]},
            "properties": {"name": "Tokyo", "country": "Japan"},
        }
        cafe = {
            "geometry": {"coordinates": [-96.8, 32.8]},
            "properties": {"name": "Tokyo Cafe", "city": "Dallas"},
        }
        respx.get(f"{PHOTON}/api/").mock(side_effect=photon_by_area([cafe], [tokyo]))
        with pytest.raises(geocoding.OutsideNorthAmerica):
            geocoding.resolve("Tokyo")

    @respx.mock
    def test_address_uses_the_world_match_when_in_north_america(self) -> None:
        respx.get(f"{PHOTON}/api/").mock(return_value=httpx.Response(200, json=PHOTON_BODY))
        place = geocoding.resolve("100 Main St, Dallas")
        assert place is not None
        assert place["label"] == "100 Main St, Dallas, Texas"

    @respx.mock
    def test_falls_back_to_the_north_america_search_when_photon_is_down(self) -> None:
        respx.get(f"{PHOTON}/api/").mock(return_value=httpx.Response(503))
        respx.get(f"{NOMINATIM}/search").mock(
            return_value=httpx.Response(
                200,
                json=[{"display_name": "Denver, Colorado", "lat": "39.74", "lon": "-104.99"}],
            )
        )
        place = geocoding.resolve("Denver")
        assert place is not None
        assert place["lat"] == 39.74

    @respx.mock
    def test_nothing_found(self) -> None:
        respx.get(f"{PHOTON}/api/").mock(return_value=httpx.Response(200, json={"features": []}))
        assert geocoding.resolve("Nowhereville") is None
