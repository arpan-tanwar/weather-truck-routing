"""What-if scenarios: a synthetic storm cell overlaid on the real forecast.

On a calm day every route is Low risk, which makes the risk engine hard to
demonstrate. A scenario places one storm cell on the fastest route, centred
where (and when) that route's truck reaches the middle of the trip, and
overlays it on the *real* forecast before the normal pipeline runs: forecast
hour selection, classification, load rules, scoring and recommendation are all
unchanged. The response is flagged as simulated so the UI can say so loudly.

The cell is a smooth bump in space and time that drifts east-north-east::

    intensity(p, t) = exp(-d(p, centre(t))² / 2R²) · exp(-(t - t₀)² / 2T²)
    value           = max(real value, peak · intensity)

Using ``max`` means the storm never *reduces* real weather. With the peaks
below, the core exceeds the No Travel limit and the rings step down through
Severe, High and Moderate, so every level appears somewhere around the cell.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime

from .forecast import HourlyForecast
from .geo import LonLat

HOUR_S = 3600.0
KM_PER_DEG_LAT = 111.195


@dataclass(frozen=True)
class StormPreset:
    kind: str
    label: str
    variable: str  # HourlyForecast field the storm raises
    peak: float  # value at the core, in risk-table units
    unit: str


PRESETS: dict[str, StormPreset] = {
    "wind": StormPreset("wind", "High-wind front", "wind_mph", 62.0, "mph"),
    "rain": StormPreset("rain", "Thunderstorm line", "rain_in_hr", 1.3, "in/hr"),
    "snow": StormPreset("snow", "Blizzard", "snow_in_hr", 3.5, "in/hr"),
}

# Cell geometry and motion, shared by all presets.
DURATION_SIGMA_H = 5.0  # temporal half-width (1σ)
DRIFT_KMH = (22.0, 9.0)  # east, north: typical mid-latitude storm motion
MIN_RADIUS_KM = 40.0
MAX_RADIUS_KM = 160.0
RADIUS_FRACTION_OF_TRIP = 0.12
GUST_FACTOR = 1.3  # gusts shown in popups follow the synthetic wind


def radius_for_trip(trip_km: float) -> float:
    return min(MAX_RADIUS_KM, max(MIN_RADIUS_KM, RADIUS_FRACTION_OF_TRIP * trip_km))


@dataclass(frozen=True)
class Storm:
    """One synthetic storm cell. ``(lon, lat)`` is its centre at ``peak_time``."""

    kind: str
    lon: float
    lat: float
    peak_time: datetime
    radius_km: float

    @property
    def preset(self) -> StormPreset:
        return PRESETS[self.kind]

    def centre_at(self, t: float) -> LonLat:
        dt_h = (t - self.peak_time.timestamp()) / HOUR_S
        east_km, north_km = DRIFT_KMH[0] * dt_h, DRIFT_KMH[1] * dt_h
        lat = self.lat + north_km / KM_PER_DEG_LAT
        cos_lat = max(0.2, math.cos(math.radians(self.lat)))
        return (self.lon + east_km / (KM_PER_DEG_LAT * cos_lat), lat)

    def intensity(self, point: LonLat, t: float) -> float:
        """0–1 strength of the cell at ``point`` and Unix time ``t``."""
        dt_h = (t - self.peak_time.timestamp()) / HOUR_S
        temporal = math.exp(-(dt_h**2) / (2 * DURATION_SIGMA_H**2))
        if temporal < 1e-4:
            return 0.0
        clon, clat = self.centre_at(t)
        cos_lat = math.cos(math.radians((clat + point[1]) / 2))
        dx = (point[0] - clon) * KM_PER_DEG_LAT * cos_lat
        dy = (point[1] - clat) * KM_PER_DEG_LAT
        spatial = math.exp(-(dx * dx + dy * dy) / (2 * self.radius_km**2))
        return spatial * temporal

    def apply(self, forecast: HourlyForecast, point: LonLat) -> HourlyForecast:
        """The forecast at ``point`` with the storm overlaid (never lowers a value)."""
        preset = self.preset
        # Accumulations stamped T cover (T-1h, T]; evaluate the storm mid-bucket.
        offset = 0.0 if preset.variable == "wind_mph" else -HOUR_S / 2
        synthetic = [preset.peak * self.intensity(point, t + offset) for t in forecast.times]
        real = getattr(forecast, preset.variable)
        changes: dict[str, list[float | None]] = {
            preset.variable: _overlay(real, synthetic, digits=1 if preset.unit == "mph" else 4)
        }
        if preset.variable == "wind_mph":
            gusts = [s * GUST_FACTOR for s in synthetic]
            changes["gust_mph"] = _overlay(forecast.gust_mph, gusts, digits=1)
        return replace(forecast, **changes)

    def as_dict(self) -> dict[str, object]:
        preset = self.preset
        return {
            "kind": self.kind,
            "label": preset.label,
            "lon": round(self.lon, 4),
            "lat": round(self.lat, 4),
            "peak_time": self.peak_time.astimezone(UTC).isoformat().replace("+00:00", "Z"),
            "radius_km": round(self.radius_km, 1),
            "peak": preset.peak,
            "unit": preset.unit,
        }


def _overlay(
    real: Sequence[float | None], synthetic: Sequence[float], digits: int
) -> list[float | None]:
    out: list[float | None] = []
    for r, s in zip(real, synthetic, strict=True):
        if r is None:
            out.append(None)  # no real forecast (beyond horizon): stay unknown
        else:
            out.append(max(r, round(s, digits)))
    return out


def apply_storm(
    storm: Storm | None, forecasts: dict[LonLat, HourlyForecast]
) -> dict[LonLat, HourlyForecast]:
    if storm is None:
        return forecasts
    return {p: storm.apply(fc, p) for p, fc in forecasts.items()}


def place_storm(kind: str, anchor: LonLat, anchor_time: datetime, trip_km: float) -> Storm:
    """A storm of ``kind`` peaking at ``anchor`` exactly when the truck gets there."""
    if kind not in PRESETS:
        raise ValueError(f"unknown scenario {kind!r}")
    return Storm(
        kind=kind,
        lon=anchor[0],
        lat=anchor[1],
        peak_time=anchor_time.astimezone(UTC),
        radius_km=radius_for_trip(trip_km),
    )
