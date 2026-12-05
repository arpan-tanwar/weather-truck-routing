"""The weather lattice: bounded Open-Meteo locations for any trip length."""

from __future__ import annotations

import math

import pytest

from routing.domain.corridor import build_corridor_grid
from routing.domain.geo import LonLat
from routing.domain.lattice import FINE, Lattice, aligned, candidates, choose_lattice

from .conftest import straight_line


def along(start: LonLat, end: LonLat, step_km: float = 16.0) -> list[LonLat]:
    """Points every ``step_km`` on a straight lon/lat line (a stand-in for checkpoints)."""
    km = math.dist(start, end) * 100
    n = max(1, round(km / step_km))
    return [
        (start[0] + (end[0] - start[0]) * i / n, start[1] + (end[1] - start[1]) * i / n)
        for i in range(n + 1)
    ]


# Three distinct coast-to-coast "routes" (~4,000 km each), sampled every 10 mi.
COAST_TO_COAST = [
    *along((-122.3, 47.6), (-84.4, 33.7)),
    *along((-122.3, 47.6), (-100.0, 44.0)),
    *along((-100.0, 44.0), (-84.4, 33.7)),
    *along((-122.3, 47.6), (-110.0, 36.0)),
    *along((-110.0, 36.0), (-84.4, 33.7)),
]


class TestLattice:
    def test_snap_to_fine_lattice(self) -> None:
        assert FINE.snap((-96.7971, 32.7767)) == (-96.8, 32.8)
        assert FINE.snap((-96.824, 32.724)) == (-96.8, 32.7)
        assert FINE.snap((-104.96, 39.74)) == (-105.0, 39.7)

    def test_snap_to_coarse_lattice(self) -> None:
        coarse = Lattice(lon_units=8, lat_units=6)  # 0.4° × 0.3°
        assert coarse.snap((-96.79, 32.77)) == (-96.8, 32.7)
        assert coarse.snap((-104.96, 39.74)) == (-104.8, 39.6)
        assert (coarse.lon_step_deg, coarse.lat_step_deg) == (0.4, 0.3)

    def test_max_offset_is_half_the_cell_diagonal(self) -> None:
        assert FINE.max_offset_km(0.0) == pytest.approx(math.hypot(5.56, 5.56), abs=0.01)
        # 0.3° × 0.4° at 40°N: ~24 km.
        assert Lattice(8, 6).max_offset_km(40.0) == pytest.approx(23.9, abs=0.2)

    def test_snapped_points_are_within_the_max_offset(self) -> None:
        lattice = Lattice(10, 8)
        for lon, lat in COAST_TO_COAST:
            node = lattice.snap((lon, lat))
            dy = (node[1] - lat) * 111.195
            dx = (node[0] - lon) * 111.195 * math.cos(math.radians(lat))
            assert math.hypot(dx, dy) <= lattice.max_offset_km(lat) + 0.01

    def test_candidates_are_near_square_and_ordered(self) -> None:
        cos_lat = math.cos(math.radians(40.0))
        options = candidates(40.0)
        assert options[0] == FINE
        spacing = [max(o.lat_units, o.lon_units * cos_lat) for o in options]
        assert spacing == sorted(spacing)
        for o in options:
            assert o.lon_units % 2 == 0
            assert o.lat_units % 2 == 0
            assert abs(o.lon_units * cos_lat - o.lat_units) <= 2

    def test_short_trip_keeps_the_fine_lattice(self) -> None:
        points = along((-97.7, 30.3), (-98.5, 29.4))
        assert choose_lattice(points, 280) == FINE

    def test_no_limit_keeps_the_fine_lattice(self) -> None:
        assert choose_lattice(COAST_TO_COAST, None) == FINE

    @pytest.mark.parametrize("budget", [150, 200, 280])
    def test_location_count_is_bounded_for_any_trip_length(self, budget: int) -> None:
        assert len({FINE.snap(p) for p in COAST_TO_COAST}) > 500
        lattice = choose_lattice(COAST_TO_COAST, budget)
        assert len({lattice.snap(p) for p in COAST_TO_COAST}) <= budget

    def test_picks_the_finest_lattice_that_fits(self) -> None:
        lattice = choose_lattice(COAST_TO_COAST, 280)
        options = candidates(40.65)
        for finer in options[: options.index(lattice)]:
            assert len({finer.snap(p) for p in COAST_TO_COAST}) > 280

    def test_aligned(self) -> None:
        assert aligned(12, 6)
        assert aligned(6, 6)
        assert aligned(2, 6)
        assert aligned(1, 2)
        assert not aligned(8, 6)
        assert not aligned(14, 10)


class TestGridOnTheLattice:
    def test_heatmap_nodes_are_lattice_nodes(self) -> None:
        """An aligned grid's nodes are lattice nodes, so checkpoint forecasts are reused."""
        lattice = Lattice(lon_units=10, lat_units=8)  # 0.5° × 0.4°
        line = [(-122.3 + 0.38 * i, 47.6 - 0.14 * i) for i in range(101)]  # ~4,000 km
        grid = build_corridor_grid([line], max_points=220, lattice=lattice)
        assert len(grid.points) <= 220
        assert aligned(round(grid.lon_step_deg / 0.05), 10)
        assert aligned(round(grid.lat_step_deg / 0.05), 8)
        checkpoint_nodes = {lattice.snap(p) for p in line}
        shared = checkpoint_nodes & set(grid.points)
        assert shared  # forecasts the plan fetched, reused by the heatmap
        for node in grid.points:
            assert lattice.snap(node) == node

    def test_fine_lattice_grids_contain_every_checkpoint_node(self) -> None:
        line = straight_line(end_lon=-99.4)
        grid = build_corridor_grid([line], max_points=250)
        assert grid.lat_step_deg == pytest.approx(0.05)
        nodes = set(grid.points)
        assert {FINE.snap(p) for p in line} <= nodes
