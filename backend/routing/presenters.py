"""Turn planner results into the JSON shapes returned by the API."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from .domain.geo import simplify
from .domain.risk import RiskLevel, thresholds_as_dict
from .domain.scoring import Comparison, Recommendation, RouteScore
from .domain.units import meters_to_miles
from .planner import (
    AssessedCheckpoint,
    Heatmap,
    IntervalAnalysis,
    RouteOption,
    TripPlan,
    corridor_lines,
    stale_warning,
)

# Display geometry: ~11 m tolerance keeps road shape while cutting payload ~10x.
DISPLAY_TOLERANCE_DEG = 0.0001
COMPARISON_PHRASES = {
    "no_travel_miles": "Fewer No Travel miles",
    "severe_miles": "Fewer Severe miles",
    "high_miles": "Fewer High miles",
    "avg_risk": "Lower average risk",
    "duration_s": "Faster",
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
        "drive_s": round(route.drive_s),
        "duration_s": round(route.trip_s),
        "stops": [
            {
                "kind": stop.kind,
                "mile": round(meters_to_miles(stop.distance_m), 1),
                "lon": round(stop.position[0], 5),
                "lat": round(stop.position[1], 5),
                "start": iso(stop.start),
                "end": iso(stop.end),
            }
            for stop in route.stops
        ],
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
        # Local zone at the checkpoint ("America/Denver"), for showing its ETA.
        "timezone": item.timezone,
        "elapsed_s": round(cp.elapsed_s),
        "segment_miles": [
            round(meters_to_miles(cp.segment_start_m), 2),
            round(meters_to_miles(cp.segment_end_m), 2),
        ],
        "weather": None
        if sample is None
        else {
            "valid_time": iso(sample.valid_time),
            # Rain and snow are totals for the hour ending here (it contains the ETA).
            "precip_hour_end": iso(sample.precip_end),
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
            text = (
                f"Ties with Route {comp.other_route_id} on risk and travel time; "
                f"Route {rec.route_id} is listed first by its letter."
            )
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


RISK_CRITERIA = frozenset({"no_travel_miles", "severe_miles", "high_miles", "avg_risk"})


def recommendation_summary(analysis: IntervalAnalysis) -> str:
    """One sentence saying how risk and travel time decided the recommendation."""
    rec = analysis.recommendation
    scores = {r.route.id: r.score for r in analysis.routes}
    winner = scores[rec.route_id]
    if not winner.drivable:
        return (
            "Every route crosses No Travel conditions at this departure. "
            f"Route {rec.route_id} has the fewest such miles; consider leaving later."
        )
    if len(scores) == 1:
        return "Only one route exists between these points."
    if not any(c.criterion in RISK_CRITERIA for c in rec.comparisons):
        levels = {s.max_level for s in scores.values()}
        same_risk = (
            "All routes are Low risk"
            if levels <= {RiskLevel.LOW, None}
            else "All routes carry the same weather risk"
        )
        tied = [f"Route {c.other_route_id}" for c in rec.comparisons if c.criterion is None]
        if tied:
            return (
                f"{same_risk}, and Route {rec.route_id} takes the same time as "
                f"{' and '.join(tied)}, so it is listed first by its letter."
            )
        return f"{same_risk}, so the fastest one is recommended."
    fastest = min(scores.values(), key=lambda s: s.duration_s)
    extra_s = winner.duration_s - fastest.duration_s
    if fastest.route_id == rec.route_id or round(extra_s) <= 0:
        return f"Route {rec.route_id} is both the lowest-risk and the fastest option."
    versus = next((c for c in rec.comparisons if c.other_route_id == fastest.route_id), None)
    why = f" {decisive_clause(versus)}" if versus and versus.criterion in RISK_CRITERIA else ""
    return (
        f"Route {rec.route_id} has the least weather risk.{why} It takes "
        f"{_fmt('duration_s', extra_s)} longer than the fastest route ({fastest.route_id}), "
        "and the risk rules rank safety before time."
    )


def decisive_clause(comp: Comparison) -> str:
    """The values that decided between the winner and ``comp``'s route, as a sentence."""
    w = _fmt(comp.criterion or "", comp.winner_value)
    o = _fmt(comp.criterion or "", comp.other_value)
    other = f"Route {comp.other_route_id}"
    if comp.criterion == "no_travel_miles":
        return f"It has {w} of No Travel conditions vs {o} on {other}."
    if comp.criterion == "severe_miles":
        return f"It has {w} of Severe conditions vs {o} on {other}."
    if comp.criterion == "high_miles":
        return f"Severe miles are equal; it has {w} of High conditions vs {o} on {other}."
    return (
        f"Severe and High miles are equal, so average risk decides: {w} vs {o} on {other} "
        "(0 = all Low, 4 = all No Travel), and even a small difference counts."
    )


def interval_json(analysis: IntervalAnalysis) -> dict[str, Any]:
    ranks = {rid: i + 1 for i, rid in enumerate(analysis.recommendation.ranking)}
    return {
        "interval_miles": analysis.interval_miles,
        "recommendation": {
            **recommendation_json(analysis.recommendation),
            "summary": recommendation_summary(analysis),
        },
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
            "hours_of_service": req.hours_of_service,
        },
        "routes": [route_json(r) for r in plan.routes],
        "analyses": {str(a.interval_miles): interval_json(a) for a in plan.analyses},
        "corridor": [_line(line) for line in corridor_lines(plan.routes)],
        # Where weather was fetched (domain.lattice); echoed back for the heatmap.
        "weather_grid": plan.lattice.as_dict(plan.mid_lat),
        "thresholds": thresholds_as_dict(),
        "scenario": plan.storm.as_dict() if plan.storm else None,
        "warnings": plan.warnings,
        "stats": {"weather_points": plan.weather_points, "stale_points": plan.stale_points},
    }


def heatmap_json(heatmap: Heatmap) -> dict[str, Any]:
    """Columnar arrays ([hour][point]) keep 49 h × ~250 nodes compact."""
    return {
        "points": _line(heatmap.grid.points),
        "grid": {"lon_step": heatmap.grid.lon_step_deg, "lat_step": heatmap.grid.lat_step_deg},
        "spacing_km": round(heatmap.grid.spacing_km, 2),
        "buffer_km": round(heatmap.grid.buffer_km, 1),
        "times": [iso(t) for t in heatmap.times],
        "wind_mph": [[_r(c.wind_mph, 1) for c in row] for row in heatmap.cells],
        "rain_in_hr": [[_r(c.rain_in_hr, 3) for c in row] for row in heatmap.cells],
        "snow_in_hr": [[_r(c.snow_in_hr, 3) for c in row] for row in heatmap.cells],
        "risk": [[c.level for c in row] for row in heatmap.cells],
        "thresholds": thresholds_as_dict(),
        "scenario": heatmap.storm.as_dict() if heatmap.storm else None,
        "warnings": [stale_warning(heatmap.stale_points)] if heatmap.stale_points else [],
    }
