"""Distinct-route guarantee: loop removal, overlap/dedupe and via-point candidates."""

from __future__ import annotations

import itertools
import math

import pytest

from routing.domain.corridor import (
    MARGIN_STEPS,
    _candidate_steps,
    _grid,
    build_corridor_grid,
    corridor_buffer_km,
    point_budget,
)
from routing.domain.geo import LonLat, SegmentIndex, bearing_deg, haversine_m
from routing.domain.lattice import FINE
from routing.domain.routes import (
    MIN_UNIQUE_M,
    VIA_PLAN,
    RouteCandidate,
    clean_via,
    overlap_fraction,
    point_along,
    remove_loops,
    resample,
    select_distinct,
    too_similar,
    turns_back_at_via,
    via_points,
)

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


def densify(*points: LonLat, step_deg: float = 0.005) -> list[LonLat]:
    """A polyline through ``points`` with a vertex every ~``step_deg``."""
    out: list[LonLat] = [points[0]]
    for a, b in itertools.pairwise(points):
        n = max(1, round(max(abs(b[0] - a[0]), abs(b[1] - a[1])) / step_deg))
        out += [
            (round(a[0] + (b[0] - a[0]) * i / n, 6), round(a[1] + (b[1] - a[1]) * i / n, 6))
            for i in range(1, n + 1)
        ]
    return out


# A short trip shaped like Austin → San Antonio's rejected Route C: the main road
# runs east-west; the via detour leaves it, drives ~7 km NNE to a junction (the
# apex), makes an exact out-and-back spur to the via point, then heads SSE
# back to the main road ~5 km further on. Apex turn ≈ 140°.
MAIN = densify((-100.0, 35.0), (-98.6, 35.0))
LEAVE, APEX, TIP, REJOIN = (-99.5, 35.0), (-99.48, 35.06), (-99.48, 35.12), (-99.44, 35.0)


def zigzag_via() -> RouteCandidate:
    out = densify((-100.0, 35.0), LEAVE, APEX)
    spur = densify(APEX, TIP)[1:]
    back = [*list(reversed(spur))[1:], APEX]
    rest = densify(APEX, REJOIN, (-98.6, 35.0))[1:]
    coords = out + spur + back + rest
    via_at = len(out) + len(spur) - 1  # the spur tip
    cand = candidate(coords, source="via")
    cand.via_index = via_at
    return cand


class TestTurnBacks:
    def test_spur_is_cut_and_via_moves_to_the_apex(self) -> None:
        cleaned = remove_loops(zigzag_via())
        assert TIP not in cleaned.coords
        assert cleaned.via_index is not None
        assert cleaned.coords[cleaned.via_index] == APEX

    def test_zigzag_detour_is_rejected(self) -> None:
        """The reviewer's FM 306 case: after the spur is cut, the apex still reverses."""
        cand = zigzag_via()
        assert turns_back_at_via(remove_loops(cand))
        assert clean_via(cand) is None

    def test_zigzag_is_too_similar_to_the_main_road_anyway(self) -> None:
        main = candidate(MAIN)
        detour = remove_loops(zigzag_via())
        shared = overlap_fraction(detour, main)
        assert 0.8 <= shared < 1
        assert (1 - shared) * detour.distance_m < MIN_UNIQUE_M
        assert too_similar(detour, main)

    def test_genuine_via_route_is_kept(self) -> None:
        cand = bowed(0.5)
        cand.via_index = len(cand.coords) // 2  # the apex of a gentle bow
        assert clean_via(cand) is not None

    def test_hairpin_far_from_the_via_does_not_count(self) -> None:
        coords = densify((-100.0, 35.0), (-99.9, 35.0), (-99.95, 35.003), (-99.9, 35.006))
        coords += densify((-99.9, 35.006), (-99.0, 35.006))[1:]
        cand = candidate(coords, source="via")
        cand.via_index = len(coords) - 20  # ~80 km past the hairpin
        assert not turns_back_at_via(cand)
        cand.via_index = 21  # at the hairpin itself
        assert turns_back_at_via(cand)

    def test_without_a_via_vertex_nothing_is_rejected(self) -> None:
        cand = remove_loops(zigzag_via())
        cand.via_index = None
        assert not turns_back_at_via(cand)


