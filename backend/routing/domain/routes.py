"""Guaranteeing three *distinct* route options.

The public OSRM server often returns fewer alternatives than requested. We fill
the gap with "via" routes: OSRM is asked to route origin → via → destination
where the via point sits on a perpendicular offset from the midpoint of the
fastest route (left/right, at increasing offsets). Via routes are cleaned of
there-and-back spurs, and any candidate that overlaps an already chosen route
by >= ``DUPLICATE_OVERLAP`` (in both directions) is discarded.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Literal

from .geo import (
    LonLat,
    SegmentIndex,
    bearing_deg,
    cumulative_distances_m,
    destination_point,
    haversine_m,
    interpolate,
)

RouteSource = Literal["primary", "alternative", "via"]

DUPLICATE_OVERLAP = 0.9
OVERLAP_TOLERANCE_M = 120.0
OVERLAP_SAMPLE_SPACING_M = 1_000.0
VIA_OFFSET_FRACTIONS: tuple[float, ...] = (0.15, 0.3, 0.45)
# Via routes slower than this multiple of the fastest are only used as a last resort.
MAX_PREFERRED_DETOUR_RATIO = 1.6


@dataclass
class RouteCandidate:
    coords: list[LonLat]
    segment_durations_s: list[float]
    segment_distances_m: list[float]
    summary: str = ""
    source: RouteSource = "primary"
    via: LonLat | None = None
    uses_ferry: bool = False
    _index: SegmentIndex | None = field(default=None, repr=False, compare=False)

    @property
    def duration_s(self) -> float:
        return sum(self.segment_durations_s)

    @property
    def distance_m(self) -> float:
        """Haversine length of the geometry: the same measure checkpoint mileage uses,
        so per-level miles always add up to the displayed route distance."""
        return cumulative_distances_m(self.coords)[-1] if len(self.coords) > 1 else 0.0

    @property
    def index(self) -> SegmentIndex:
        if self._index is None:
            self._index = SegmentIndex([self.coords], cell_deg=0.02)
        return self._index


def remove_loops(candidate: RouteCandidate) -> RouteCandidate:
    """Cut out closed loops (e.g. the U-turn spur OSRM makes to touch a via point).

    OSRM emits identical node coordinates when a route revisits a node, so any
    repeated coordinate marks a loop; everything between the two visits is dropped
    together with its per-segment durations/distances.
    """
    coords = candidate.coords
    out: list[LonLat] = [coords[0]]
    durs: list[float] = []
    dists: list[float] = []
    seen: dict[LonLat, int] = {coords[0]: 0}
    for i in range(1, len(coords)):
        c = coords[i]
        j = seen.get(c)
        if j is not None:
            for removed in out[j + 1 :]:
                seen.pop(removed, None)
            del out[j + 1 :]
            del durs[j:]
            del dists[j:]
            continue
        out.append(c)
        durs.append(candidate.segment_durations_s[i - 1])
        dists.append(candidate.segment_distances_m[i - 1])
        seen[c] = len(out) - 1
    return RouteCandidate(
        coords=out,
        segment_durations_s=durs,
        segment_distances_m=dists,
        summary=candidate.summary,
        source=candidate.source,
        via=candidate.via,
        uses_ferry=candidate.uses_ferry,
    )


def resample(coords: Sequence[LonLat], spacing_m: float) -> list[LonLat]:
    """Points every ``spacing_m`` along the polyline (always includes both ends)."""
    if len(coords) < 2:
        return list(coords)
    cum = cumulative_distances_m(coords)
    total = cum[-1]
    out: list[LonLat] = []
    j = 0
    d = 0.0
    while d < total:
        while j < len(coords) - 2 and cum[j + 1] < d:
            j += 1
        seg = cum[j + 1] - cum[j]
        t = 0.0 if seg <= 0 else (d - cum[j]) / seg
        out.append(interpolate(coords[j], coords[j + 1], t))
        d += spacing_m
    out.append(coords[-1])
    return out


def overlap_fraction(a: RouteCandidate, b: RouteCandidate) -> float:
    """Share of ``a``'s length lying within ``OVERLAP_TOLERANCE_M`` of ``b``."""
    samples = resample(a.coords, OVERLAP_SAMPLE_SPACING_M)
    if not samples:
        return 0.0
    near = sum(
        1 for p in samples if b.index.distance_m(p, OVERLAP_TOLERANCE_M) <= OVERLAP_TOLERANCE_M
    )
    return near / len(samples)


def is_duplicate(a: RouteCandidate, b: RouteCandidate) -> bool:
    return (
        overlap_fraction(a, b) >= DUPLICATE_OVERLAP and overlap_fraction(b, a) >= DUPLICATE_OVERLAP
    )


def point_along(coords: Sequence[LonLat], fraction: float) -> LonLat:
    cum = cumulative_distances_m(coords)
    target = cum[-1] * fraction
    for j in range(len(coords) - 1):
        if cum[j + 1] >= target:
            seg = cum[j + 1] - cum[j]
            t = 0.0 if seg <= 0 else (target - cum[j]) / seg
            return interpolate(coords[j], coords[j + 1], t)
    return coords[-1]


def via_points(primary: RouteCandidate) -> list[LonLat]:
    """Perpendicular offsets from the fastest route's midpoint, nearest first, L/R alternating."""
    origin, dest = primary.coords[0], primary.coords[-1]
    straight = haversine_m(origin, dest)
    heading = bearing_deg(origin, dest)
    mid = point_along(primary.coords, 0.5)
    points: list[LonLat] = []
    for fraction in VIA_OFFSET_FRACTIONS:
        for side in (-90.0, 90.0):
            points.append(destination_point(mid, heading + side, straight * fraction))
    return points


def select_distinct(candidates: Sequence[RouteCandidate], wanted: int = 3) -> list[RouteCandidate]:
    """Pick up to ``wanted`` mutually distinct routes.

    ``candidates[0]`` (the routing engine's best route) is always kept. Remaining
    distinct candidates are preferred by (reasonable detour, shorter duration);
    OSRM's own alternatives and via routes compete on equal terms.
    """
    if not candidates:
        return []
    primary = candidates[0]
    chosen = [primary]
    base = max(primary.duration_s, 1.0)
    rest = sorted(
        candidates[1:],
        key=lambda c: (c.duration_s / base > MAX_PREFERRED_DETOUR_RATIO, c.duration_s),
    )
    for cand in rest:
        if len(chosen) >= wanted:
            break
        if len(cand.coords) < 2:
            continue
        if any(is_duplicate(cand, existing) for existing in chosen):
            continue
        chosen.append(cand)
    return chosen
