"""Truck timing: speed cap and hours-of-service stops (domain.truck)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from routing.domain.sampling import locate, sample_checkpoints
from routing.domain.truck import (
    BREAK_S,
    REST_S,
    TRUCK_MAX_SPEED_MPH,
    Stop,
    cap_speed,
    clock_s,
    hos_stops,
    trip_s,
)
from routing.domain.units import METERS_PER_MILE

from .conftest import constant_speed_durations, straight_line

H = 3600.0
MILE = METERS_PER_MILE


class TestSpeedCap:
    def test_fast_segments_are_slowed_to_the_cap(self) -> None:
        # 10 miles at 80 mph (car profile on a rural interstate) → at 65 mph.
        capped = cap_speed([10 / 80 * H], [10 * MILE])
        assert capped[0] == pytest.approx(10 / TRUCK_MAX_SPEED_MPH * H)

    def test_slow_segments_keep_their_time(self) -> None:
        assert cap_speed([10 / 30 * H], [10 * MILE]) == [pytest.approx(10 / 30 * H)]

    def test_zero_length_segment(self) -> None:
        assert cap_speed([0.0, 5.0], [0.0, 0.0]) == [0.0, 5.0]


class TestHoursOfService:
    @pytest.mark.parametrize(
        ("driving_h", "expected"),
        [
            (7.0, []),
            (8.0, []),  # arrives exactly at the 8 h mark: no break needed
            (8.5, [("break", 8)]),
            (11.0, [("break", 8)]),  # arrives exactly at the 11 h limit
            (11.5, [("break", 8), ("rest", 11)]),
            (19.5, [("break", 8), ("rest", 11), ("break", 19)]),
            (25.0, [("break", 8), ("rest", 11), ("break", 19), ("rest", 22)]),
        ],
    )
    def test_stops(self, driving_h: float, expected: list[tuple[str, float]]) -> None:
        stops = hos_stops(driving_h * H)
        assert [(s.kind, s.driving_s / H) for s in stops] == expected
        assert all(s.duration_s == (BREAK_S if s.kind == "break" else REST_S) for s in stops)

    def test_clock_time_includes_stops_taken_before(self) -> None:
        stops = hos_stops(14 * H)
        assert clock_s(7 * H, stops) == 7 * H
        assert clock_s(8 * H, stops) == 8 * H  # reached as the break starts
        assert clock_s(9 * H, stops) == 9.5 * H
        assert clock_s(12 * H, stops) == 12 * H + BREAK_S + REST_S
        assert trip_s(14 * H, stops) == 14 * H + BREAK_S + REST_S

    def test_no_stops(self) -> None:
        assert clock_s(5 * H, []) == 5 * H


class TestSamplingWithStops:
    def test_etas_after_a_rest_jump_by_its_length(self) -> None:
        coords = straight_line(end_lon=-90.0)  # ~567 mi
        durations = constant_speed_durations(coords, mph=50)  # ~11.3 h of driving
        departure = datetime(2030, 1, 1, 6, tzinfo=UTC)
        stops = hos_stops(sum(durations))
        assert [s.kind for s in stops] == ["break", "rest"]
        plain = sample_checkpoints(coords, durations, 50, departure)
        with_stops = sample_checkpoints(coords, durations, 50, departure, stops)
        for a, b in zip(plain, with_stops, strict=True):
            assert a.elapsed_s == b.elapsed_s  # driving time is unchanged
            extra = (b.eta - a.eta).total_seconds()
            if a.elapsed_s <= 8 * H:
                assert extra == 0
            elif a.elapsed_s <= 11 * H:
                assert extra == BREAK_S
            else:
                assert extra == BREAK_S + REST_S
        assert with_stops[-1].eta - departure == timedelta(seconds=sum(durations) + 10.5 * H)


def test_locate() -> None:
    coords = [(0.0, 0.0), (1.0, 0.0), (2.0, 0.0)]
    distance, position = locate(coords, [100.0, 100.0], 150.0)
    assert position == pytest.approx((1.5, 0.0))
    assert distance == pytest.approx(1.5 * 111_195, rel=1e-3)
    assert locate(coords, [100.0, 100.0], 999.0)[1] == (2.0, 0.0)


def test_stop_is_frozen() -> None:
    with pytest.raises(AttributeError):
        Stop("break", 0, 0).kind = "rest"  # type: ignore[misc]