class TestRemoveLoops:
    def test_removes_there_and_back_spur(self) -> None:
        a, b, c, spur1, spur2, d = (0, 0), (1, 0), (2, 0), (2, 1), (2, 2), (3, 0)
        coords = [a, b, c, spur1, spur2, spur1, c, d]
        cand = RouteCandidate(coords, [1.0] * 7, [10.0] * 7)
        out = remove_loops(cand)
        assert out.coords == [a, b, c, d]
        assert out.segment_durations_s == [1.0, 1.0, 1.0]
        assert out.segment_distances_m == [10.0, 10.0, 10.0]

    def test_distance_is_measured_again_after_cutting(self) -> None:
        """Cumulative distances are cached per candidate; a cut route must not reuse them."""
        a, b, c, spur1, spur2, d = (0, 0), (1, 0), (2, 0), (2, 1), (2, 2), (3, 0)
        cand = RouteCandidate([a, b, c, spur1, spur2, spur1, c, d], [1.0] * 7, [10.0] * 7)
        before = cand.distance_m
        out = remove_loops(cand)
        assert out.distance_m == pytest.approx(haversine_m(a, d))
        assert out.distance_m < before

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
        assert too_similar(a, b)

    def test_tiny_jitter_is_duplicate(self) -> None:
        a = candidate(straight_line())
        b = candidate([(lon, lat + 0.0005) for lon, lat in straight_line()])  # ~55 m
        assert too_similar(a, b)

    def test_divergent_route_is_distinct(self) -> None:
        a = candidate(straight_line())
        b = bowed(0.5)
        assert overlap_fraction(b, a) < 0.2
        assert not too_similar(b, a)

    def test_mostly_shared_but_long_detour_is_distinct(self) -> None:
        a = candidate(straight_line())
        b = bowed(0.25)
        assert not too_similar(b, a)

    def test_mostly_shared_route_needs_enough_road_of_its_own(self) -> None:
        """85 % shared: distinct on a long trip (68 km own road), not on a short one."""
        long_main = candidate(straight_line())  # ~455 km
        long_alt = candidate(
            densify((-100.0, 35.0), (-97.6, 35.0), (-97.5, 35.25), (-97.3, 35.25))
            + densify((-97.3, 35.25), (-97.2, 35.0), (-95.0, 35.0))[1:]
        )
        assert overlap_fraction(long_alt, long_main) >= 0.8
        assert not too_similar(long_alt, long_main)

        short_main = candidate(densify((-100.0, 35.0), (-99.0, 35.0)))  # ~91 km
        short_alt = candidate(
            densify((-100.0, 35.0), (-99.55, 35.0), (-99.52, 35.04), (-99.48, 35.04))
            + densify((-99.48, 35.04), (-99.45, 35.0), (-99.0, 35.0))[1:]
        )
        assert overlap_fraction(short_alt, short_main) >= 0.8
        assert too_similar(short_alt, short_main)

    def test_resample(self) -> None:
        pts = resample(straight_line(end_lon=-99), 1_000)
        assert pts[0] == (-100.0, 35.0)
        assert pts[-1] == (-99.0, 35.0)
        assert len(pts) == pytest.approx(92, abs=2)  # ~91 km


