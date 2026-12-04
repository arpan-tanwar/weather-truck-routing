"""Heatmap grid along the trip corridor.

A regular lon/lat grid is laid over the routes' bounding box and only nodes
within ``buffer_km`` of *any* route are kept. Spacing is chosen so the corridor
holds at most ``max_points`` nodes, which keeps the whole 0–48 h heatmap small
enough to ship to the browser once and keeps the Open-Meteo quota in check.

Grid steps are whole multiples of ``LATTICE_DEG`` (0.1°), the same lattice
checkpoint weather is snapped to, and nodes sit on multiples of the step. So
heatmap nodes are shared with checkpoint lookups and with every other trip that
uses the same step: one cached forecast serves them all.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

from .geo import LonLat, SegmentIndex, cumulative_distances_m

KM_PER_DEG_LAT = 111.195
LATTICE_DEG = 0.1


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


def _steps(spacing_km: float, mid_lat: float) -> tuple[int, int]:
    """Grid steps in lattice units for a target ground spacing at ``mid_lat``."""
    lat_units = max(1, round(spacing_km / (KM_PER_DEG_LAT * LATTICE_DEG)))
    cos_lat = max(0.2, math.cos(math.radians(mid_lat)))
    lon_units = max(1, round(lat_units / cos_lat))
    return lon_units, lat_units


def _grid(
    lines: Sequence[Sequence[LonLat]], lon_units: int, lat_units: int, buffer_km: float
) -> list[LonLat]:
    lons = [p[0] for line in lines for p in line]
    lats = [p[1] for line in lines for p in line]
    mid_lat = (min(lats) + max(lats)) / 2
    pad_lat = buffer_km / KM_PER_DEG_LAT
    pad_lon = pad_lat / max(0.2, math.cos(math.radians(mid_lat)))
    lat_step = lat_units * LATTICE_DEG
    # Integer lattice indices avoid float drift: node = index × 0.1°.
    ix0 = math.floor((min(lons) - pad_lon) / LATTICE_DEG / lon_units) * lon_units
    iy0 = math.floor((min(lats) - pad_lat) / LATTICE_DEG / lat_units) * lat_units
    ix1 = math.ceil((max(lons) + pad_lon) / LATTICE_DEG)
    iy1 = math.ceil((max(lats) + pad_lat) / LATTICE_DEG)

    index = SegmentIndex(lines, cell_deg=max(lat_step, 0.05))
    buffer_m = buffer_km * 1000
    points: list[LonLat] = []
    for iy in range(iy0, iy1 + 1, lat_units):
        lat = round(iy * LATTICE_DEG, 4)
        for ix in range(ix0, ix1 + 1, lon_units):
            p = (round(ix * LATTICE_DEG, 4), lat)
            if index.distance_m(p, buffer_m) <= buffer_m:
                points.append(p)
    return points


def build_corridor_grid(
    lines: Sequence[Sequence[LonLat]], max_points: int = 250, min_spacing_km: float = 11.0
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
    lon_units, lat_units = _steps(spacing, mid_lat)
    while True:
        points = _grid(lines, lon_units, lat_units, buffer_km)
        if len(points) <= max_points:
            return CorridorGrid(
                points=points,
                lon_step_deg=round(lon_units * LATTICE_DEG, 4),
                lat_step_deg=round(lat_units * LATTICE_DEG, 4),
                buffer_km=buffer_km,
            )
        # Coarsen by ~12 % (at least one lattice step) and try again.
        spacing *= 1.12
        lat_units = max(_steps(spacing, mid_lat)[1], lat_units + 1)
        spacing = lat_units * KM_PER_DEG_LAT * LATTICE_DEG
        lon_units = _steps(spacing, mid_lat)[0]
