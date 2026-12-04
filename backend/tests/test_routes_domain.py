"""Distinct-route guarantee: loop removal, overlap/dedupe and via-point candidates."""

from __future__ import annotations

import math

import pytest

from routing.domain.corridor import build_corridor_grid, corridor_buffer_km
from routing.domain.geo import LonLat, SegmentIndex, bearing_deg, haversine_m
from routing.domain.routes import (
    RouteCandidate,
    is_duplicate,
    overlap_fraction,
    point_along,
    remove_loops,
    resample,
    select_distinct,
    via_points,
)
from routing.services import weather

from .conftest import constant_speed_durations, straight_line


def candidate(coords: list[LonLat], mph: float = 60, source: str = "primary") -> RouteCandidate:
    durations = constant_speed_durations(coords, mph)
    return RouteCandidate(
        coords=coords,
        segment_durations_s=durations,
        segment_distances_m=[haversine_m(coords[i], coords[i + 1]) for i in range(len(coords) - 1)],
        source=source,  # type: ignore[arg-type]
    )


def bowed(offset_lat: float, mph: float = 60) -> RouteCandidate:
    """A route from (-100,35) to (-95,35) that bows north/south through the middle."""
    coords = straight_line()
    out = []
    for lon, lat in coords:
        t = (lon + 100) / 5
        bump = offset_lat * (1 - abs(2 * t - 1))  # triangle bump peaking at the midpoint
        out.append((lon, round(lat + bump, 6)))
    return candidate(out, mph, "via")


class TestRemoveLoops:
    def test_removes_there_and_back_spur(self) -> None:
        a, b, c, spur1, spur2, d = (0, 0), (1, 0), (2, 0), (2, 1), (2, 2), (3, 0)
        coords = [a, b, c, spur1, spur2, spur1, c, d]
        cand = RouteCandidate(coords, [1.0] * 7, [10.0] * 7)
        out = remove_loops(cand)
        assert out.coords == [a, b, c, d]
        assert out.segment_durations_s == [1.0, 1.0, 1.0]
        assert out.segment_distances_m == [10.0, 10.0, 10.0]

    def test_no_loop_unchanged(self) -> None:
        cand = candidate(straight_line(end_lon=-99))
        out = remove_loops(cand)
        assert out.coords == cand.coords
        assert out.duration_s == pytest.approx(cand.duration_s)

    def test_removes_closed_loop(self) -> None:
        coords = [(0, 0), (1, 0), (1, 1), (0.5, 1), (1, 0), (2, 0)]
        out = remove_loops(RouteCandidate(coords, [1.0] * 5, [1.0] * 5))
        assert out.coords == [(0, 0), (1, 0), (2, 0)]
        assert len(out.segment_durations_s) == len(out.coords) - 1


class TestOverlap:
    def test_identical_routes_are_duplicates(self) -> None:
        a = candidate(straight_line())
        b = candidate(straight_line())
        assert overlap_fraction(a, b) == pytest.approx(1.0)
        assert is_duplicate(a, b)

    def test_tiny_jitter_is_duplicate(self) -> None:
        a = candidate(straight_line())
        b = candidate([(lon, lat + 0.0005) for lon, lat in straight_line()])  # ~55 m
        assert is_duplicate(a, b)

    def test_divergent_route_is_distinct(self) -> None:
        a = candidate(straight_line())
        b = bowed(0.5)
        assert overlap_fraction(b, a) < 0.2
        assert not is_duplicate(a, b)

    def test_mostly_shared_but_long_detour_is_distinct(self) -> None:
        a = candidate(straight_line())
        b = bowed(0.25)
        assert not is_duplicate(a, b)

    def test_resample(self) -> None:
        pts = resample(straight_line(end_lon=-99), 1_000)
        assert pts[0] == (-100.0, 35.0)
        assert pts[-1] == (-99.0, 35.0)
        assert len(pts) == pytest.approx(92, abs=2)  # ~91 km


