"""Place search via Photon (OSM-based, keyless) with Nominatim as fallback.

Searches are limited to North America: this is a US trucking tool, and a match
on another continent ("London" → England) can only produce an impossible trip.
"""

from __future__ import annotations

from typing import Any, TypedDict

from django.conf import settings

from .http import ExternalServiceError, cache_key, cached, get_json

GEOCODE_CACHE_TTL_S = 24 * 3600
# (west, south, east, north): Alaska and Hawaii to Newfoundland, Mexico to the Arctic.
NORTH_AMERICA_BBOX = (-170.0, 14.0, -50.0, 72.0)
NORTH_AMERICA_COUNTRIES = "us,ca,mx"


def in_north_america(lon: float, lat: float) -> bool:
    west, south, east, north = NORTH_AMERICA_BBOX
    return west <= lon <= east and south <= lat <= north


class Place(TypedDict):
    label: str
    name: str
    detail: str
    lat: float
    lon: float


def _photon_place(feature: dict[str, Any]) -> Place | None:
    props = feature.get("properties") or {}
    coords = (feature.get("geometry") or {}).get("coordinates")
    if not coords or len(coords) < 2:
        return None
    name = props.get("name") or props.get("street") or props.get("city") or ""
    if props.get("housenumber") and props.get("street"):
        name = f"{props['housenumber']} {props['street']}"
    detail_parts: list[str] = []
    for key in ("city", "county", "state", "country"):
        value = props.get(key)
        if value and value != name and value not in detail_parts:
            detail_parts.append(value)
    detail = ", ".join(detail_parts[:3])
    if not name:
        return None
    return Place(
        label=f"{name}, {detail}" if detail else name,
        name=name,
        detail=detail,
        lat=float(coords[1]),
        lon=float(coords[0]),
    )


def _nominatim_place(item: dict[str, Any]) -> Place:
    display = item.get("display_name") or ""
    parts = [p.strip() for p in display.split(",")]
    name = item.get("name") or (parts[0] if parts else display)
    detail = ", ".join(p for p in parts[1:4] if p != name)
    return Place(
        label=display, name=name, detail=detail, lat=float(item["lat"]), lon=float(item["lon"])
    )


def _dedupe(places: list[Place], limit: int) -> list[Place]:
    seen: set[str] = set()
    out: list[Place] = []
    for place in places:
        if place["label"] in seen:
            continue
        seen.add(place["label"])
        out.append(place)
    return out[:limit]


def search(query: str, limit: int = 6) -> list[Place]:
    query = " ".join(query.split())
    key = cache_key("geocode-na", [query.lower(), limit])

    def load() -> list[Place]:
        try:
            data = get_json(
                "Photon",
                f"{settings.PHOTON_BASE_URL.rstrip('/')}/api/",
                {
                    "q": query,
                    "limit": limit + 4,
                    "lang": "en",
                    "bbox": ",".join(str(v) for v in NORTH_AMERICA_BBOX),
                },
                retries=1,
            )
            places = [p for f in data.get("features", []) if (p := _photon_place(f))]
        except ExternalServiceError:
            data = get_json(
                "Nominatim",
                f"{settings.NOMINATIM_BASE_URL.rstrip('/')}/search",
                {
                    "q": query,
                    "format": "jsonv2",
                    "limit": limit,
                    "countrycodes": NORTH_AMERICA_COUNTRIES,
                },
                retries=1,
            )
            places = [_nominatim_place(item) for item in data]
        # Same rule for both providers (Nominatim filters by country, Photon by box).
        return _dedupe([p for p in places if in_north_america(p["lon"], p["lat"])], limit)

    return cached(key, GEOCODE_CACHE_TTL_S, load)


class OutsideNorthAmerica(Exception):
    """Typed text whose best match worldwide is not in North America."""

    def __init__(self, query: str, place: Place) -> None:
        super().__init__(f"{query!r} matches {place['label']}")
        self.query = query
        self.place = place


def _world_best(query: str) -> Place | None:
    """Photon's top match with no area limit, or None if Photon is unavailable."""
    key = cache_key("geocode-world", [query.lower()])

    def load() -> Place | None:
        data = get_json(
            "Photon",
            f"{settings.PHOTON_BASE_URL.rstrip('/')}/api/",
            {"q": query, "limit": 1, "lang": "en"},
            retries=1,
        )
        places = [p for f in data.get("features", []) if (p := _photon_place(f))]
        return places[0] if places else None

    try:
        return cached(key, GEOCODE_CACHE_TTL_S, load)
    except ExternalServiceError:
        return None


def resolve(query: str) -> Place | None:
    """The place a typed (not picked) name means, or None if nothing matches.

    The text is first matched worldwide: when its best match is elsewhere
    ("London, United Kingdom") the trip is impossible, and taking the closest
    North American text match instead would silently route somewhere else
    entirely (a "Kingdom Hall" in Oklahoma). Raises OutsideNorthAmerica then.
    """
    query = " ".join(query.split())
    best = _world_best(query)
    if best is not None and not in_north_america(best["lon"], best["lat"]):
        raise OutsideNorthAmerica(query, best)
    if best is not None:
        return best
    matches = search(query, limit=1)
    return matches[0] if matches else None
