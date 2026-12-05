"""The one-sentence explanation of how risk and travel time decided the recommendation."""

from __future__ import annotations

import pytest

from routing.domain.risk import RiskLevel
from routing.domain.routes import RouteCandidate
from routing.domain.scoring import ScoredSegment, recommend, score_route
from routing.planner import IntervalAnalysis, RouteAnalysis, RouteOption
from routing.presenters import interval_json, recommendation_summary

MILE = 1609.344


def analysis(*routes: tuple[str, float, list[RiskLevel]]) -> IntervalAnalysis:
    """Routes as (id, hours, level per 10-mile checkpoint)."""
    analyses = []
    for rid, hours, levels in routes:
        cand = RouteCandidate(
            coords=[(0, 0), (1, 0)],
            segment_durations_s=[hours * 3600],
            segment_distances_m=[len(levels) * 10 * MILE],
        )
        score = score_route(
            rid, [ScoredSegment(10 * MILE, lvl) for lvl in levels], hours * 3600, 1.0
        )
        analyses.append(RouteAnalysis(RouteOption(rid, cand), [], score))
    return IntervalAnalysis(10, analyses, recommend([a.score for a in analyses]))


L, M, H, S, N = (
    RiskLevel.LOW,
    RiskLevel.MODERATE,
    RiskLevel.HIGH,
    RiskLevel.SEVERE,
    RiskLevel.NO_TRAVEL,
)


@pytest.mark.parametrize(
    ("routes", "expected"),
    [
        (
            [("A", 4, [L, L]), ("B", 5, [L, L]), ("C", 6, [L, L])],
            "All routes are Low risk, so the fastest one is recommended.",
        ),
        (
            [("A", 4, [M, L]), ("B", 5, [L, M])],
            "All routes carry the same weather risk, so the fastest one is recommended.",
        ),
        (
            [("A", 4, [L, S]), ("B", 5.5, [L, L])],
            "Route B has the least weather risk. It has 0.0 mi of Severe conditions vs "
            "10.0 mi on Route A. It takes 1h 30m longer than the fastest route (A), and the "
            "risk rules rank safety before time.",
        ),
        (
            [("A", 4, [L, H]), ("B", 5, [L, L])],
            "Route B has the least weather risk. Severe miles are equal; it has 0.0 mi of "
            "High conditions vs 10.0 mi on Route A. It takes 1h 00m longer than the fastest "
            "route (A), and the risk rules rank safety before time.",
        ),
        (
            # The reviewer's 'flip': B wins on a tiny average-risk difference.
            [("A", 4, [L] * 49 + [M]), ("B", 4.5, [L] * 50)],
            "Route B has the least weather risk. Severe and High miles are equal, so average "
            "risk decides: 0.00 vs 0.02 on Route A (0 = all Low, 4 = all No Travel), and even "
            "a small difference counts. It takes 0h 30m longer than the fastest route (A), "
            "and the risk rules rank safety before time.",
        ),
        (
            [("A", 4, [L, L]), ("B", 5, [L, H])],
            "Route A is both the lowest-risk and the fastest option.",
        ),
        (
            [("A", 4, [N, L]), ("B", 5, [N, N])],
            "Every route crosses No Travel conditions at this departure. Route A has the "
            "fewest such miles; consider leaving later.",
        ),
        ([("A", 4, [L])], "Only one route exists between these points."),
        (
            # A full tie, travel time included: "the fastest" would be wrong.
            [("A", 4, [L, L]), ("B", 4, [L, L]), ("C", 5, [L, L])],
            "All routes are Low risk, and Route A takes the same time as Route B, so it is "
            "listed first by its letter.",
        ),
        (
            [("A", 4, [M, L]), ("B", 4, [L, M]), ("C", 4, [M, L])],
            "All routes carry the same weather risk, and Route A takes the same time as "
            "Route B and Route C, so it is listed first by its letter.",
        ),
    ],
)
def test_summary(routes: list[tuple[str, float, list[RiskLevel]]], expected: str) -> None:
    assert recommendation_summary(analysis(*routes)) == expected


def test_summary_is_part_of_the_response() -> None:
    body = interval_json(analysis(("A", 4, [L]), ("B", 5, [L])))
    assert body["recommendation"]["summary"].startswith("All routes are Low risk")
    assert body["recommendation"]["route_id"] == "A"


def test_full_tie_comparison_text() -> None:
    body = interval_json(analysis(("A", 4, [L]), ("B", 4, [L])))
    (comparison,) = body["recommendation"]["comparisons"]
    assert comparison["criterion"] is None
    assert comparison["text"] == (
        "Ties with Route B on risk and travel time; Route A is listed first by its letter."
    )
