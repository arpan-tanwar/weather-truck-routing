"""Turn planner results into the JSON shapes returned by the API."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from .domain.geo import simplify
from .domain.risk import RiskLevel, thresholds_as_dict
from .domain.scoring import Recommendation, RouteScore
from .domain.units import meters_to_miles
from .planner import (
    AssessedCheckpoint,
    Heatmap,
    IntervalAnalysis,
    RouteOption,
    TripPlan,
    corridor_lines,
)

# Display geometry: ~11 m tolerance keeps road shape while cutting payload ~10x.
DISPLAY_TOLERANCE_DEG = 0.0001
COMPARISON_PHRASES = {
    "no_travel_miles": "Fewer No Travel miles",
    "severe_miles": "Fewer Severe miles",
    "high_miles": "Fewer High miles",
    "avg_risk": "Lower average risk",
    "duration_s": "Shorter travel time",
}


def iso(t: datetime) -> str:
    return t.astimezone(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _r(value: float | None, digits: int) -> float | None:
    return None if value is None else round(value, digits)


def _line(coords: list[tuple[float, float]]) -> list[list[float]]:
    return [[round(lon, 5), round(lat, 5)] for lon, lat in coords]


def route_json(route: RouteOption) -> dict[str, Any]:
    c = route.candidate
    return {
        "id": route.id,
        "name": route.name,
        "summary": c.summary,
        "source": c.source,
        "tags": route.tags,
        "distance_mi": round(meters_to_miles(c.distance_m), 1),
        "duration_s": round(c.duration_s),
        "geometry": _line(simplify(c.coords, DISPLAY_TOLERANCE_DEG)),
    }


def checkpoint_json(item: AssessedCheckpoint) -> dict[str, Any]:
    cp, sample, assessment = item.checkpoint, item.sample, item.assessment
    risk: dict[str, Any] | None = None
    if assessment is not None:
        risk = {
            "level": assessment.level.slug,
            "score": int(assessment.level),
            "label": assessment.level.label,
            "factors": {
                "wind": assessment.wind_level.slug,
                "rain": assessment.rain_level.slug,
                "snow": assessment.snow_level.slug,
            },
            "triggered_by": list(assessment.triggered_by),
            "load_rule": assessment.load_rule.description if assessment.load_rule else None,
        }
    return {
        "index": cp.index,
        "kind": cp.kind,
        "mile": round(meters_to_miles(cp.distance_m), 2),
        "lon": round(cp.position[0], 5),
        "lat": round(cp.position[1], 5),
        "eta": iso(cp.eta),
        "elapsed_s": round(cp.elapsed_s),
        "segment_miles": [
            round(meters_to_miles(cp.segment_start_m), 2),
            round(meters_to_miles(cp.segment_end_m), 2),
        ],
        "weather": None
        if sample is None
        else {
            "valid_time": iso(sample.valid_time),
            "wind_mph": _r(sample.wind_mph, 1),
            "gust_mph": _r(sample.gust_mph, 1),
            "rain_in_hr": _r(sample.rain_in_hr, 3),
            "snow_in_hr": _r(sample.snow_in_hr, 3),
            "temp_f": _r(sample.temp_f, 0),
        },
        "risk": risk,
    }


def summary_json(score: RouteScore, rank: int) -> dict[str, Any]:
    miles = {lvl.slug: round(score.miles(lvl), 1) for lvl in RiskLevel}
    miles["unknown"] = round(score.unknown_miles, 1)
    return {
        "rank": rank,
        "distance_mi": round(meters_to_miles(score.distance_m), 1),
        "duration_s": round(score.duration_s),
        "miles_by_level": miles,
        "avg_risk": round(score.avg_risk, 2),
        "max_level": score.max_level.slug if score.max_level is not None else None,
        "drivable": score.drivable,
    }


def _fmt(criterion: str, value: float | None) -> str:
    if value is None:
        return "—"
    if criterion == "duration_s":
        minutes = round(value / 60)
        return f"{minutes // 60}h {minutes % 60:02d}m"
    if criterion == "avg_risk":
        return f"{value:.2f}"
    return f"{value:.1f} mi"


def recommendation_json(rec: Recommendation) -> dict[str, Any]:
    comparisons = []
    for comp in rec.comparisons:
        if comp.criterion is None:
            text = f"Tied with Route {comp.other_route_id} on every criterion."
        else:
            text = (
                f"{COMPARISON_PHRASES[comp.criterion]} than Route {comp.other_route_id}: "
                f"{_fmt(comp.criterion, comp.winner_value)} vs "
                f"{_fmt(comp.criterion, comp.other_value)}"
            )
        comparisons.append(
            {
                "route_id": comp.other_route_id,
                "criterion": comp.criterion,
                "winner_value": comp.winner_value,
                "other_value": comp.other_value,
                "text": text,
            }
        )
    return {
        "route_id": rec.route_id,
        "ranking": rec.ranking,
        "decided_by": rec.decided_by,
        "comparisons": comparisons,
    }


def interval_json(analysis: IntervalAnalysis) -> dict[str, Any]:
    ranks = {rid: i + 1 for i, rid in enumerate(analysis.recommendation.ranking)}
    return {
        "interval_miles": analysis.interval_miles,
        "recommendation": recommendation_json(analysis.recommendation),
        "routes": {
            r.route.id: {
                "summary": summary_json(r.score, ranks[r.route.id]),
                "checkpoints": [checkpoint_json(c) for c in r.checkpoints],
            }
            for r in analysis.routes
        },
    }


def plan_json(plan: TripPlan) -> dict[str, Any]:
    req = plan.request
    return {
        "request": {
            "origin": {"label": req.origin.label, "lat": req.origin.lat, "lon": req.origin.lon},
            "destination": {
                "label": req.destination.label,
                "lat": req.destination.lat,
                "lon": req.destination.lon,
            },
            "departure": iso(req.departure),
            "load_weight_lb": req.load_lb,
            "intervals_miles": list(req.intervals),
        },
        "routes": [route_json(r) for r in plan.routes],
        "analyses": {str(a.interval_miles): interval_json(a) for a in plan.analyses},
        "corridor": [_line(line) for line in corridor_lines(plan.routes)],
        "thresholds": thresholds_as_dict(),
        "warnings": plan.warnings,
        "stats": {"weather_points": plan.weather_points},
    }


def heatmap_json(heatmap: Heatmap) -> dict[str, Any]:
    """Columnar arrays ([hour][point]) keep 49 h × ~250 nodes compact."""
    return {
        "points": _line(heatmap.grid.points),
        "spacing_km": round(heatmap.grid.spacing_km, 2),
        "buffer_km": round(heatmap.grid.buffer_km, 1),
        "times": [iso(t) for t in heatmap.times],
        "wind_mph": [[_r(c.wind_mph, 1) for c in row] for row in heatmap.cells],
        "rain_in_hr": [[_r(c.rain_in_hr, 3) for c in row] for row in heatmap.cells],
        "snow_in_hr": [[_r(c.snow_in_hr, 3) for c in row] for row in heatmap.cells],
        "risk": [[c.level for c in row] for row in heatmap.cells],
        "thresholds": thresholds_as_dict(),
    }
