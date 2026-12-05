"""Guaranteeing three *distinct* route options.

The public OSRM server often returns fewer alternatives than requested. We fill
the gap with "via" routes: OSRM is asked to route origin → via → destination
where the via point sits on a perpendicular offset from the fastest route
(left/right, at several positions and distances). Forcing a route through a
point can produce something no driver would take, so via routes are checked:

- exact there-and-back spurs (repeated coordinates) are cut out;
- a route that still **turns back** on itself (heading reverses by at least
  ``TURN_BACK_DEG`` across ``TURN_BACK_WINDOW_M`` of road either side of a
  point) is rejected: that is the apex of a detour made only to touch the via
  point, and it shows on the map as a zig-zag;
- a candidate that mostly re-uses a chosen route is rejected (see
  ``too_similar``).
"""

from __future__ import annotations

import bisect
from collections.abc import Sequence
from dataclasses import dataclass, field, replace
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
from .naming import RoadStep

RouteSource = Literal["primary", "alternative", "via"]

DUPLICATE_OVERLAP = 0.9
# A candidate sharing at least this much of its length with a chosen route must
# have at least ``MIN_UNIQUE_M`` of road of its own to count as a different route
# (about two weather-lattice cells, so its weather can actually differ).
SIMILAR_OVERLAP = 0.8
MIN_UNIQUE_M = 20_000.0
OVERLAP_TOLERANCE_M = 120.0
OVERLAP_SAMPLE_SPACING_M = 1_000.0
# Very long routes are sampled more sparsely (at most this many points), which keeps
# the comparison fast while each sample still stands for only a few km of road.
OVERLAP_MAX_SAMPLES = 2_000
TURN_BACK_DEG = 120.0
# The heading change is measured with chords of both lengths and must reach
# TURN_BACK_DEG with each, so it is a reversal of the route, not a ramp or a bend.
TURN_BACK_WINDOWS_M: tuple[float, ...] = (1_000.0, 2_000.0)
# How far along the route from the via vertex a turn-back is looked for.
TURN_BACK_SEARCH_M = 3_000.0
# (position along the fastest route, offset as a fraction of the straight-line
# trip length), tried in this order, each to the left and to the right.
VIA_PLAN: tuple[tuple[float, float], ...] = (
    (0.5, 0.15),
    (0.5, 0.3),
    (1 / 3, 0.2),
    (2 / 3, 0.2),
    (0.5, 0.45),
)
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
    # Vertex where the route touches its via point (None: no via, or unknown).
    via_index: int | None = None
    # The roads driven, step by step (for naming the route).
    road_steps: tuple[RoadStep, ...] = ()
    _index: SegmentIndex | None = field(default=None, repr=False, compare=False)
    _cum_m: list[float] | None = field(default=None, repr=False, compare=False)

    @property
    def duration_s(self) -> float:
        return sum(self.segment_durations_s)

    @property
    def cum_m(self) -> list[float]:
        """Cumulative distance at each vertex, computed once per geometry."""
        if self._cum_m is None:
            self._cum_m = cumulative_distances_m(self.coords)
        return self._cum_m

    @property
    def distance_m(self) -> float:
        """Haversine length of the geometry: the same measure checkpoint mileage uses,
        so per-level miles always add up to the displayed route distance."""
        return self.cum_m[-1] if len(self.coords) > 1 else 0.0

    @property
    def index(self) -> SegmentIndex:
        if self._index is None:
            self._index = SegmentIndex([self.coords], cell_deg=0.02)
        return self._index


def remove_loops(candidate: RouteCandidate) -> RouteCandidate:
    """Cut out closed loops (e.g. the U-turn spur OSRM makes to touch a via point).

    OSRM emits identical node coordinates when a route revisits a node, so any
    repeated coordinate marks a loop; everything between the two visits is dropped
    together with its per-segment durations/distances. If the via vertex was
    inside a removed loop, ``via_index`` moves to the vertex where it was cut.
    """
    coords = candidate.coords
    kept: list[int] = [0]  # original index of each output vertex
    durs: list[float] = []
    dists: list[float] = []
    seen: dict[LonLat, int] = {coords[0]: 0}
    for i in range(1, len(coords)):
        c = coords[i]
        j = seen.get(c)
        if j is not None:
            for removed in kept[j + 1 :]:
                seen.pop(coords[removed], None)
            del kept[j + 1 :]
            del durs[j:]
            del dists[j:]
            continue
        kept.append(i)
        durs.append(candidate.segment_durations_s[i - 1])
        dists.append(candidate.segment_distances_m[i - 1])
        seen[c] = len(kept) - 1
    via_index = None
    if candidate.via_index is not None:
        via_index = bisect.bisect_right(kept, candidate.via_index) - 1
    return replace(
        candidate,
        coords=[coords[k] for k in kept],
        segment_durations_s=durs,
        segment_distances_m=dists,
        via_index=via_index,
        _index=None,
        _cum_m=None,
    )


