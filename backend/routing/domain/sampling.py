"""Checkpoint sampling along a route polyline.

Checkpoints are placed every ``interval`` miles of *cumulative haversine distance*
along the route geometry, starting at the origin (mile 0) and always including the
destination. Each checkpoint's ETA is interpolated from the routing engine's
per-segment durations, so slow urban stretches and fast interstates are timed
realistically rather than assuming a constant speed.

With hours-of-service stops (``domain.truck``), a checkpoint's ETA is its
driving time plus every break or rest taken before it.

Each checkpoint "owns" the stretch of road halfway to its neighbours
(``segment_start_m``..``segment_end_m``). These stretches tile the whole route
exactly, so per-level mileage always sums to the route length.
"""

from __future__ import annotations

import bisect
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Literal

from .geo import LonLat, cumulative_distances_m, interpolate
from .truck import Stop, clock_s
from .units import miles_to_meters

ALLOWED_INTERVALS_MILES: tuple[int, ...] = (10, 25, 50)

# A trailing remainder shorter than this does not get its own checkpoint in
# addition to the destination (avoids two checkpoints a few meters apart).
_ENDPOINT_EPSILON_M = 1.0

CheckpointKind = Literal["origin", "waypoint", "destination"]


@dataclass(frozen=True)
class Checkpoint:
    index: int
    kind: CheckpointKind
    distance_m: float
    position: LonLat
    elapsed_s: float  # driving time from the origin (stops excluded)
    eta: datetime  # departure + driving time + stops taken before this point
    segment_start_m: float
    segment_end_m: float

    @property
    def represented_m(self) -> float:
        return self.segment_end_m - self.segment_start_m


def _target_distances(total_m: float, interval_m: float) -> list[float]:
    if total_m <= _ENDPOINT_EPSILON_M:
        return [0.0]
    targets: list[float] = []
    k = 0
    while k * interval_m < total_m - _ENDPOINT_EPSILON_M:
        targets.append(k * interval_m)
        k += 1
    targets.append(total_m)
    return targets


def sample_checkpoints(
    coords: Sequence[LonLat],
    segment_durations_s: Sequence[float],
    interval_miles: float,
    departure: datetime,
    stops: Sequence[Stop] = (),
    cum_m: Sequence[float] | None = None,
) -> list[Checkpoint]:
    """Checkpoints every ``interval_miles``; ``cum_m`` (cumulative distance per
    vertex) may be passed when the caller already has it."""
    if len(coords) < 2:
        raise ValueError("route geometry needs at least two coordinates")
    if len(segment_durations_s) != len(coords) - 1:
        raise ValueError("expected one duration per geometry segment")
    if interval_miles <= 0:
        raise ValueError("interval must be positive")
    if departure.tzinfo is None:
        raise ValueError("departure must be timezone-aware")

    if cum_m is None:
        cum_m = cumulative_distances_m(coords)
    cum_s = [0.0]
    for d in segment_durations_s:
        cum_s.append(cum_s[-1] + max(0.0, d))
    total_m = cum_m[-1]

    targets = _target_distances(total_m, miles_to_meters(interval_miles))
    bounds = [0.0]
    bounds += [(targets[i] + targets[i + 1]) / 2 for i in range(len(targets) - 1)]
    bounds.append(total_m)

    checkpoints: list[Checkpoint] = []
    last = len(targets) - 1
    for i, target in enumerate(targets):
        # Segment j spans cum_m[j]..cum_m[j+1]; pick the last vertex at or before target.
        j = min(bisect.bisect_right(cum_m, target) - 1, len(coords) - 2)
        j = max(j, 0)
        seg_len = cum_m[j + 1] - cum_m[j]
        frac = 0.0 if seg_len <= 0 else min(1.0, max(0.0, (target - cum_m[j]) / seg_len))
        position = interpolate(coords[j], coords[j + 1], frac)
        elapsed = cum_s[j] + (cum_s[j + 1] - cum_s[j]) * frac
        if i == 0:
            kind: CheckpointKind = "origin"
            position, elapsed = coords[0], 0.0
        elif i == last:
            kind = "destination"
            position, elapsed = coords[-1], cum_s[-1]
        else:
            kind = "waypoint"
        checkpoints.append(
            Checkpoint(
                index=i,
                kind=kind,
                distance_m=target,
                position=position,
                elapsed_s=elapsed,
                eta=departure + timedelta(seconds=clock_s(elapsed, stops)),
                segment_start_m=bounds[i],
                segment_end_m=bounds[i + 1],
            )
        )
    return checkpoints


def locate(
    coords: Sequence[LonLat],
    segment_durations_s: Sequence[float],
    driving_s: float,
    cum_m: Sequence[float] | None = None,
) -> tuple[float, LonLat]:
    """Distance along the route (m) and position after ``driving_s`` of driving."""
    if cum_m is None:
        cum_m = cumulative_distances_m(coords)
    elapsed = 0.0
    for j, d in enumerate(segment_durations_s):
        d = max(0.0, d)
        if elapsed + d >= driving_s:
            frac = 0.0 if d <= 0 else (driving_s - elapsed) / d
            frac = min(1.0, max(0.0, frac))
            return (
                cum_m[j] + (cum_m[j + 1] - cum_m[j]) * frac,
                interpolate(coords[j], coords[j + 1], frac),
            )
        elapsed += d
    return cum_m[-1], coords[-1]
