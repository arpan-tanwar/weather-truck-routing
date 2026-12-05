"""HTTP endpoints. Thin: validate → call planner/services → present."""

from __future__ import annotations

import logging
import time
from typing import Any

from django.conf import settings
from rest_framework import status
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.throttling import AnonRateThrottle
from rest_framework.views import APIView

from . import planner, presenters
from .domain.geo import haversine_m
from .domain.lattice import FINE
from .domain.units import METERS_PER_MILE
from .serializers import GeocodeQuerySerializer, HeatmapRequestSerializer, PlanRequestSerializer
from .services import geocoding
from .services.http import ExternalServiceError
from .services.osrm import NoRouteError, RoutingRequestError

logger = logging.getLogger(__name__)

# Trips shorter than this (straight line) are the same place for planning
# purposes: one checkpoint, no meaningful route choice.
MIN_TRIP_M = METERS_PER_MILE
SAME_PLACE = (
    "Origin and destination are the same place (less than 1 mile apart). "
    "Choose a different destination."
)


class PlanThrottle(AnonRateThrottle):
    scope = "plan"


class GeocodeThrottle(AnonRateThrottle):
    scope = "geocode"


def error(code: str, detail: str, http_status: int) -> Response:
    return Response({"error": code, "detail": detail}, status=http_status)


def upstream_error(exc: ExternalServiceError) -> Response:
    logger.warning("upstream failure: %s", exc)
    if exc.retry_after_s is not None:
        # A per-minute quota: the same request will work shortly, so say when.
        wait_s = max(1, round(exc.retry_after_s))
        response = Response(
            {
                "error": "upstream_busy",
                "detail": (
                    f"{exc.service} is busy ({exc.message}). "
                    f"This request will work again in about {wait_s} seconds."
                ),
                "retry_after_s": wait_s,
            },
            status=status.HTTP_503_SERVICE_UNAVAILABLE,
        )
        response["Retry-After"] = str(wait_s)
        return response
    return error(
        "upstream_unavailable",
        f"{exc.service} is unavailable right now ({exc.message}). Please try again.",
        status.HTTP_502_BAD_GATEWAY,
    )


class HealthView(APIView):
    def get(self, request: Request) -> Response:
        return Response({"status": "ok"})


class GeocodeView(APIView):
    throttle_classes = (GeocodeThrottle,)

    def get(self, request: Request) -> Response:
        query = GeocodeQuerySerializer(data=request.query_params)
        query.is_valid(raise_exception=True)
        try:
            results = geocoding.search(query.validated_data["q"], query.validated_data["limit"])
        except ExternalServiceError as exc:
            return upstream_error(exc)
        return Response({"results": results})


class PlaceError(Exception):
    """A location problem reported against one form field."""

    def __init__(self, field: str, message: str) -> None:
        super().__init__(message)
        self.field = field
        self.message = message


def _resolve_location(value: dict[str, Any], field: str) -> planner.Location:
    if "query" not in value:
        return planner.Location(lon=value["lon"], lat=value["lat"], label=value.get("label", ""))
    try:
        best = geocoding.resolve(value["query"])
    except geocoding.OutsideNorthAmerica as exc:
        raise PlaceError(
            field,
            f"{exc.place['label']} is outside North America. "
            "Trips must start and end in the US, Canada or Mexico.",
        ) from exc
    if best is None:
        raise PlaceError(field, "No place found with that name in North America.")
    return planner.Location(lon=best["lon"], lat=best["lat"], label=best["label"])


class PlanView(APIView):
    throttle_classes = (PlanThrottle,)

    def post(self, request: Request) -> Response:
        serializer = PlanRequestSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        started = time.perf_counter()
        try:
            origin = _resolve_location(data["origin"], "origin")
            destination = _resolve_location(data["destination"], "destination")
            if haversine_m(origin.lonlat, destination.lonlat) < MIN_TRIP_M:
                raise PlaceError("destination", SAME_PLACE)
            plan = planner.plan_trip(
                planner.TripRequest(
                    origin=origin,
                    destination=destination,
                    departure=data["departure"],
                    load_lb=data["load_weight_lb"],
                    intervals=tuple(data["intervals_miles"]),
                    scenario=data.get("scenario"),
                    hours_of_service=data["hours_of_service"],
                ),
                max_locations=None
                if settings.OPEN_METEO_API_KEY
                else settings.WEATHER_PLAN_MAX_LOCATIONS,
            )
        except PlaceError as exc:
            return Response({exc.field: [exc.message]}, status=status.HTTP_400_BAD_REQUEST)
        except NoRouteError as exc:
            return error("no_route", str(exc), status.HTTP_422_UNPROCESSABLE_ENTITY)
        except RoutingRequestError as exc:
            logger.warning("OSRM refused the request: %s", exc.code)
            return error("routing_rejected", str(exc), status.HTTP_502_BAD_GATEWAY)
        except ExternalServiceError as exc:
            return upstream_error(exc)
        body = presenters.plan_json(plan)
        body["stats"]["elapsed_ms"] = round((time.perf_counter() - started) * 1000)
        return Response(body)


class HeatmapView(APIView):
    throttle_classes = (PlanThrottle,)

    def post(self, request: Request) -> Response:
        serializer = HeatmapRequestSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        try:
            heatmap = planner.build_heatmap(
                data["lines"],
                data["departure"],
                data["load_weight_lb"],
                storm=data.get("scenario"),
                max_points=settings.HEATMAP_MAX_POINTS,
                scale_with_length=bool(settings.OPEN_METEO_API_KEY),
                lattice=data.get("weather_grid") or FINE,
            )
        except ExternalServiceError as exc:
            return upstream_error(exc)
        return Response(presenters.heatmap_json(heatmap))
