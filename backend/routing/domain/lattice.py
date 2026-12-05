"""The weather lattice: the only places forecasts are fetched.

Open-Meteo's free tier counts every *location* in a request against about 600
per minute. A coast-to-coast plan has ~1,300 checkpoints (three routes at 10,
25 and 50 mi), so checkpoints are never fetched where they are: each one takes
the forecast of the nearest node of a regular lon/lat lattice, and checkpoints
that share a node (other routes, other intervals, neighbours) share one lookup.

The lattice is chosen per trip: the finest one on which the trip's checkpoints
need at most ``max_locations`` nodes. Short and medium trips get 0.1° (a
checkpoint is at most ~7 km from its node, about the resolution of the weather
models behind Open-Meteo); coast-to-coast trips get coarser cells, ~24 km from
a node on Seattle → Atlanta. East-west steps are widened by 1/cos(latitude) so
cells stay close to square on the ground.

Every step is a whole multiple of 0.1° and nodes sit on multiples of the step,
so the heatmap grid (``corridor``) can be laid on the same lattice and reuse
the checkpoints' cached forecasts, and so can any other trip.
"""

from __future__ import annotations

import math
from collections.abc import Iterable
from dataclasses import dataclass

from .geo import LonLat

KM_PER_DEG_LAT = 111.195
UNIT_DEG = 0.05  # every lattice and grid step is a whole number of these


@dataclass(frozen=True)
class Lattice:
    """Steps in ``UNIT_DEG`` units (2 = 0.1°)."""

    lon_units: int = 2
    lat_units: int = 2

    @property
    def lon_step_deg(self) -> float:
        return round(self.lon_units * UNIT_DEG, 4)

    @property
    def lat_step_deg(self) -> float:
        return round(self.lat_units * UNIT_DEG, 4)

    def snap(self, point: LonLat) -> LonLat:
        """The lattice node nearest ``point``."""
        lon_step, lat_step = self.lon_units * UNIT_DEG, self.lat_units * UNIT_DEG
        return (
            round(round(point[0] / lon_step) * lon_step, 4),
            round(round(point[1] / lat_step) * lat_step, 4),
        )

    def max_offset_km(self, lat: float) -> float:
        """Furthest a point at ``lat`` can be from its node (half the cell diagonal)."""
        half_lat_km = self.lat_step_deg / 2 * KM_PER_DEG_LAT
        half_lon_km = self.lon_step_deg / 2 * KM_PER_DEG_LAT * math.cos(math.radians(lat))
        return math.hypot(half_lat_km, half_lon_km)

    def as_dict(self, lat: float) -> dict[str, float]:
        return {
            "lon_step": self.lon_step_deg,
            "lat_step": self.lat_step_deg,
            "max_offset_km": round(self.max_offset_km(lat), 1),
        }


FINE = Lattice(2, 2)  # 0.1°


def candidates(mid_lat: float, max_lat_units: int = 40) -> list[Lattice]:
    """Lattices of 0.1° multiples, finest first, with near-square cells on the ground.

    For each north-south step the east-west step is the 0.1° multiple just
    below or just above a square cell; they are ordered by their coarser
    ground spacing, then by cell area.
    """
    cos_lat = max(0.2, math.cos(math.radians(mid_lat)))
    out: set[tuple[int, int]] = set()
    for lat_u in range(2, max_lat_units + 1, 2):
        ideal = lat_u / cos_lat
        below = max(2, math.floor(ideal / 2) * 2)
        above = max(2, math.ceil(ideal / 2) * 2)
        out.update({(below, lat_u), (above, lat_u)})
    ordered = sorted(out, key=lambda p: (max(p[1], p[0] * cos_lat), p[0] * p[1]))
    return [Lattice(lon_u, lat_u) for lon_u, lat_u in ordered]


def choose_lattice(points: Iterable[LonLat], max_locations: int | None) -> Lattice:
    """The finest lattice on which ``points`` snap to at most ``max_locations`` nodes.

    ``None`` means no limit (a keyed Open-Meteo plan): always 0.1°.
    """
    pts = list(points)
    if max_locations is None or len({FINE.snap(p) for p in pts}) <= max_locations:
        return FINE
    lats = [p[1] for p in pts]
    options = candidates((min(lats) + max(lats)) / 2)
    for lattice in options:
        if len({lattice.snap(p) for p in pts}) <= max_locations:
            return lattice
    return options[-1]


def aligned(grid_units: int, lattice_units: int) -> bool:
    """Whether grid nodes with this step all lie on the lattice, or contain it."""
    big, small = max(grid_units, lattice_units), min(grid_units, lattice_units)
    return big % small == 0
