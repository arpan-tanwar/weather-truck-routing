"""Short, recognisable route names from the roads a route uses.

OSRM's own leg summary picks road *names* ("Dwight D. Eisenhower Highway",
"Purple Heart Trail"), which drivers rarely know a highway by. Each OSRM step
also carries the road's reference numbers (``"I 70; US 40"``), so a route is
named after its main highways instead:

1. Refs are normalised to the familiar form (``I 35E`` → ``I-35E``).
2. Where several refs share a stretch (concurrent highways), the stretch is
   credited to one of them: the highest class (Interstate, then US, then
   state), then the ref with the most total distance on the route.
3. Up to ``MAX_ROADS`` refs carrying at least ``MIN_SHARE`` of the route each
   are listed in the order the truck reaches them: ``via US-287, US-87, I-25``.
4. A route with no usable refs falls back to its longest named roads.

``distinct_names`` then makes sure two routes never share a label.
"""

from __future__ import annotations

import re
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass

MAX_ROADS = 3
MIN_SHARE = 0.08

_REF = re.compile(r"^\s*([A-Za-z]+)[\s-]*(\d+[A-Za-z]?)\b\s*(.*?)\s*$")


@dataclass(frozen=True)
class RoadStep:
    """One OSRM step: its reference numbers, its name and its length."""

    refs: tuple[str, ...]
    name: str
    distance_m: float


def normalize_ref(ref: str) -> str:
    """``"I 35E"`` → ``"I-35E"``, ``"us 287"`` → ``"US-287"``; anything else unchanged."""
    match = _REF.match(ref)
    if not match:
        return ref.strip()
    prefix, number, rest = match.groups()
    return f"{prefix.upper()}-{number.upper()}" + (f" {rest}" if rest else "")


def split_refs(raw: str | None) -> tuple[str, ...]:
    return tuple(normalize_ref(r) for r in (raw or "").split(";") if r.strip())


def road_class(ref: str) -> int:
    """0 Interstate, 1 US highway, 2 state/other numbered road."""
    prefix = ref.split("-", 1)[0]
    return {"I": 0, "US": 1}.get(prefix, 2)


def main_roads(steps: Sequence[RoadStep]) -> list[str]:
    """The route's main highways (by ref) in driving order; empty if it has none."""
    total = sum(s.distance_m for s in steps)
    if total <= 0:
        return []
    on_route: dict[str, float] = defaultdict(float)
    for step in steps:
        for ref in step.refs:
            on_route[ref] += step.distance_m
    credited: dict[str, float] = defaultdict(float)
    first_seen: dict[str, int] = {}
    for i, step in enumerate(steps):
        if not step.refs:
            continue
        best = min(step.refs, key=lambda r: (road_class(r), -on_route[r]))
        credited[best] += step.distance_m
        first_seen.setdefault(best, i)
    significant = [r for r, d in credited.items() if d >= MIN_SHARE * total]
    top = sorted(significant, key=lambda r: -credited[r])[:MAX_ROADS]
    return sorted(top, key=lambda r: first_seen[r])


def named_roads(steps: Sequence[RoadStep], limit: int = 2) -> list[str]:
    """Fallback: the longest named roads, in driving order."""
    length: dict[str, float] = defaultdict(float)
    first_seen: dict[str, int] = {}
    for i, step in enumerate(steps):
        if step.name:
            length[step.name] += step.distance_m
            first_seen.setdefault(step.name, i)
    top = sorted(length, key=lambda n: -length[n])[:limit]
    return sorted(top, key=lambda n: first_seen[n])


def route_roads(steps: Sequence[RoadStep]) -> list[str]:
    return main_roads(steps) or named_roads(steps)


def credited_refs(steps: Sequence[RoadStep]) -> dict[str, float]:
    """Distance per ref (every ref on a shared stretch counts), for tie-breaking labels."""
    out: dict[str, float] = defaultdict(float)
    for step in steps:
        for ref in step.refs:
            out[ref] += step.distance_m
    return dict(out)


def distinct_names(routes: Sequence[Sequence[RoadStep]]) -> list[list[str]]:
    """Road lists for several routes, adjusted so no two routes get the same label.

    When two routes would read the same (they share their main highways and
    differ on smaller roads), each colliding route also lists the longest road
    it uses that the others do not (in place of its third road, if it has three).
    """
    base = [route_roads(steps) for steps in routes]
    names = [list(n) for n in base]
    for i, mine in enumerate(base):
        clashes = [j for j, other in enumerate(base) if j != i and other == mine]
        if not clashes or not mine:
            continue
        others: set[str] = set()
        for j in clashes:
            others |= set(credited_refs(routes[j]))
        own = credited_refs(routes[i])
        unique = sorted((r for r in own if r not in others), key=lambda r: -own[r])
        if unique:
            order = _first_seen(routes[i])
            names[i] = sorted([*mine[: MAX_ROADS - 1], unique[0]], key=lambda r: order.get(r, 0))
    return names


def _first_seen(steps: Sequence[RoadStep]) -> dict[str, int]:
    seen: dict[str, int] = {}
    for i, step in enumerate(steps):
        for key in (*step.refs, step.name):
            seen.setdefault(key, i)
    return seen
