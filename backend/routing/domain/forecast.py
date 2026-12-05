"""Picking the forecast that applies at a checkpoint's ETA.

Open-Meteo hourly data mixes two kinds of variables:

* **Instantaneous** values (``wind_speed_10m``, ``wind_gusts_10m``,
  ``temperature_2m``) valid *at* the timestamp. We use the hour **nearest** the
  ETA (exact half-hours round up to the later hour).
* **Accumulations** (``rain``, ``showers``, ``snowfall``) are totals over the
  *preceding* hour, i.e. the value stamped ``T`` covers ``(T-1h, T]``. We use the
  bucket that **contains** the ETA, i.e. the timestamp ``ceil(ETA)``. A total
  over one hour is directly an in/hr rate.

Values outside the forecast horizon (Open-Meteo provides ~16 days; we ask for 15) are reported
as unavailable (``None``) rather than guessed.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime

from .risk import Conditions

HOUR_S = 3600


@dataclass(frozen=True)
class HourlyForecast:
    """Hourly series for one location, already converted to risk-table units."""

    times: Sequence[int]  # Unix seconds (UTC), contiguous hourly steps.
    wind_mph: Sequence[float | None]
    gust_mph: Sequence[float | None]
    rain_in_hr: Sequence[float | None]  # rain + showers
    snow_in_hr: Sequence[float | None]
    temp_f: Sequence[float | None]
    # IANA zone of the location ("America/Denver"), as named by Open-Meteo.
    timezone: str | None = None

    def index_nearest(self, t: float) -> int | None:
        if not self.times:
            return None
        idx = math.floor((t - self.times[0]) / HOUR_S + 0.5)
        return idx if 0 <= idx < len(self.times) else None

    def index_containing_bucket(self, t: float) -> int | None:
        if not self.times:
            return None
        idx = math.ceil((t - self.times[0]) / HOUR_S)
        return idx if 0 <= idx < len(self.times) else None


@dataclass(frozen=True)
class ForecastSample:
    valid_time: datetime  # hour of the instantaneous values (wind, gusts, temperature)
    precip_end: datetime  # rain and snow are totals over the hour ending here
    wind_mph: float
    gust_mph: float | None
    rain_in_hr: float
    snow_in_hr: float
    temp_f: float | None

    @property
    def conditions(self) -> Conditions:
        return Conditions(
            wind_mph=self.wind_mph, rain_in_hr=self.rain_in_hr, snow_in_hr=self.snow_in_hr
        )


def sample_at(forecast: HourlyForecast, when: datetime) -> ForecastSample | None:
    """Forecast at ``when``; ``None`` if the time is outside the forecast or data is missing."""
    t = when.timestamp()
    i_inst = forecast.index_nearest(t)
    i_acc = forecast.index_containing_bucket(t)
    if i_inst is None or i_acc is None:
        return None
    wind = forecast.wind_mph[i_inst]
    rain = forecast.rain_in_hr[i_acc]
    snow = forecast.snow_in_hr[i_acc]
    if wind is None or rain is None or snow is None:
        return None
    return ForecastSample(
        valid_time=datetime.fromtimestamp(forecast.times[i_inst], tz=UTC),
        precip_end=datetime.fromtimestamp(forecast.times[i_acc], tz=UTC),
        wind_mph=wind,
        gust_mph=forecast.gust_mph[i_inst],
        rain_in_hr=rain,
        snow_in_hr=snow,
        temp_f=forecast.temp_f[i_inst],
    )


def sample_hour_index(forecast: HourlyForecast, index: int) -> ForecastSample | None:
    """Forecast at the series' ``index``-th timestamp (used by the heatmap grid)."""
    if not 0 <= index < len(forecast.times):
        return None
    return sample_at(forecast, datetime.fromtimestamp(forecast.times[index], tz=UTC))