class TestViaPoints:
    def test_perpendicular_offsets_left_and_right(self) -> None:
        primary = candidate(straight_line())
        vias = via_points(primary)
        assert len(vias) == 6
        mid = point_along(primary.coords, 0.5)
        straight = haversine_m(primary.coords[0], primary.coords[-1])
        # First pair: 15 % of trip length, north and south of an east-west route.
        assert vias[0][1] > 35 > vias[1][1]
        for v in vias[:2]:
            assert haversine_m(mid, v) == pytest.approx(0.15 * straight, rel=1e-3)
            b = bearing_deg(mid, v)
            assert min(abs(b - 0), abs(b - 180), abs(b - 360)) < 2
        assert haversine_m(mid, vias[2]) == pytest.approx(0.30 * straight, rel=1e-3)

    def test_point_along(self) -> None:
        line = [(0.0, 0.0), (1.0, 0.0)]
        assert point_along(line, 0.5)[0] == pytest.approx(0.5)
        assert point_along(line, 1.0) == (1.0, 0.0)


class TestSelectDistinct:
    def test_dedupes_and_keeps_primary(self) -> None:
        primary = candidate(straight_line())
        dup = candidate(straight_line(), mph=59)
        north = bowed(0.5)
        south = bowed(-0.5)
        chosen = select_distinct([primary, dup, north, south])
        assert chosen[0] is primary
        assert dup not in chosen
        assert len(chosen) == 3

    def test_prefers_reasonable_detours(self) -> None:
        primary = candidate(straight_line())
        crazy = bowed(1.5, mph=20)  # way slower than 1.6x
        north = bowed(0.4)
        south = bowed(-0.4)
        chosen = select_distinct([primary, crazy, north, south])
        assert crazy not in chosen

    def test_uses_slow_detour_as_last_resort(self) -> None:
        primary = candidate(straight_line())
        crazy = bowed(1.5, mph=20)
        chosen = select_distinct([primary, crazy])
        assert chosen == [primary, crazy]

    def test_empty(self) -> None:
        assert select_distinct([]) == []


class TestCorridor:
    def test_points_within_buffer_and_capped(self) -> None:
        lines = [straight_line(), bowed(0.5).coords]
        grid = build_corridor_grid(lines, max_points=200)
        assert 0 < len(grid.points) <= 200
        index = SegmentIndex(lines)
        for p in grid.points:
            assert index.distance_m(p, grid.buffer_km * 1000 + 1) <= grid.buffer_km * 1000 + 1

    def test_nodes_sit_on_the_checkpoint_lattice(self) -> None:
        lines = [straight_line(), bowed(0.5).coords]
        grid = build_corridor_grid(lines, max_points=120)
        for step in (grid.lon_step_deg, grid.lat_step_deg):
            assert round(step / 0.1, 6).is_integer()
        for lon, lat in grid.points:
            # Every node is its own snapped weather location, so lookups are shared.
            assert weather.snap((lon, lat)) == (lon, lat)
            assert round(lon / grid.lon_step_deg, 6).is_integer()
            assert round(lat / grid.lat_step_deg, 6).is_integer()
        # East-west spacing matches north-south on the ground (to one lattice step).
        cos_lat = math.cos(math.radians(35))
        assert abs(grid.lon_step_deg * cos_lat - grid.lat_step_deg) <= 0.1

    def test_same_trip_same_grid(self) -> None:
        a = build_corridor_grid([straight_line()])
        b = build_corridor_grid([straight_line()])
        assert a == b

    def test_buffer_scales_with_length(self) -> None:
        assert corridor_buffer_km(10) == 20
        assert corridor_buffer_km(600) == 30
        assert corridor_buffer_km(5000) == 50

    def test_requires_lines(self) -> None:
        with pytest.raises(ValueError, match="at least one"):
            build_corridor_grid([[(0, 0)]])
