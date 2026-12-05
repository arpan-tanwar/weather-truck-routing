"""Small geodesy helpers. Coordinates are ``(lon, lat)`` tuples (GeoJSON order)."""

from __future__ import annotations

import itertools
import math
from collections import defaultdict
from collections.abc import Iterable, Sequence

EARTH_RADIUS_M = 6_371_008.8

LonLat = tuple[float, float]


def haversine_m(a: LonLat, b: LonLat) -> float:
    lon1, lat1 = map(math.radians, a)
    lon2, lat2 = map(math.radians, b)
    dlat = lat2 - lat1
    dlon = lon2 - lon1
    h = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(h)))


def cumulative_distances_m(coords: Sequence[LonLat]) -> list[float]:
    """Cumulative haversine distance at each vertex (first is 0).

    Same formula as ``haversine_m``, inlined with each vertex's radians and
    cosine computed once: long routes have tens of thousands of vertices.
    """
    out = [0.0]
    if not coords:
        return out
    radians, sin, cos, asin, sqrt = math.radians, math.sin, math.cos, math.asin, math.sqrt
    diameter = 2 * EARTH_RADIUS_M
    total = 0.0
    lon1, lat1 = radians(coords[0][0]), radians(coords[0][1])
    cos1 = cos(lat1)
    for i in range(1, len(coords)):
        lon2, lat2 = radians(coords[i][0]), radians(coords[i][1])
        cos2 = cos(lat2)
        h = sin((lat2 - lat1) / 2) ** 2 + cos1 * cos2 * sin((lon2 - lon1) / 2) ** 2
        total += diameter * asin(min(1.0, sqrt(h)))
        out.append(total)
        lon1, lat1, cos1 = lon2, lat2, cos2
    return out


def decode_polyline(encoded: str, precision: int = 6) -> list[LonLat]:
    """Decode a Google encoded polyline (OSRM's ``polyline6``) to ``(lon, lat)`` pairs.

    The encoding stores (lat, lon) deltas as variable-length base-64 integers;
    it is about half the size of the same line as GeoJSON, which matters for
    long routes downloaded from a public server.
    """
    factor = 10.0**precision
    coords: list[LonLat] = []
    index = lat = lon = 0
    n = len(encoded)
    while index < n:
        deltas: list[int] = []
        for _ in range(2):
            shift = result = 0
            while True:
                b = ord(encoded[index]) - 63
                index += 1
                result |= (b & 0x1F) << shift
                shift += 5
                if b < 0x20:
                    break
            deltas.append(~(result >> 1) if result & 1 else result >> 1)
        lat += deltas[0]
        lon += deltas[1]
        coords.append((lon / factor, lat / factor))
    return coords


def encode_polyline(coords: Sequence[LonLat], precision: int = 6) -> str:
    """Inverse of ``decode_polyline`` (used by tests and fixtures)."""
    factor = 10**precision
    out: list[str] = []
    prev_lat = prev_lon = 0
    for lon, lat in coords:
        ilat, ilon = round(lat * factor), round(lon * factor)
        for delta in (ilat - prev_lat, ilon - prev_lon):
            value = ~(delta << 1) if delta < 0 else delta << 1
            while value >= 0x20:
                out.append(chr((0x20 | (value & 0x1F)) + 63))
                value >>= 5
            out.append(chr(value + 63))
        prev_lat, prev_lon = ilat, ilon
    return "".join(out)


def interpolate(a: LonLat, b: LonLat, t: float) -> LonLat:
    """Linear interpolation in lon/lat (fine for segments of a road polyline)."""
    return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)


def bearing_deg(a: LonLat, b: LonLat) -> float:
    lon1, lat1 = map(math.radians, a)
    lon2, lat2 = map(math.radians, b)
    dlon = lon2 - lon1
    x = math.sin(dlon) * math.cos(lat2)
    y = math.cos(lat1) * math.sin(lat2) - math.sin(lat1) * math.cos(lat2) * math.cos(dlon)
    return (math.degrees(math.atan2(x, y)) + 360) % 360


