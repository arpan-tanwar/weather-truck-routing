"""Route scoring and the lexicographic recommendation, one test per tie-break level."""

from __future__ import annotations

import pytest

from routing.domain.risk import RiskLevel
from routing.domain.scoring import RouteScore, ScoredSegment, recommend, score_route
from routing.domain.units import METERS_PER_MILE

L, M, H, S, NT = (
    RiskLevel.LOW,
    RiskLevel.MODERATE,
    RiskLevel.HIGH,
    RiskLevel.SEVERE,
    RiskLevel.NO_TRAVEL,
)
MI = METERS_PER_MILE


def seg(miles: float, level: RiskLevel | None) -> ScoredSegment:
    return ScoredSegment(miles * MI, level)


def make(
    route_id: str,
    segments: list[ScoredSegment],
    hours: float = 10.0,
) -> RouteScore:
    distance = sum(s.represented_m for s in segments)
    return score_route(route_id, segments, duration_s=hours * 3600, distance_m=distance)


class TestScoreRoute:
    def test_miles_per_level_and_average(self) -> None:
        s = make("A", [seg(50, L), seg(25, M), seg(15, H), seg(10, S)])
        assert s.miles(L) == pytest.approx(50)
        assert s.miles(M) == pytest.approx(25)
        assert s.miles(H) == pytest.approx(15)
        assert s.miles(S) == pytest.approx(10)
        assert s.miles(NT) == 0
        # (50*0 + 25*1 + 15*2 + 10*3) / 100
        assert s.avg_risk == pytest.approx(0.85)
        assert s.max_level == S
        assert s.drivable

    def test_no_travel_is_not_drivable(self) -> None:
        s = make("A", [seg(90, L), seg(10, NT)])
        assert not s.drivable
        assert s.avg_risk == pytest.approx(0.4)

    def test_unknown_miles_excluded_from_average(self) -> None:
        s = make("A", [seg(50, M), seg(50, None)])
        assert s.unknown_miles == pytest.approx(50)
        assert s.avg_risk == pytest.approx(1.0)

    def test_all_unknown(self) -> None:
        s = make("A", [seg(10, None)])
        assert s.avg_risk == 0
        assert s.max_level is None


class TestRecommendation:
    def test_no_travel_ranks_below_any_drivable_route(self) -> None:
        a = make("A", [seg(99, L), seg(1, NT)], hours=5)
        b = make("B", [seg(50, S), seg(50, H)], hours=20)
        rec = recommend([a, b])
        assert rec.route_id == "B"
        assert rec.decided_by == "no_travel_miles"

    def test_1_fewest_severe_miles(self) -> None:
        a = make("A", [seg(75, L), seg(25, S)], hours=8)
        b = make("B", [seg(50, L), seg(50, H)], hours=12)  # more High, but 0 Severe
        rec = recommend([a, b])
        assert rec.route_id == "B"
        assert rec.decided_by == "severe_miles"
        assert rec.comparisons[0].winner_value == 0
        assert rec.comparisons[0].other_value == 25

    def test_2_fewest_high_miles(self) -> None:
        a = make("A", [seg(80, L), seg(10, S), seg(10, H)], hours=8)
        b = make("B", [seg(85, M), seg(10, S), seg(5, H)], hours=12)
        rec = recommend([a, b])
        assert rec.route_id == "B"
        assert rec.decided_by == "high_miles"

    def test_3_lowest_average_risk(self) -> None:
        a = make("A", [seg(50, L), seg(50, M)], hours=8)  # avg 0.5
        b = make("B", [seg(80, L), seg(20, M)], hours=12)  # avg 0.2
        rec = recommend([a, b])
        assert rec.route_id == "B"
        assert rec.decided_by == "avg_risk"

    def test_4_shortest_travel_time(self) -> None:
        a = make("A", [seg(100, L)], hours=12)
        b = make("B", [seg(120, L)], hours=11)
        rec = recommend([a, b])
        assert rec.route_id == "B"
        assert rec.decided_by == "duration_s"

    def test_full_ranking_of_three(self) -> None:
        a = make("A", [seg(100, L)], hours=12)
        b = make("B", [seg(90, L), seg(10, H)], hours=9)
        c = make("C", [seg(95, L), seg(5, S)], hours=8)
        rec = recommend([c, b, a])
        assert rec.ranking == ["A", "B", "C"]
        assert [x.criterion for x in rec.comparisons] == ["high_miles", "severe_miles"]

    def test_severe_beats_avg_risk_and_time(self) -> None:
        # B has a much worse average and is slower, but fewer severe miles wins.
        a = make("A", [seg(99.5, L), seg(0.5, S)], hours=5)
        b = make("B", [seg(100, H)], hours=20)
        assert recommend([a, b]).route_id == "B"

    def test_float_noise_in_miles_is_a_tie(self) -> None:
        a = make("A", [seg(10.000001, S), seg(90, L)], hours=10)
        b = make("B", [seg(10.0, S), seg(90, L)], hours=9)
        rec = recommend([a, b])
        assert rec.route_id == "B"
        assert rec.decided_by == "duration_s"

    def test_complete_tie_keeps_input_order(self) -> None:
        a = make("A", [seg(100, L)], hours=10)
        b = make("B", [seg(100, L)], hours=10)
        rec = recommend([a, b])
        assert rec.route_id == "A"
        assert rec.comparisons[0].criterion is None

    def test_single_route(self) -> None:
        rec = recommend([make("A", [seg(10, L)])])
        assert rec.route_id == "A"
        assert rec.decided_by is None
        assert rec.comparisons == []

    def test_empty(self) -> None:
        with pytest.raises(ValueError, match="no routes"):
            recommend([])
