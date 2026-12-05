"""Heatmap grid along the trip corridor.

A regular lon/lat grid is laid over the routes' bounding box and only nodes
within ``buffer_km`` of *any* route (plus a margin of ``MARGIN_STEPS`` grid
steps, when the point budget allows it without a coarser grid) are kept. The
margin gives points near the corridor edge grid nodes on all sides, so the
browser interpolates right up to the edge, which it fades by distance from the
routes rather than by grid cell.

Spacing is chosen so the corridor holds at most ``max_points`` nodes, which
keeps the whole 0–48 h heatmap small enough to ship to the browser once and
keeps the Open-Meteo quota in check. Short trips therefore get a finer grid
than long ones. With a keyed (commercial) Open-Meteo plan, ``point_budget``
lets the cap grow with trip length (up to 1.6× for coast-to-coast trips); see
docs/DESIGN.md for the quota arithmetic that keeps it fixed on the free tier.

Grid steps are 0.05° (only when the budget allows it) or whole multiples of
0.1°, and nodes sit on multiples of the step. Only steps *aligned* with the
trip's weather lattice (``domain.lattice``) are considered: each is a multiple
or a divisor of the lattice step, so grid nodes near the routes are the very
nodes the checkpoints were fetched at, and the heatmap reuses those cached
forecasts instead of spending quota on them again.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

from .geo import LonLat, SegmentIndex, cumulative_distances_m
from .lattice import FINE, KM_PER_DEG_LAT, UNIT_DEG, Lattice, aligned

FINE_LATTICE_DEG = UNIT_DEG
MARGIN_STEPS = 0.5
# An aligned grid may be this much coarser than the finest grid that fits.
ALIGNED_SLACK = 0.1
# Corridors up to this long get the base node budget; longer ones get more, in
# proportion to their length, up to ``MAX_BUDGET_SCALE`` × the base.
BUDGET_BASE_KM = 1_500.0
MAX_BUDGET_SCALE = 1.6


@dataclass(frozen=True)
class CorridorGrid:
    points: list[LonLat]
    lon_step_deg: float
    lat_step_deg: float
    buffer_km: float

    @property
    def spacing_km(self) -> float:
        """North-south node spacing (east-west is the same to within one lattice step)."""
        return self.lat_step_deg * KM_PER_DEG_LAT


def corridor_buffer_km(longest_route_km: float) -> float:
    return min(50.0, max(20.0, 0.05 * longest_route_km))


def longest_line_km(lines: Sequence[Sequence[LonLat]]) -> float:
    return (
        max((cumulative_distances_m(line)[-1] for line in lines if len(line) >= 2), default=0.0)
        / 1000
    )


def point_budget(longest_km: float, base_points: int) -> int:
    """Grid nodes allowed for a corridor: the base up to ``BUDGET_BASE_KM``, then
    growing with length to ``MAX_BUDGET_SCALE`` × base (250 → 400 by ~2,400 km)."""
    scale = min(MAX_BUDGET_SCALE, max(1.0, longest_km / BUDGET_BASE_KM))
    return round(base_points * scale)


def _allowed_units(limit: int) -> list[int]:
    """Step sizes in ``FINE_LATTICE_DEG`` units: 1 (0.05°) or an even number (0.1° multiples)."""
    return [1, *range(2, limit + 1, 2)]


def _candidate_steps(mid_lat: float, limit: int = 80) -> list[tuple[int, int]]:
    """(lon_units, lat_units) pairs, finest first, with near-square cells on the ground.

    For each north-south step the east-west step is one of the two allowed values
    either side of a square cell, so the two ground spacings differ by at most one
    0.1° lattice step. Pairs are ordered by their coarser ground spacing, then by
    cell area, so the first pair that fits the budget is the finest grid possible.
    """
    cos_lat = max(0.2, math.cos(math.radians(mid_lat)))
    lon_allowed = _allowed_units(math.ceil(limit / cos_lat) + 2)
    pairs: set[tuple[int, int]] = set()
    for lat_u in _allowed_units(limit):
        ideal = lat_u / cos_lat
        below = [u for u in lon_allowed if u <= ideal]
        above = [u for u in lon_allowed if u >= ideal]
        for lon_u in (below[-1] if below else None, above[0] if above else None):
            if lon_u is not None:
                pairs.add((lon_u, lat_u))
    return sorted(pairs, key=lambda p: (max(p[1], p[0] * cos_lat), p[0] * p[1]))


def _grid(
    lines: Sequence[Sequence[LonLat]],
    lon_units: int,
    lat_units: int,
    buffer_km: float,
    margin_steps: float,
) -> list[LonLat]:
    lons = [p[0] for line in lines for p in line]
    lats = [p[1] for line in lines for p in line]
    mid_lat = (min(lats) + max(lats)) / 2
    pad_lat = buffer_km / KM_PER_DEG_LAT
    pad_lon = pad_lat / max(0.2, math.cos(math.radians(mid_lat)))
    lat_step = lat_units * FINE_LATTICE_DEG
    step_km = max(lat_units, lon_units * math.cos(math.radians(mid_lat))) * (
        FINE_LATTICE_DEG * KM_PER_DEG_LAT
    )
    reach_km = buffer_km + margin_steps * step_km
    pad_lat += margin_steps * step_km / KM_PER_DEG_LAT
    pad_lon += margin_steps * step_km / KM_PER_DEG_LAT / max(0.2, math.cos(math.radians(mid_lat)))
    # Integer lattice indices avoid float drift: node = index × 0.05°.
    unit = FINE_LATTICE_DEG
    ix0 = math.floor((min(lons) - pad_lon) / unit / lon_units) * lon_units
    iy0 = math.floor((min(lats) - pad_lat) / unit / lat_units) * lat_units
    ix1 = math.ceil((max(lons) + pad_lon) / unit)
    iy1 = math.ceil((max(lats) + pad_lat) / unit)

    index = SegmentIndex(lines, cell_deg=max(lat_step, 0.05))
    reach_m = reach_km * 1000
    points: list[LonLat] = []
    for iy in range(iy0, iy1 + 1, lat_units):
        lat = round(iy * unit, 4)
        for ix in range(ix0, ix1 + 1, lon_units):
            p = (round(ix * unit, 4), lat)
            if index.distance_m(p, reach_m) <= reach_m:
                points.append(p)
    return points


def build_corridor_grid(
    lines: Sequence[Sequence[LonLat]], max_points: int = 220, lattice: Lattice = FINE
) -> CorridorGrid:
    """The finest grid over the corridor with at most ``max_points`` nodes.

    A grid aligned with the trip's weather ``lattice`` is preferred when it is at
    most ``ALIGNED_SLACK`` coarser than the finest grid that fits, since its nodes
    near the routes reuse the checkpoints' cached forecasts.
    """
    lines = [line for line in lines if len(line) >= 2]
    if not lines:
        raise ValueError("corridor needs at least one route line")
    longest_km = longest_line_km(lines)
    buffer_km = corridor_buffer_km(longest_km)
    lats = [p[1] for line in lines for p in line]
    mid_lat = (min(lats) + max(lats)) / 2
    cos_lat = max(0.2, math.cos(math.radians(mid_lat)))
    # Rough node count for a cell size, from a corridor area of length × width per
    # distinct line (overlapping routes share nodes), to skip hopeless candidates.
    area_km2 = max(longest_km, 1.0) * 2 * buffer_km * min(len(lines), 2)
    unit_km = FINE_LATTICE_DEG * KM_PER_DEG_LAT

    def fit(lon_u: int, lat_u: int) -> CorridorGrid | None:
        cell_km2 = (lat_u * unit_km) * (lon_u * cos_lat * unit_km)
        if area_km2 / cell_km2 > 3 * max_points:
            return None
        points = _grid(lines, lon_u, lat_u, buffer_km, 0.0)
        if len(points) > max_points:
            return None
        # The edge margin is worth having only when it does not cost resolution.
        with_margin = _grid(lines, lon_u, lat_u, buffer_km, MARGIN_STEPS)
        return CorridorGrid(
            points=with_margin if len(with_margin) <= max_points else points,
            lon_step_deg=round(lon_u * FINE_LATTICE_DEG, 4),
            lat_step_deg=round(lat_u * FINE_LATTICE_DEG, 4),
            buffer_km=buffer_km,
        )

    def spacing(lon_u: int, lat_u: int) -> float:
        return max(lat_u, lon_u * cos_lat)

    finest: tuple[float, CorridorGrid] | None = None
    for lon_u, lat_u in _candidate_steps(mid_lat):
        is_aligned = aligned(lon_u, lattice.lon_units) and aligned(lat_u, lattice.lat_units)
        if finest is not None and (spacing(lon_u, lat_u) > finest[0] * (1 + ALIGNED_SLACK)):
            break
        if finest is not None and not is_aligned:
            continue
        grid = fit(lon_u, lat_u)
        if grid is None:
            continue
        if is_aligned:
            return grid
        finest = finest or (spacing(lon_u, lat_u), grid)
    if finest is not None:
        return finest[1]
    raise ValueError(f"corridor does not fit in {max_points} grid nodes at any spacing")
