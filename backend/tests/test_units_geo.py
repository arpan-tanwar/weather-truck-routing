from __future__ import annotations

import itertools
import math

import pytest

from routing.domain import geo, units
from routing.domain.risk import RiskLevel, classify_rain, classify_snow


class TestUnits:
    @pytest.mark.parametrize(("mm", "inches"), [(0, 0), (25.4, 1.0), (2.54, 0.1), (12.7, 0.5)])
    def test_mm_to_inches(self, mm: float, inches: float) -> None:
        assert units.mm_to_inches(mm) == pytest.approx(inches, abs=1e-9)

    @pytest.mark.parametrize(("cm", "inches"), [(0, 0), (2.54, 1.0), (1.27, 0.5), (7.62, 3.0)])
    def test_cm_to_inches(self, cm: float, inches: float) -> None:
        assert units.cm_to_inches(cm) == pytest.approx(inches, abs=1e-9)

    def test_conversion_noise_cannot_flip_boundaries(self) -> None:
        # A value that is 2.54 mm up to float noise must still classify as 0.10 in/hr.
        noisy_mm = 2.5399999999999996
        assert noisy_mm / 25.4 < 0.1
        assert classify_rain(units.mm_to_inches(noisy_mm)) == RiskLevel.MODERATE
        assert classify_rain(units.mm_to_inches(2.54)) == RiskLevel.MODERATE
        assert classify_rain(units.mm_to_inches(25.4)) == RiskLevel.SEVERE  # exactly 1.00
        assert classify_snow(units.cm_to_inches(7.62)) == RiskLevel.SEVERE  # exactly 3.0
        assert classify_snow(units.cm_to_inches(1.27)) == RiskLevel.MODERATE  # exactly 0.5

    def test_snowfall_is_cm_not_mm(self) -> None:
        # Open-Meteo snowfall 1.26 cm/h equals its own "inch" output of 0.496.
        assert units.cm_to_inches(1.26) == pytest.approx(0.496, abs=1e-3)

    def test_speed_and_distance(self) -> None:
        assert units.kmh_to_mph(100) == pytest.approx(62.137, abs=1e-3)
        assert units.meters_to_miles(1609.344) == pytest.approx(1.0)
        assert units.miles_to_meters(10) == pytest.approx(16093.44)
        assert units.celsius_to_fahrenheit(0) == 32
        assert units.celsius_to_fahrenheit(100) == 212


class TestGeo:
    def test_haversine_known_distance(self) -> None:
        # Dallas → Denver great-circle ≈ 663 mi.
        d = geo.haversine_m((-96.797, 32.7767), (-104.9903, 39.7392))
        assert units.meters_to_miles(d) == pytest.approx(663, abs=3)

    def test_one_degree_latitude(self) -> None:
        assert geo.haversine_m((0, 0), (0, 1)) == pytest.approx(111_195, rel=1e-3)

    def test_cumulative(self) -> None:
        cum = geo.cumulative_distances_m([(0, 0), (0, 1), (0, 2)])
        assert cum[0] == 0
        assert cum[2] == pytest.approx(2 * cum[1])

    def test_bearing_and_destination_roundtrip(self) -> None:
        assert geo.bearing_deg((0, 0), (0, 1)) == pytest.approx(0)
        assert geo.bearing_deg((0, 0), (1, 0)) == pytest.approx(90)
        p = geo.destination_point((-100, 35), 90, 50_000)
        assert geo.haversine_m((-100, 35), p) == pytest.approx(50_000, rel=1e-6)
        assert p[0] > -100

    def test_point_segment_distance(self) -> None:
        d = geo.point_segment_distance_m((0, 0.01), (-0.1, 0), (0.1, 0))
        assert d == pytest.approx(1112, rel=0.01)
        # Beyond the segment end → distance to the endpoint.
        d2 = geo.point_segment_distance_m((0.2, 0), (-0.1, 0), (0.1, 0))
        assert d2 == pytest.approx(geo.haversine_m((0.2, 0), (0.1, 0)), rel=0.01)
        assert geo.point_segment_distance_m((1, 1), (1, 1), (1, 1)) == 0

    def test_simplify_keeps_endpoints_and_corners(self) -> None:
        line = [(i * 0.01, 0.0) for i in range(101)] + [(1.0, i * 0.01) for i in range(1, 101)]
        out = geo.simplify(line, 0.001)
        assert out == [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0)]
        assert geo.simplify(line[:2], 1) == line[:2]

    def test_segment_index(self) -> None:
        idx = geo.SegmentIndex([[(-100, 35), (-99, 35)]], cell_deg=0.05)
        assert idx.distance_m((-99.5, 35.0), 100) == pytest.approx(0, abs=1)
        near = idx.distance_m((-99.5, 35.1), 20_000)
        assert near == pytest.approx(11_120, rel=0.01)
        assert math.isinf(idx.distance_m((-99.5, 36), 20_000))


class TestPolyline:
    def test_decodes_the_reference_example(self) -> None:
        # Google's documented example, precision 5.
        assert geo.decode_polyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@", 5) == [
            (-120.2, 38.5),
            (-120.95, 40.7),
            (-126.453, 43.252),
        ]

    def test_round_trips_at_osrm_precision(self) -> None:
        coords = [(-122.332101, 47.606209), (-104.990251, 39.739236), (-84.387982, 33.748995)]
        assert geo.decode_polyline(geo.encode_polyline(coords, 6), 6) == coords

    def test_empty(self) -> None:
        assert geo.decode_polyline("") == []


def test_cumulative_distances_match_haversine_sums() -> None:
    coords = [(-100 + 0.37 * i, 35 + 0.21 * math.sin(i)) for i in range(40)]
    cum = geo.cumulative_distances_m(coords)
    expected = [0.0]
    for a, b in itertools.pairwise(coords):
        expected.append(expected[-1] + geo.haversine_m(a, b))
    assert cum == pytest.approx(expected, rel=1e-12)
    assert geo.cumulative_distances_m([]) == [0.0]
