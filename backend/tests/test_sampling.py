from __future__ import annotations

import itertools
import math
from datetime import UTC, datetime, timedelta

import pytest

from routing.domain.geo import cumulative_distances_m, haversine_m
from routing.domain.sampling import sample_checkpoints
from routing.domain.units import METERS_PER_MILE, meters_to_miles

from .conftest import constant_speed_durations, straight_line

DEPARTURE = datetime(2030, 1, 1, 12, 0, tzinfo=UTC)
COORDS = straight_line()  # ~283.6 mi east-west at 35°N
TOTAL_MI = meters_to_miles(cumulative_distances_m(COORDS)[-1])


@pytest.mark.parametrize("interval", [10, 25, 50])
def test_count_spacing_and_endpoints(interval: int) -> None:
    cps = sample_checkpoints(COORDS, constant_speed_durations(COORDS), interval, DEPARTURE)
    expected = math.ceil(TOTAL_MI / interval) + 1  # 0, i, 2i, … plus destination
    assert len(cps) == expected
    assert cps[0].kind == "origin"
    assert cps[0].position == COORDS[0]
    assert cps[0].distance_m == 0
    assert cps[-1].kind == "destination"
    assert cps[-1].position == COORDS[-1]
    assert all(c.kind == "waypoint" for c in cps[1:-1])
    for i, cp in enumerate(cps[:-1]):
        assert meters_to_miles(cp.distance_m) == pytest.approx(i * interval)
    # Positions really are that far along the road (straight line → haversine from origin).
    for cp in cps[1:-1]:
        along = haversine_m(COORDS[0], cp.position)
        assert along == pytest.approx(cp.distance_m, rel=1e-3)


@pytest.mark.parametrize("interval", [10, 25, 50])
def test_eta_is_monotonic_and_matches_constant_speed(interval: int) -> None:
    cps = sample_checkpoints(COORDS, constant_speed_durations(COORDS, 60), interval, DEPARTURE)
    etas = [c.eta for c in cps]
    assert etas == sorted(etas)
    assert etas[0] == DEPARTURE
    for cp in cps:
        hours = meters_to_miles(cp.distance_m) / 60
        assert (cp.eta - DEPARTURE).total_seconds() == pytest.approx(hours * 3600, abs=1)


@pytest.mark.parametrize("interval", [10, 25, 50])
def test_represented_segments_tile_the_route(interval: int) -> None:
    cps = sample_checkpoints(COORDS, constant_speed_durations(COORDS), interval, DEPARTURE)
    assert cps[0].segment_start_m == 0
    assert cps[-1].segment_end_m == pytest.approx(cumulative_distances_m(COORDS)[-1])
    for a, b in itertools.pairwise(cps):
        assert a.segment_end_m == b.segment_start_m
    total = sum(c.represented_m for c in cps)
    assert total == pytest.approx(cumulative_distances_m(COORDS)[-1])
    # Interior checkpoints represent one full interval (half on each side).
    for cp in cps[1:-2]:
        assert cp.represented_m == pytest.approx(interval * METERS_PER_MILE)


def test_eta_uses_per_segment_durations() -> None:
    """First half at 30 mph, second at 60 mph: ETA must reflect the slow part."""
    coords = straight_line(end_lon=-98.0)
    cum = cumulative_distances_m(coords)
    half = len(coords) // 2
    durations = []
    for i in range(len(coords) - 1):
        mph = 30 if i < half else 60
        durations.append((cum[i + 1] - cum[i]) / (mph * METERS_PER_MILE / 3600))
    cps = sample_checkpoints(coords, durations, 10, DEPARTURE)
    # Checkpoint at mile 10 is in the slow part: 20 minutes.
    assert (cps[1].eta - DEPARTURE) == pytest.approx(
        timedelta(minutes=20), abs=timedelta(seconds=2)
    )
    assert cps[-1].elapsed_s == pytest.approx(sum(durations))


def test_short_route_has_origin_and_destination_only() -> None:
    coords = [(-100.0, 35.0), (-99.95, 35.0)]  # ~2.8 mi
    cps = sample_checkpoints(coords, [200.0], 10, DEPARTURE)
    assert [c.kind for c in cps] == ["origin", "destination"]
    assert cps[1].elapsed_s == 200


def test_exact_multiple_does_not_duplicate_destination() -> None:
    # Build a line of exactly 20 miles.
    from routing.domain.geo import destination_point

    end = destination_point((-100.0, 35.0), 90, 20 * METERS_PER_MILE)
    coords = [(-100.0, 35.0), end]
    cps = sample_checkpoints(coords, [1200.0], 10, DEPARTURE)
    assert [round(meters_to_miles(c.distance_m), 3) for c in cps] == [0, 10, 20]
    assert cps[-1].kind == "destination"


def test_interpolates_within_segments() -> None:
    coords = [(-100.0, 35.0), (-99.0, 35.0)]  # one long segment (~56.6 mi)
    cps = sample_checkpoints(coords, [3600.0], 25, DEPARTURE)
    assert len(cps) == 4  # 0, 25, 50, 56.6
    assert -100 < cps[1].position[0] < cps[2].position[0] < -99


def test_validation() -> None:
    with pytest.raises(ValueError, match="two coordinates"):
        sample_checkpoints([(0, 0)], [], 10, DEPARTURE)
    with pytest.raises(ValueError, match="one duration"):
        sample_checkpoints(COORDS, [1.0], 10, DEPARTURE)
    with pytest.raises(ValueError, match="positive"):
        sample_checkpoints(COORDS, constant_speed_durations(COORDS), 0, DEPARTURE)
    with pytest.raises(ValueError, match="timezone"):
        sample_checkpoints(COORDS, constant_speed_durations(COORDS), 10, datetime(2030, 1, 1, 12))
