from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from routing.domain.forecast import HourlyForecast, sample_at, sample_hour_index

T0 = datetime(2030, 1, 1, 0, 0, tzinfo=UTC)


def forecast(hours: int = 6) -> HourlyForecast:
    base = int(T0.timestamp())
    return HourlyForecast(
        times=[base + 3600 * i for i in range(hours)],
        wind_mph=[float(10 * i) for i in range(hours)],  # 0,10,20,...
        gust_mph=[float(10 * i + 5) for i in range(hours)],
        rain_in_hr=[0.01 * i for i in range(hours)],  # bucket (T-1h, T]
        snow_in_hr=[0.1 * i for i in range(hours)],
        temp_f=[30.0] * hours,
    )


@pytest.mark.parametrize(
    ("offset_min", "wind_hour", "precip_hour"),
    [
        (0, 0, 0),  # exactly on the hour: instantaneous = that hour, bucket ending then
        (10, 0, 1),  # 00:10 → nearest 00:00; precip falls in (00:00, 01:00] stamped 01:00
        (29, 0, 1),
        (30, 1, 1),  # half past rounds up to the later hour
        (59, 1, 1),
        (60, 1, 1),
        (61, 1, 2),
        (150, 3, 3),
    ],
)
def test_hour_selection(offset_min: int, wind_hour: int, precip_hour: int) -> None:
    s = sample_at(forecast(), T0 + timedelta(minutes=offset_min))
    assert s is not None
    assert s.wind_mph == 10 * wind_hour
    assert s.gust_mph == 10 * wind_hour + 5
    assert s.rain_in_hr == pytest.approx(0.01 * precip_hour)
    assert s.snow_in_hr == pytest.approx(0.1 * precip_hour)
    assert s.valid_time == T0 + timedelta(hours=wind_hour)
    # Rain and snow are the bucket ending at precip_hour, which contains the ETA.
    assert s.precip_end == T0 + timedelta(hours=precip_hour)


def test_outside_horizon_returns_none() -> None:
    fc = forecast(6)
    assert sample_at(fc, T0 - timedelta(hours=1)) is None
    assert sample_at(fc, T0 + timedelta(hours=5, minutes=1)) is None  # bucket 6 missing
    assert sample_at(fc, T0 + timedelta(hours=5)) is not None


def test_missing_values_return_none() -> None:
    fc = forecast(3)
    fc = HourlyForecast(
        times=fc.times,
        wind_mph=[1.0, None, 3.0],
        gust_mph=fc.gust_mph,
        rain_in_hr=fc.rain_in_hr,
        snow_in_hr=fc.snow_in_hr,
        temp_f=fc.temp_f,
    )
    assert sample_at(fc, T0 + timedelta(hours=1)) is None
    assert sample_at(fc, T0) is not None


def test_empty_forecast() -> None:
    empty = HourlyForecast([], [], [], [], [], [])
    assert sample_at(empty, T0) is None


def test_sample_hour_index() -> None:
    fc = forecast(4)
    s = sample_hour_index(fc, 2)
    assert s is not None
    assert s.wind_mph == 20
    assert s.conditions.rain_in_hr == pytest.approx(0.02)
    assert sample_hour_index(fc, 4) is None
    assert sample_hour_index(fc, -1) is None