def destination_point(origin: LonLat, bearing: float, distance_m: float) -> LonLat:
    lon1, lat1 = map(math.radians, origin)
    brng = math.radians(bearing)
    d = distance_m / EARTH_RADIUS_M
    lat2 = math.asin(math.sin(lat1) * math.cos(d) + math.cos(lat1) * math.sin(d) * math.cos(brng))
    lon2 = lon1 + math.atan2(
        math.sin(brng) * math.sin(d) * math.cos(lat1),
        math.cos(d) - math.sin(lat1) * math.sin(lat2),
    )
    return ((math.degrees(lon2) + 540) % 360 - 180, math.degrees(lat2))


def _to_local_xy(p: LonLat, ref_lat_cos: float) -> tuple[float, float]:
    """Equirectangular projection in meters (accurate for short distances)."""
    return (
        math.radians(p[0]) * EARTH_RADIUS_M * ref_lat_cos,
        math.radians(p[1]) * EARTH_RADIUS_M,
    )


def point_segment_distance_m(p: LonLat, a: LonLat, b: LonLat) -> float:
    ref = math.cos(math.radians(p[1]))
    px, py = _to_local_xy(p, ref)
    ax, ay = _to_local_xy(a, ref)
    bx, by = _to_local_xy(b, ref)
    dx, dy = bx - ax, by - ay
    seg_len_sq = dx * dx + dy * dy
    if seg_len_sq == 0:
        return math.hypot(px - ax, py - ay)
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / seg_len_sq))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def simplify(coords: Sequence[LonLat], tolerance_deg: float) -> list[LonLat]:
    """Douglas–Peucker simplification (iterative, keeps endpoints)."""
    n = len(coords)
    if n <= 2:
        return list(coords)
    keep = [False] * n
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    tol_sq = tolerance_deg * tolerance_deg
    while stack:
        start, end = stack.pop()
        ax, ay = coords[start]
        bx, by = coords[end]
        dx, dy = bx - ax, by - ay
        seg_len_sq = dx * dx + dy * dy
        max_d, index = -1.0, -1
        for i in range(start + 1, end):
            px, py = coords[i]
            if seg_len_sq == 0:
                d = (px - ax) ** 2 + (py - ay) ** 2
            else:
                t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / seg_len_sq))
                d = (px - (ax + t * dx)) ** 2 + (py - (ay + t * dy)) ** 2
            if d > max_d:
                max_d, index = d, i
        if max_d > tol_sq and index > 0:
            keep[index] = True
            stack.append((start, index))
            stack.append((index, end))
    return [c for c, k in zip(coords, keep, strict=True) if k]


class SegmentIndex:
    """Uniform-grid spatial hash of polyline segments for fast proximity queries."""

    def __init__(self, lines: Iterable[Sequence[LonLat]], cell_deg: float = 0.05) -> None:
        self.cell = cell_deg
        self._cells: dict[tuple[int, int], list[tuple[LonLat, LonLat]]] = defaultdict(list)
        for line in lines:
            for a, b in itertools.pairwise(line):
                seg = (a, b)  # one object per segment so queries can dedupe by id
                x0, x1 = sorted((self._key(a[0]), self._key(b[0])))
                y0, y1 = sorted((self._key(a[1]), self._key(b[1])))
                for x in range(x0, x1 + 1):
                    for y in range(y0, y1 + 1):
                        self._cells[(x, y)].append(seg)

    def _key(self, v: float) -> int:
        return math.floor(v / self.cell)

    def distance_m(self, p: LonLat, max_distance_m: float) -> float:
        """Distance to the nearest segment, or ``inf`` if none within ``max_distance_m``."""
        lat_cos = max(0.01, math.cos(math.radians(p[1])))
        reach_lat = max_distance_m / 111_195.0
        reach_lon = reach_lat / lat_cos
        rx = math.ceil(reach_lon / self.cell)
        ry = math.ceil(reach_lat / self.cell)
        cx, cy = self._key(p[0]), self._key(p[1])
        best = math.inf
        seen: set[int] = set()
        for x in range(cx - rx, cx + rx + 1):
            for y in range(cy - ry, cy + ry + 1):
                for seg in self._cells.get((x, y), ()):
                    sid = id(seg)
                    if sid in seen:
                        continue
                    seen.add(sid)
                    d = point_segment_distance_m(p, seg[0], seg[1])
                    best = min(best, d)
        return best if best <= max_distance_m else math.inf
