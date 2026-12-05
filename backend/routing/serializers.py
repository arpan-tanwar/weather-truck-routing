"""Request validation."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from rest_framework import serializers

from .domain.lattice import UNIT_DEG, Lattice
from .domain.sampling import ALLOWED_INTERVALS_MILES
from .domain.scenario import MAX_RADIUS_KM, MIN_RADIUS_KM, PRESETS, Storm
from .services.geocoding import in_north_america

MAX_LOAD_LB = 100_000
DEPARTURE_PAST_GRACE = timedelta(minutes=15)
# The heatmap is requested for a plan's departure, possibly long after the plan
# was made ("leave now", then Retry an hour later), so it accepts older ones.
HEATMAP_PAST_GRACE = timedelta(hours=6)
MAX_DEPARTURE_AHEAD = timedelta(days=10)
MAX_LINE_POINTS = 3_000


class LocationSerializer(serializers.Serializer):
    label = serializers.CharField(max_length=300, required=False, allow_blank=True, default="")
    lat = serializers.FloatField(min_value=-90, max_value=90)
    lon = serializers.FloatField(min_value=-180, max_value=180)

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        if not in_north_america(attrs["lon"], attrs["lat"]):
            raise serializers.ValidationError(
                "Trips must start and end in North America (US, Canada or Mexico)."
            )
        return attrs


class LocationField(serializers.Field):
    """Either ``{"lat", "lon", "label"?}`` or a free-text place to geocode server-side."""

    default_error_messages = {  # noqa: RUF012 - DRF convention
        "invalid": "Expected an object with lat/lon or a place name.",
        "blank": "This field may not be blank.",
    }

    def to_internal_value(self, data: Any) -> dict[str, Any]:
        if isinstance(data, str):
            query = data.strip()
            if not query:
                self.fail("blank")
            return {"query": query[:200]}
        if isinstance(data, dict):
            nested = LocationSerializer(data=data)
            nested.is_valid(raise_exception=True)
            return dict(nested.validated_data)
        self.fail("invalid")
        raise AssertionError  # unreachable; self.fail raises

    def to_representation(self, value: Any) -> Any:
        return value


def validate_departure(
    value: datetime, now: datetime | None = None, past_grace: timedelta = DEPARTURE_PAST_GRACE
) -> datetime:
    now = now or datetime.now(UTC)
    if value.tzinfo is None:
        value = value.replace(tzinfo=UTC)
    if value < now - past_grace:
        raise serializers.ValidationError("Departure time is in the past.")
    if value > now + MAX_DEPARTURE_AHEAD:
        raise serializers.ValidationError(
            "Departure must be within the next 10 days (forecast horizon)."
        )
    return value.astimezone(UTC)


class PlanRequestSerializer(serializers.Serializer):
    origin = LocationField()
    destination = LocationField()
    departure = serializers.DateTimeField()
    load_weight_lb = serializers.FloatField(min_value=0, max_value=MAX_LOAD_LB)
    intervals_miles = serializers.ListField(
        child=serializers.ChoiceField(choices=ALLOWED_INTERVALS_MILES),
        required=False,
        allow_empty=False,
        max_length=3,
    )
    # Solo-driver hours-of-service breaks and rests in the ETAs (domain.truck).
    hours_of_service = serializers.BooleanField(required=False, default=True)
    # Optional what-if storm overlaid on the real forecast (demo of the risk engine).
    scenario = serializers.ChoiceField(
        choices=sorted(PRESETS), required=False, allow_null=True, default=None
    )

    def validate_departure(self, value: datetime) -> datetime:
        return validate_departure(value)

    def validate_intervals_miles(self, value: list[int]) -> list[int]:
        return sorted({int(v) for v in value})

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # Origin ≠ destination is checked after free text is geocoded (views.PlanView).
        attrs.setdefault("intervals_miles", list(ALLOWED_INTERVALS_MILES))
        return attrs


class LineField(serializers.ListField):
    child = serializers.ListField(child=serializers.FloatField(), min_length=2, max_length=2)

    def to_internal_value(self, data: Any) -> list[tuple[float, float]]:
        points = super().to_internal_value(data)
        for lon, lat in points:
            if not (-180 <= lon <= 180 and -90 <= lat <= 90):
                raise serializers.ValidationError("Coordinates must be [lon, lat] in range.")
        return [(lon, lat) for lon, lat in points]


class StormSerializer(serializers.Serializer):
    """The storm a plan placed (its ``scenario`` object), echoed back for the heatmap."""

    kind = serializers.ChoiceField(choices=sorted(PRESETS))
    lat = serializers.FloatField(min_value=-90, max_value=90)
    lon = serializers.FloatField(min_value=-180, max_value=180)
    peak_time = serializers.DateTimeField()
    radius_km = serializers.FloatField(min_value=MIN_RADIUS_KM, max_value=MAX_RADIUS_KM)

    def to_internal_value(self, data: Any) -> Storm:
        attrs = super().to_internal_value(data)
        peak = attrs["peak_time"]
        return Storm(
            kind=attrs["kind"],
            lon=attrs["lon"],
            lat=attrs["lat"],
            peak_time=(peak if peak.tzinfo else peak.replace(tzinfo=UTC)).astimezone(UTC),
            radius_km=attrs["radius_km"],
        )


class WeatherGridSerializer(serializers.Serializer):
    """The plan's ``weather_grid``, echoed back so the heatmap reuses its forecasts."""

    lon_step = serializers.FloatField(min_value=0.1, max_value=4.0)
    lat_step = serializers.FloatField(min_value=0.1, max_value=4.0)

    def to_internal_value(self, data: Any) -> Lattice:
        attrs = super().to_internal_value(data)
        units = [attrs[k] / UNIT_DEG for k in ("lon_step", "lat_step")]
        if any(abs(u - round(u)) > 1e-6 or round(u) % 2 for u in units):
            raise serializers.ValidationError("Steps must be whole multiples of 0.1°.")
        return Lattice(lon_units=round(units[0]), lat_units=round(units[1]))


class HeatmapRequestSerializer(serializers.Serializer):
    lines = serializers.ListField(
        child=LineField(min_length=2, max_length=MAX_LINE_POINTS), min_length=1, max_length=3
    )
    departure = serializers.DateTimeField()
    load_weight_lb = serializers.FloatField(min_value=0, max_value=MAX_LOAD_LB)
    scenario = StormSerializer(required=False, allow_null=True, default=None)
    weather_grid = WeatherGridSerializer(required=False, allow_null=True, default=None)

    def validate_departure(self, value: datetime) -> datetime:
        return validate_departure(value, past_grace=HEATMAP_PAST_GRACE)


class GeocodeQuerySerializer(serializers.Serializer):
    q = serializers.CharField(min_length=2, max_length=200, trim_whitespace=True)
    limit = serializers.IntegerField(min_value=1, max_value=10, default=6)
