"""Weather risk classification and load rules.

Pure, framework-free implementation of the assessment's risk table.

Boundary semantics (the spec table uses integer ranges such as "25–34", so we
define explicit, continuous boundaries; every one is covered by unit tests):

    Wind mph   Low < 25 <= Moderate < 35 <= High < 45 <= Severe < 55 <= No Travel
    Rain in/hr Low < 0.10 <= Moderate < 0.25 <= High < 0.50 <= Severe <= 1.00 < No Travel
    Snow in/hr Low < 0.5 <= Moderate < 1.0 <= High < 2.0 <= Severe <= 3.0 < No Travel

* Where two table ranges share an endpoint (e.g. rain "0.10–0.25" and
  "0.25–0.50") the shared value belongs to the *higher* level (conservative).
* "No Travel" for rain/snow is strictly greater than the Severe upper bound
  (">1.00", ">3.0"), so exactly 1.00 in/hr rain and 3.0 in/hr snow are Severe.
* Wind "≥55" is inclusive, so exactly 55 mph is No Travel.

Load rules (strict ``>`` on weight, wind bands as above) can only escalate a
checkpoint's level, never reduce it.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import IntEnum


class RiskLevel(IntEnum):
    """Ordered risk levels; the integer value doubles as the numeric risk score."""

    LOW = 0
    MODERATE = 1
    HIGH = 2
    SEVERE = 3
    NO_TRAVEL = 4

    @property
    def label(self) -> str:
        return _LABELS[self]

    @property
    def slug(self) -> str:
        return self.name.lower()

    @classmethod
    def from_slug(cls, slug: str) -> RiskLevel:
        return cls[slug.upper()]


_LABELS = {
    RiskLevel.LOW: "Low",
    RiskLevel.MODERATE: "Moderate",
    RiskLevel.HIGH: "High",
    RiskLevel.SEVERE: "Severe",
    RiskLevel.NO_TRAVEL: "No Travel",
}


@dataclass(frozen=True)
class Threshold:
    """Lower bound at which ``level`` starts."""

    level: RiskLevel
    value: float
    inclusive: bool = True

    def is_met_by(self, measurement: float) -> bool:
        return measurement >= self.value if self.inclusive else measurement > self.value


# Ordered from lowest to highest level. A measurement's level is the highest
# threshold it meets (or LOW if none).
WIND_THRESHOLDS_MPH: tuple[Threshold, ...] = (
    Threshold(RiskLevel.MODERATE, 25.0),
    Threshold(RiskLevel.HIGH, 35.0),
    Threshold(RiskLevel.SEVERE, 45.0),
    Threshold(RiskLevel.NO_TRAVEL, 55.0),
)
RAIN_THRESHOLDS_IN_HR: tuple[Threshold, ...] = (
    Threshold(RiskLevel.MODERATE, 0.10),
    Threshold(RiskLevel.HIGH, 0.25),
    Threshold(RiskLevel.SEVERE, 0.50),
    Threshold(RiskLevel.NO_TRAVEL, 1.00, inclusive=False),
)
SNOW_THRESHOLDS_IN_HR: tuple[Threshold, ...] = (
    Threshold(RiskLevel.MODERATE, 0.5),
    Threshold(RiskLevel.HIGH, 1.0),
    Threshold(RiskLevel.SEVERE, 2.0),
    Threshold(RiskLevel.NO_TRAVEL, 3.0, inclusive=False),
)

THRESHOLDS: dict[str, tuple[Threshold, ...]] = {
    "wind": WIND_THRESHOLDS_MPH,
    "rain": RAIN_THRESHOLDS_IN_HR,
    "snow": SNOW_THRESHOLDS_IN_HR,
}


def classify(measurement: float, thresholds: tuple[Threshold, ...]) -> RiskLevel:
    level = RiskLevel.LOW
    for threshold in thresholds:
        if threshold.is_met_by(measurement):
            level = threshold.level
    return level


def classify_wind(mph: float) -> RiskLevel:
    return classify(mph, WIND_THRESHOLDS_MPH)


def classify_rain(in_per_hr: float) -> RiskLevel:
    return classify(in_per_hr, RAIN_THRESHOLDS_IN_HR)


def classify_snow(in_per_hr: float) -> RiskLevel:
    return classify(in_per_hr, SNOW_THRESHOLDS_IN_HR)


@dataclass(frozen=True)
class LoadRule:
    """Escalates the level when wind is in ``[min_wind, max_wind)`` and load > ``min_load``."""

    code: str
    description: str
    min_wind_mph: float
    max_wind_mph: float | None
    min_load_lb_exclusive: float | None
    level: RiskLevel

    def applies(self, wind_mph: float, load_lb: float) -> bool:
        if wind_mph < self.min_wind_mph:
            return False
        if self.max_wind_mph is not None and wind_mph >= self.max_wind_mph:
            return False
        return self.min_load_lb_exclusive is None or load_lb > self.min_load_lb_exclusive


LOAD_RULES: tuple[LoadRule, ...] = (
    LoadRule(
        code="wind_55_any_load",
        description="Wind ≥ 55 mph → No Travel for any load",
        min_wind_mph=55.0,
        max_wind_mph=None,
        min_load_lb_exclusive=None,
        level=RiskLevel.NO_TRAVEL,
    ),
    LoadRule(
        code="wind_45_load_30k",
        description="Wind 45–54 mph with load > 30,000 lb → No Travel",
        min_wind_mph=45.0,
        max_wind_mph=55.0,
        min_load_lb_exclusive=30_000,
        level=RiskLevel.NO_TRAVEL,
    ),
    LoadRule(
        code="wind_35_load_40k",
        description="Wind 35–44 mph with load > 40,000 lb → Severe",
        min_wind_mph=35.0,
        max_wind_mph=45.0,
        min_load_lb_exclusive=40_000,
        level=RiskLevel.SEVERE,
    ),
)


@dataclass(frozen=True)
class Conditions:
    """Weather at a point/time in the units the risk table uses."""

    wind_mph: float
    rain_in_hr: float
    snow_in_hr: float


@dataclass(frozen=True)
class Assessment:
    level: RiskLevel
    wind_level: RiskLevel
    rain_level: RiskLevel
    snow_level: RiskLevel
    load_rule: LoadRule | None = None
    # Which inputs produced the final level ("wind", "rain", "snow", "load").
    triggered_by: tuple[str, ...] = field(default_factory=tuple)

    @property
    def base_level(self) -> RiskLevel:
        """Level from weather alone, before load rules."""
        return max(self.wind_level, self.rain_level, self.snow_level)


def assess(conditions: Conditions, load_lb: float) -> Assessment:
    """Classify a checkpoint: max across conditions, then escalate by load rules."""
    wind_level = classify_wind(conditions.wind_mph)
    rain_level = classify_rain(conditions.rain_in_hr)
    snow_level = classify_snow(conditions.snow_in_hr)
    base = max(wind_level, rain_level, snow_level)

    applied: LoadRule | None = None
    for rule in LOAD_RULES:
        escalates = rule.applies(conditions.wind_mph, load_lb) and rule.level > base
        if escalates and (applied is None or rule.level > applied.level):
            applied = rule

    level = applied.level if applied else base
    if applied is not None:
        triggered: tuple[str, ...] = ("load",)
    elif level == RiskLevel.LOW:
        triggered = ()
    else:
        triggered = tuple(
            name
            for name, lvl in (("wind", wind_level), ("rain", rain_level), ("snow", snow_level))
            if lvl == level
        )
    return Assessment(
        level=level,
        wind_level=wind_level,
        rain_level=rain_level,
        snow_level=snow_level,
        load_rule=applied,
        triggered_by=triggered,
    )


def thresholds_as_dict() -> dict[str, list[dict[str, object]]]:
    """Serializable view of the thresholds (used by the UI legend / heatmap scale)."""
    return {
        name: [
            {"level": t.level.slug, "value": t.value, "inclusive": t.inclusive} for t in thresholds
        ]
        for name, thresholds in THRESHOLDS.items()
    }
