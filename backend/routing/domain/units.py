"""Unit conversions. Open-Meteo is queried in metric precipitation units
(rain/showers in mm, snowfall in cm) and converted here explicitly."""

from __future__ import annotations

MM_PER_INCH = 25.4
CM_PER_INCH = 2.54
METERS_PER_MILE = 1609.344
KM_PER_MILE = 1.609344

# Inches are rounded to 4 decimals so float noise from conversion cannot flip a
# boundary (e.g. 2.54 mm -> 0.09999999999999999 in would otherwise be "Low").
_INCH_DECIMALS = 4


def mm_to_inches(mm: float) -> float:
    return round(mm / MM_PER_INCH, _INCH_DECIMALS)


def cm_to_inches(cm: float) -> float:
    return round(cm / CM_PER_INCH, _INCH_DECIMALS)


def kmh_to_mph(kmh: float) -> float:
    return kmh / KM_PER_MILE


def meters_to_miles(meters: float) -> float:
    return meters / METERS_PER_MILE


def miles_to_meters(miles: float) -> float:
    return miles * METERS_PER_MILE


def celsius_to_fahrenheit(c: float) -> float:
    return c * 9 / 5 + 32