class TestViaPoints:
    def test_perpendicular_offsets_left_and_right(self) -> None:
        primary = candidate(straight_line())
        vias = via_points(primary)
        assert len(vias) == 2 * len(VIA_PLAN) == 10
        mid = point_along(primary.coords, 0.5)
        straight = haversine_m(primary.coords[0], primary.coords[-1])
        # First pair: 15 % of trip length, north and south of an east-west route.
        assert vias[0][1] > 35 > vias[1][1]
        for v in vias[:2]:
            assert haversine_m(mid, v) == pytest.approx(0.15 * straight, rel=1e-3)
            b = bearing_deg(mid, v)
            assert min(abs(b - 0), abs(b - 180), abs(b - 360)) < 2
        assert haversine_m(mid, vias[2]) == pytest.approx(0.30 * straight, rel=1e-3)
        # Then a third and two thirds of the way along, 20 % out.
        third = point_along(primary.coords, 1 / 3)
        assert haversine_m(third, vias[4]) == pytest.approx(0.20 * straight, rel=1e-3)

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
        step_km = max(grid.lat_step_deg, grid.lon_step_deg * math.cos(math.radians(35))) * 111.195
        reach_m = (grid.buffer_km + MARGIN_STEPS * step_km) * 1000 + 1
        for p in grid.points:
            assert index.distance_m(p, reach_m) <= reach_m

    def test_every_cell_inside_the_buffer_has_its_corners(self) -> None:
        """The margin ring lets the browser interpolate up to the corridor edge: for
        points on the buffer's edge the four surrounding grid nodes all exist."""
        line = straight_line(end_lon=-98.5)
        grid = build_corridor_grid([line], max_points=250)
        nodes = {(round(lon, 4), round(lat, 4)) for lon, lat in grid.points}
        edge_lat = 35 + grid.buffer_km / 111.195 * 0.98
        for lon in (-99.73, -99.41, -99.02):
            for lat in (edge_lat, 2 * 35 - edge_lat):
                x0 = math.floor(lon / grid.lon_step_deg) * grid.lon_step_deg
                y0 = math.floor(lat / grid.lat_step_deg) * grid.lat_step_deg
                for dx in (0, grid.lon_step_deg):
                    for dy in (0, grid.lat_step_deg):
                        assert (round(x0 + dx, 4), round(y0 + dy, 4)) in nodes

    def test_short_trips_get_a_finer_grid(self) -> None:
        short = build_corridor_grid([straight_line(end_lon=-99.4)], max_points=250)  # ~55 km
        long = build_corridor_grid([straight_line()], max_points=250)  # ~455 km
        assert short.lat_step_deg == pytest.approx(0.05)
        assert long.lat_step_deg >= 0.1
        assert len(short.points) <= 250

    def test_nodes_sit_on_the_checkpoint_lattice(self) -> None:
        lines = [straight_line(), bowed(0.5).coords]
        grid = build_corridor_grid(lines, max_points=120)
        assert grid.lat_step_deg >= 0.1  # 0.05° only when the budget allows it
        for step in (grid.lon_step_deg, grid.lat_step_deg):
            assert round(step / 0.1, 6).is_integer()
        for lon, lat in grid.points:
            # Every node is its own snapped weather location, so lookups are shared.
            assert FINE.snap((lon, lat)) == (lon, lat)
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

    def test_budget_grows_with_length_for_long_trips_only(self) -> None:
        assert point_budget(200, 250) == 250
        assert point_budget(1_500, 250) == 250
        assert point_budget(1_800, 250) == 300
        assert point_budget(4_450, 250) == 400  # Seattle → Atlanta: capped at 1.6×

    def test_picks_the_finest_grid_that_fits(self) -> None:
        """No finer candidate step fits the budget, so no resolution is left unused."""
        lines = [straight_line(end_lon=-90.0), bowed(0.5).coords]
        grid = build_corridor_grid(lines, max_points=150)
        chosen = (round(grid.lon_step_deg / 0.05), round(grid.lat_step_deg / 0.05))
        candidates = _candidate_steps(35.0)
        buffer = grid.buffer_km
        for lon_u, lat_u in candidates[: candidates.index(chosen)]:
            assert len(_grid(lines, lon_u, lat_u, buffer, 0.0)) > 150

    def test_candidate_cells_are_near_square_on_the_ground(self) -> None:
        cos_lat = math.cos(math.radians(45.0))
        for lon_u, lat_u in _candidate_steps(45.0):
            assert abs(lon_u * cos_lat - lat_u) <= 2  # within one 0.1° lattice step
            assert lon_u == 1 or lon_u % 2 == 0
            assert lat_u == 1 or lat_u % 2 == 0

    def test_requires_lines(self) -> None:
        with pytest.raises(ValueError, match="at least one"):
            build_corridor_grid([[(0, 0)]])