def resample(
    coords: Sequence[LonLat], spacing_m: float, cum: Sequence[float] | None = None
) -> list[LonLat]:
    """Points every ``spacing_m`` along the polyline (always includes both ends)."""
    if len(coords) < 2:
        return list(coords)
    cum = cum if cum is not None else cumulative_distances_m(coords)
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
    spacing = max(OVERLAP_SAMPLE_SPACING_M, a.distance_m / OVERLAP_MAX_SAMPLES)
    samples = resample(a.coords, spacing, a.cum_m)
    if not samples:
        return 0.0
    near = sum(
        1 for p in samples if b.index.distance_m(p, OVERLAP_TOLERANCE_M) <= OVERLAP_TOLERANCE_M
    )
    return near / len(samples)


def _point_at(coords: Sequence[LonLat], cum: Sequence[float], target_m: float) -> LonLat:
    j = min(max(bisect.bisect_right(cum, target_m) - 1, 0), len(coords) - 2)
    seg = cum[j + 1] - cum[j]
    t = 0.0 if seg <= 0 else min(1.0, max(0.0, (target_m - cum[j]) / seg))
    return interpolate(coords[j], coords[j + 1], t)


def point_along(
    coords: Sequence[LonLat], fraction: float, cum: Sequence[float] | None = None
) -> LonLat:
    if len(coords) < 2:
        return coords[0]
    cum = cum if cum is not None else cumulative_distances_m(coords)
    return _point_at(coords, cum, cum[-1] * fraction)


def via_points(primary: RouteCandidate) -> list[LonLat]:
    """Perpendicular offsets from the fastest route (``VIA_PLAN`` order), L/R alternating."""
    origin, dest = primary.coords[0], primary.coords[-1]
    straight = haversine_m(origin, dest)
    heading = bearing_deg(origin, dest)
    points: list[LonLat] = []
    for position, fraction in VIA_PLAN:
        anchor = point_along(primary.coords, position, primary.cum_m)
        for side in (-90.0, 90.0):
            points.append(destination_point(anchor, heading + side, straight * fraction))
    return points


def turn_deg(coords: Sequence[LonLat], cum: Sequence[float], i: int, window_m: float) -> float:
    """Heading change at vertex ``i`` between the ``window_m`` of road before and after it.

    Chords over a window ignore the small wiggles of a road polyline and show
    where the route as a whole changes direction. Returns 0 near the ends, or
    where a chord is much shorter than the window (a loop has no heading).
    """
    if cum[i] < window_m or cum[-1] - cum[i] < window_m:
        return 0.0
    before = _point_at(coords, cum, cum[i] - window_m)
    after = _point_at(coords, cum, cum[i] + window_m)
    here = coords[i]
    if min(haversine_m(before, here), haversine_m(here, after)) < 0.25 * window_m:
        return 0.0
    return abs((bearing_deg(here, after) - bearing_deg(before, here) + 180) % 360 - 180)


def turns_back_at_via(candidate: RouteCandidate) -> bool:
    """Whether the route reverses direction where it touches its via point.

    That reversal is the apex of a detour made only to visit the via point (on
    the map, a zig-zag off the main road). Only the stretch within
    ``TURN_BACK_SEARCH_M`` of the via vertex is checked, so ordinary hairpins
    elsewhere on the route never disqualify it.
    """
    v = candidate.via_index
    coords = candidate.coords
    if v is None or not 0 <= v < len(coords):
        return False
    cum = candidate.cum_m
    for i in range(len(coords)):
        if abs(cum[i] - cum[v]) > TURN_BACK_SEARCH_M:
            continue
        if min(turn_deg(coords, cum, i, w) for w in TURN_BACK_WINDOWS_M) >= TURN_BACK_DEG:
            return True
    return False


def clean_via(candidate: RouteCandidate) -> RouteCandidate | None:
    """A via route with exact spurs cut out, or ``None`` if it turns back at the via."""
    cleaned = remove_loops(candidate)
    if len(cleaned.coords) < 2 or turns_back_at_via(cleaned):
        return None
    return cleaned


def too_similar(candidate: RouteCandidate, chosen: RouteCandidate) -> bool:
    """Whether ``candidate`` adds too little road of its own next to ``chosen``."""
    shared = overlap_fraction(candidate, chosen)
    if shared >= DUPLICATE_OVERLAP and overlap_fraction(chosen, candidate) >= DUPLICATE_OVERLAP:
        return True
    return shared >= SIMILAR_OVERLAP and (1 - shared) * candidate.distance_m < MIN_UNIQUE_M


def select_distinct(candidates: Sequence[RouteCandidate], wanted: int = 3) -> list[RouteCandidate]:
    """Pick up to ``wanted`` mutually distinct routes.

    ``candidates[0]`` (the routing engine's best route) is always kept. Remaining
    candidates that are not ``too_similar`` to an already chosen one are preferred
    by (reasonable detour, shorter duration); OSRM's own alternatives and via
    routes compete on equal terms.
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
        if any(too_similar(cand, existing) for existing in chosen):
            continue
        chosen.append(cand)
    return chosen
