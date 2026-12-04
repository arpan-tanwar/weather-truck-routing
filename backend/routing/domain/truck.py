"""Truck timing: a speed cap on the routing engine's car times, and rest stops.

The public OSRM server only has a **car** profile, whose free-flow speeds on
rural interstates reach 75–80 mph. A loaded truck does not drive that fast
(many states set lower truck limits and most fleets govern trucks at 62–68
mph), so every road segment's duration is stretched to at least its length at
``TRUCK_MAX_SPEED_MPH``. Slower segments (towns, ramps) keep OSRM's time.

``hos_stops`` adds a simplified version of the US hours-of-service rules for a
solo property-carrying driver (FMCSA 49 CFR 395.3):

- a ``BREAK_S`` (30 min) break once ``BREAK_AFTER_S`` (8 h) have been driven
  since the last break or rest;
- a ``REST_S`` (10 h) off-duty rest once ``DRIVING_LIMIT_S`` (11 h) have been
  driven since the last rest.

Simplifications: driving time stands in for on-duty time (no loading or fuel
stops, so the 14-hour window never binds before the 11-hour limit), the stop
is taken exactly where the limit is reached rather than at a truck stop, and
the weekly 60/70-hour limits are ignored (trips are at most a few days).
"""

from __future__ import annotations

import itertools
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

from .units import METERS_PER_MILE

TRUCK_MAX_SPEED_MPH = 65.0
BREAK_AFTER_S = 8 * 3600.0
BREAK_S = 30 * 60.0
DRIVING_LIMIT_S = 11 * 3600.0
REST_S = 10 * 3600.0

StopKind = Literal["break", "rest"]


def cap_speed(
    durations_s: Sequence[float],
    distances_m: Sequence[float],
    max_mph: float = TRUCK_MAX_SPEED_MPH,
) -> list[float]:
    """Per-segment durations no faster than ``max_mph``."""
    max_mps = max_mph * METERS_PER_MILE / 3600
    return [max(t, d / max_mps) for t, d in zip(durations_s, distances_m, strict=True)]


@dataclass(frozen=True)
class Stop:
    kind: StopKind
    driving_s: float  # driving time completed when the stop starts
    duration_s: float


def hos_stops(total_driving_s: float) -> list[Stop]:
    """The breaks and rests needed to drive ``total_driving_s`` (none after arrival)."""
    stops: list[Stop] = []
    for shift in itertools.count():
        shift_start = shift * DRIVING_LIMIT_S
        brk = shift_start + BREAK_AFTER_S
        if brk >= total_driving_s:
            break
        stops.append(Stop("break", brk, BREAK_S))
        rest = shift_start + DRIVING_LIMIT_S
        if rest >= total_driving_s:
            break
        stops.append(Stop("rest", rest, REST_S))
    return stops


def clock_s(driving_s: float, stops: Sequence[Stop]) -> float:
    """Time since departure at the moment ``driving_s`` of driving is completed.

    A point reached exactly when a limit is hit is reached *before* that stop.
    """
    return driving_s + sum(s.duration_s for s in stops if s.driving_s < driving_s)


def trip_s(total_driving_s: float, stops: Sequence[Stop]) -> float:
    return total_driving_s + sum(s.duration_s for s in stops)
