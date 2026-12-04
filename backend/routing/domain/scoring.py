"""Route scoring and recommendation.

Per route we compute the miles at each risk level (each checkpoint contributes
the stretch of road it represents, see ``sampling``), the distance-weighted mean
risk score (Low=0 … No Travel=4) and the travel time.

Recommendation is lexicographic, following the spec, with one pre-criterion:

0. Fewest **No Travel** miles. The spec lists No Travel as worse than Severe but
   does not rank it; a route with any No Travel mile is flagged *not drivable* and
   must never beat a drivable one.
1. Fewest **Severe** miles
2. Fewest **High** miles
3. Lowest **average risk**
4. Shortest **travel time**

Miles are compared at 0.1 mi resolution and average risk at 0.01 so float noise
never decides a recommendation; travel time is compared to the second.
Checkpoints without forecast data (beyond the horizon) count as "unknown"
miles; they are excluded from the average and surfaced as a warning.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field

from .risk import RiskLevel
from .units import meters_to_miles

MILES_RESOLUTION = 1  # decimals
AVG_RISK_RESOLUTION = 2  # decimals


@dataclass(frozen=True)
class ScoredSegment:
    """A checkpoint's represented stretch and its level (``None`` = no forecast)."""

    represented_m: float
    level: RiskLevel | None


@dataclass(frozen=True)
class RouteScore:
    route_id: str
    duration_s: float
    distance_m: float
    miles_by_level: dict[RiskLevel, float]
    unknown_miles: float
    avg_risk: float
    max_level: RiskLevel | None

    @property
    def drivable(self) -> bool:
        return self.miles_by_level[RiskLevel.NO_TRAVEL] == 0

    def miles(self, level: RiskLevel) -> float:
        return self.miles_by_level[level]

    def ranking_key(self) -> tuple[float, float, float, float, int]:
        return (
            round(self.miles(RiskLevel.NO_TRAVEL), MILES_RESOLUTION),
            round(self.miles(RiskLevel.SEVERE), MILES_RESOLUTION),
            round(self.miles(RiskLevel.HIGH), MILES_RESOLUTION),
            round(self.avg_risk, AVG_RISK_RESOLUTION),
            round(self.duration_s),
        )


def score_route(
    route_id: str,
    segments: Sequence[ScoredSegment],
    duration_s: float,
    distance_m: float,
) -> RouteScore:
    meters: dict[RiskLevel, float] = dict.fromkeys(RiskLevel, 0.0)
    unknown_m = 0.0
    weighted = 0.0
    for seg in segments:
        if seg.level is None:
            unknown_m += seg.represented_m
            continue
        meters[seg.level] += seg.represented_m
        weighted += seg.represented_m * int(seg.level)
    known_m = sum(meters.values())
    levels = [s.level for s in segments if s.level is not None]
    return RouteScore(
        route_id=route_id,
        duration_s=duration_s,
        distance_m=distance_m,
        miles_by_level={lvl: meters_to_miles(m) for lvl, m in meters.items()},
        unknown_miles=meters_to_miles(unknown_m),
        avg_risk=weighted / known_m if known_m > 0 else 0.0,
        max_level=max(levels) if levels else None,
    )


# (criterion key, human label, accessor) in decision order.
CRITERIA: tuple[tuple[str, str], ...] = (
    ("no_travel_miles", "No Travel miles"),
    ("severe_miles", "Severe miles"),
    ("high_miles", "High miles"),
    ("avg_risk", "average risk"),
    ("duration_s", "travel time"),
)


@dataclass(frozen=True)
class Comparison:
    """Why ``winner`` beat ``other``: the first criterion where they differ."""

    other_route_id: str
    criterion: str | None  # None means fully tied (winner kept by input order)
    winner_value: float | None
    other_value: float | None


@dataclass(frozen=True)
class Recommendation:
    route_id: str
    ranking: list[str]
    decided_by: str | None
    comparisons: list[Comparison] = field(default_factory=list)


def recommend(scores: Sequence[RouteScore]) -> Recommendation:
    """Rank routes and explain the result. Ties keep the input order (stable sort)."""
    if not scores:
        raise ValueError("no routes to recommend")
    ranked = sorted(scores, key=lambda s: s.ranking_key())
    winner = ranked[0]
    comparisons: list[Comparison] = []
    for other in ranked[1:]:
        wk, ok = winner.ranking_key(), other.ranking_key()
        criterion = None
        wv = ov = None
        for (name, _label), a, b in zip(CRITERIA, wk, ok, strict=True):
            if a != b:
                criterion, wv, ov = name, a, b
                break
        comparisons.append(Comparison(other.route_id, criterion, wv, ov))
    # The decisive criterion for the recommendation is the one separating #1 from #2.
    decided_by = comparisons[0].criterion if comparisons else None
    return Recommendation(
        route_id=winner.route_id,
        ranking=[s.route_id for s in ranked],
        decided_by=decided_by,
        comparisons=comparisons,
    )
