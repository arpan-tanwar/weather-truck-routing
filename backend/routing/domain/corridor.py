"""Heatmap grid along the trip corridor.

A regular lon/lat grid is laid over the routes' bounding box and only nodes
within ``buffer_km`` of *any* route are kept. Spacing is chosen so the corridor
holds at most ``max_points`` nodes (one Open-Meteo batch of a few requests),
which keeps the whole 0–48 h heatmap small enough to ship to the browser once.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass

from .geo import LonLat, SegmentIndex, cumulative_distances_m

KM_PER_DEG_LAT = 111.195


@dataclass(frozen=True)
class CorridorGrid:
    points: list[LonLat]
    spacing_km: float
    buffer_km: float


def corridor_buffer_km(longest_route_km: float) -> float:
    return min(50.0, max(20.0, 0.05 * longest_route_km))


def _grid(lines: Sequence[Sequence[LonLat]], spacing_km: float, buffer_km: float) -> list[LonLat]:
    lons = [p[0] for line in lines for p in line]
    lats = [p[1] for line in lines for p in line]
    mid_lat = (min(lats) + max(lats)) / 2
    lat_step = spacing_km / KM_PER_DEG_LAT
    lon_step = lat_step / max(0.2, math.cos(math.radians(mid_lat)))
    pad_lat = buffer_km / KM_PER_DEG_LAT
    pad_lon = pad_lat / max(0.2, math.cos(math.radians(mid_lat)))
    # Anchor the grid to multiples of the step so nearby plans share nodes (cache hits).
    lon0 = math.floor((min(lons) - pad_lon) / lon_step) * lon_step
    lat0 = math.floor((min(lats) - pad_lat) / lat_step) * lat_step
    lon1, lat1 = max(lons) + pad_lon, max(lats) + pad_lat

    index = SegmentIndex(lines, cell_deg=max(lat_step, 0.05))
    buffer_m = buffer_km * 1000
    points: list[LonLat] = []
    nx = int((lon1 - lon0) / lon_step) + 1
    ny = int((lat1 - lat0) / lat_step) + 1
    for iy in range(ny):
        lat = round(lat0 + iy * lat_step, 4)
        for ix in range(nx):
            p = (round(lon0 + ix * lon_step, 4), lat)
            if index.distance_m(p, buffer_m) <= buffer_m:
                points.append(p)
    return points


def build_corridor_grid(
    lines: Sequence[Sequence[LonLat]], max_points: int = 360, min_spacing_km: float = 6.0
) -> CorridorGrid:
    lines = [line for line in lines if len(line) >= 2]
    if not lines:
        raise ValueError("corridor needs at least one route line")
    longest_km = max(cumulative_distances_m(line)[-1] for line in lines) / 1000
    buffer_km = corridor_buffer_km(longest_km)
    # Initial guess: corridor area ≈ length × width, shared by max_points cells.
    area = max(longest_km, 1.0) * 2 * buffer_km * min(len(lines), 2)
    spacing = max(min_spacing_km, math.sqrt(area / max_points))
    for _ in range(20):
        points = _grid(lines, spacing, buffer_km)
        if len(points) <= max_points:
            return CorridorGrid(points=points, spacing_km=spacing, buffer_km=buffer_km)
        spacing *= 1.12
    return CorridorGrid(points=points[:max_points], spacing_km=spacing, buffer_km=buffer_km)
