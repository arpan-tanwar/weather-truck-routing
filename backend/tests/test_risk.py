"""Every threshold boundary and load rule from the assessment table."""

from __future__ import annotations

import pytest

from routing.domain.risk import (
    LOAD_RULES,
    Conditions,
    RiskLevel,
    assess,
    classify_rain,
    classify_snow,
    classify_wind,
    thresholds_as_dict,
)

L, M, H, S, NT = (
    RiskLevel.LOW,
    RiskLevel.MODERATE,
    RiskLevel.HIGH,
    RiskLevel.SEVERE,
    RiskLevel.NO_TRAVEL,
)


@pytest.mark.parametrize(
    ("mph", "expected"),
    [
        (0, L),
        (24.0, L),
        (24.9, L),
        (24.999, L),
        (25.0, M),
        (30, M),
        (34.0, M),
        (34.9, M),
        (35.0, H),
        (44.0, H),
        (44.9, H),
        (45.0, S),
        (54.0, S),
        (54.9, S),
        (54.999, S),
        (55.0, NT),
        (70, NT),
    ],
)
def test_wind_thresholds(mph: float, expected: RiskLevel) -> None:
    assert classify_wind(mph) == expected


@pytest.mark.parametrize(
    ("in_hr", "expected"),
    [
        (0.0, L),
        (0.09, L),
        (0.0999, L),
        (0.10, M),
        (0.2499, M),
        (0.25, H),  # shared endpoint "0.10–0.25"/"0.25–0.50" → higher level
        (0.4999, H),
        (0.50, S),  # shared endpoint → higher level
        (0.75, S),
        (1.00, S),  # ">1.00" is No Travel, so exactly 1.00 stays Severe
        (1.0001, NT),
        (2.5, NT),
    ],
)
def test_rain_thresholds(in_hr: float, expected: RiskLevel) -> None:
    assert classify_rain(in_hr) == expected


@pytest.mark.parametrize(
    ("in_hr", "expected"),
    [
        (0.0, L),
        (0.49, L),
        (0.4999, L),
        (0.5, M),
        (0.99, M),
        (1.0, H),
        (1.99, H),
        (2.0, S),
        (2.5, S),
        (3.0, S),  # ">3.0" is No Travel, so exactly 3.0 stays Severe
        (3.0001, NT),
        (6.0, NT),
    ],
)
def test_snow_thresholds(in_hr: float, expected: RiskLevel) -> None:
    assert classify_snow(in_hr) == expected


def cond(wind: float = 0.0, rain: float = 0.0, snow: float = 0.0) -> Conditions:
    return Conditions(wind_mph=wind, rain_in_hr=rain, snow_in_hr=snow)


class TestOverallLevelIsMax:
    def test_all_low(self) -> None:
        a = assess(cond(10, 0.01, 0.1), load_lb=10_000)
        assert a.level == L
        assert a.triggered_by == ()

    def test_rain_dominates(self) -> None:
        a = assess(cond(26, 0.3, 0.0), load_lb=10_000)
        assert (a.wind_level, a.rain_level, a.level) == (M, H, H)
        assert a.triggered_by == ("rain",)

    def test_snow_dominates(self) -> None:
        a = assess(cond(10, 0.0, 2.5), load_lb=0)
        assert a.level == S
        assert a.triggered_by == ("snow",)

    def test_ties_report_every_factor(self) -> None:
        a = assess(cond(36, 0.3, 1.5), load_lb=0)
        assert a.level == H
        assert a.triggered_by == ("wind", "rain", "snow")

    def test_no_travel_from_rain_alone(self) -> None:
        assert assess(cond(0, 1.2, 0), load_lb=0).level == NT


class TestLoadRules:
    @pytest.mark.parametrize("load", [0, 1_000, 30_000, 40_000, 80_000])
    def test_wind_55_is_no_travel_for_any_load(self, load: float) -> None:
        assert assess(cond(55), load).level == NT
        assert assess(cond(60), load).level == NT

    @pytest.mark.parametrize(
        ("wind", "load", "expected"),
        [
            (45.0, 30_000, S),  # not > 30,000
            (45.0, 30_000.5, NT),
            (45.0, 30_001, NT),
            (50.0, 30_001, NT),
            (54.9, 30_001, NT),
            (54.9, 30_000, S),
            (44.9, 30_001, H),  # below 45 → rule 2 does not apply; rule 3 needs > 40k
            (44.9, 40_001, S),  # rule 3
        ],
    )
    def test_wind_45_54_over_30k(self, wind: float, load: float, expected: RiskLevel) -> None:
        assert assess(cond(wind), load).level == expected

    @pytest.mark.parametrize(
        ("wind", "load", "expected"),
        [
            (35.0, 40_000, H),  # not > 40,000
            (35.0, 40_001, S),
            (40.0, 40_001, S),
            (44.0, 40_001, S),
            (44.99, 40_001, S),
            (34.99, 40_001, M),  # below the 35 mph band
            (35.0, 39_999, H),
        ],
    )
    def test_wind_35_44_over_40k(self, wind: float, load: float, expected: RiskLevel) -> None:
        assert assess(cond(wind), load).level == expected

    def test_heaviest_load_at_45_uses_no_travel_rule_not_severe(self) -> None:
        a = assess(cond(45), 45_000)
        assert a.level == NT
        assert a.load_rule is not None
        assert a.load_rule.code == "wind_45_load_30k"
        assert a.triggered_by == ("load",)

    def test_load_rule_reported_when_it_escalates(self) -> None:
        a = assess(cond(36), 41_000)
        assert a.base_level == H
        assert a.level == S
        assert a.load_rule is not None
        assert a.load_rule.code == "wind_35_load_40k"

    def test_load_rule_never_reduces_level(self) -> None:
        # Severe snow + wind 36 with heavy load: rule gives Severe, level must stay Severe.
        a = assess(cond(36, snow=2.5), 41_000)
        assert a.level == S
        assert a.load_rule is None  # did not escalate anything
        # No Travel rain + rule 3 → still No Travel.
        assert assess(cond(36, rain=1.5), 41_000).level == NT

    def test_rules_have_exclusive_upper_wind_bounds(self) -> None:
        for rule in LOAD_RULES:
            if rule.max_wind_mph is not None:
                assert not rule.applies(rule.max_wind_mph, 1e9)
            assert rule.applies(rule.min_wind_mph, 1e9)


def test_level_order_and_labels() -> None:
    assert [lvl.label for lvl in RiskLevel] == ["Low", "Moderate", "High", "Severe", "No Travel"]
    assert [lvl.slug for lvl in RiskLevel] == ["low", "moderate", "high", "severe", "no_travel"]
    assert RiskLevel.from_slug("no_travel") is NT
    assert L < M < H < S < NT


def test_thresholds_serialization() -> None:
    data = thresholds_as_dict()
    assert data["wind"][0] == {"level": "moderate", "value": 25.0, "inclusive": True}
    assert data["rain"][-1] == {"level": "no_travel", "value": 1.0, "inclusive": False}
    assert data["snow"][-1] == {"level": "no_travel", "value": 3.0, "inclusive": False}
