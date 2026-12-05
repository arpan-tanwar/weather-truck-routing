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
than long ones.

Grid steps are ``FINE_LATTICE_DEG`` (0.05°, only when the budget allows it) or
whole multiples of ``LATTICE_DEG`` (0.1°), the lattice checkpoint weather is
snapped to, and nodes sit on multiples of the step. So heatmap nodes are shared
with checkpoint lookups and with every other trip that uses the same step: one
cached forecast serves them all.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

from .geo import LonLat, SegmentIndex, cumulative_distances_m

KM_PER_DEG_LAT = 111.195
LATTICE_DEG = 0.1
FINE_LATTICE_DEG = 0.05
MARGIN_STEPS = 0.5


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


def _allowed(units: int) -> int:
    """0.05° steps are 1 unit or an even number of units (a multiple of 0.1°)."""
    return 1 if units <= 1 else units + units % 2


def _steps(spacing_km: float, mid_lat: float) -> tuple[int, int]:
    """Grid steps in ``FINE_LATTICE_DEG`` units for a ground spacing at ``mid_lat``."""
    lat_units = _allowed(max(1, round(spacing_km / (KM_PER_DEG_LAT * FINE_LATTICE_DEG))))
    cos_lat = max(0.2, math.cos(math.radians(mid_lat)))
    lon_units = _allowed(max(1, round(lat_units / cos_lat)))
    return lon_units, lat_units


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
    lines: Sequence[Sequence[LonLat]], max_points: int = 250, min_spacing_km: float = 5.5
) -> CorridorGrid:
    lines = [line for line in lines if len(line) >= 2]
    if not lines:
        raise ValueError("corridor needs at least one route line")
    longest_km = max(cumulative_distances_m(line)[-1] for line in lines) / 1000
    buffer_km = corridor_buffer_km(longest_km)
    lats = [p[1] for line in lines for p in line]
    mid_lat = (min(lats) + max(lats)) / 2
    # Initial guess: corridor area ≈ length × width, shared by max_points cells.
    area = max(longest_km, 1.0) * 2 * buffer_km * min(len(lines), 2)
    spacing = max(min_spacing_km, math.sqrt(area / max_points))
    with_margin = _fit(lines, spacing, mid_lat, buffer_km, max_points, MARGIN_STEPS)
    without = _fit(lines, spacing, mid_lat, buffer_km, max_points, 0.0)
    # The edge margin is worth having only when it does not cost resolution.
    return with_margin if with_margin.lat_step_deg <= without.lat_step_deg else without


def _fit(
    lines: Sequence[Sequence[LonLat]],
    spacing: float,
    mid_lat: float,
    buffer_km: float,
    max_points: int,
    margin_steps: float,
) -> CorridorGrid:
    """The finest allowed grid, starting from ``spacing``, with at most ``max_points``."""
    lon_units, lat_units = _steps(spacing, mid_lat)
    while True:
        points = _grid(lines, lon_units, lat_units, buffer_km, margin_steps)
        if len(points) <= max_points:
            return CorridorGrid(
                points=points,
                lon_step_deg=round(lon_units * FINE_LATTICE_DEG, 4),
                lat_step_deg=round(lat_units * FINE_LATTICE_DEG, 4),
                buffer_km=buffer_km,
            )
        # Coarsen by ~12 % (at least one allowed step) and try again.
        spacing *= 1.12
        lat_units = max(_steps(spacing, mid_lat)[1], _allowed(lat_units + 1))
        spacing = lat_units * KM_PER_DEG_LAT * FINE_LATTICE_DEG
        lon_units = _steps(spacing, mid_lat)[0]
