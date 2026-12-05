"""Shared HTTP client for third-party APIs: timeouts, retries with backoff, caching."""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import time
from collections.abc import Callable, Collection
from typing import Any

import httpx
from django.conf import settings
from django.core.cache import cache

logger = logging.getLogger(__name__)

RETRYABLE_STATUSES = frozenset({429, 500, 502, 503, 504})
MAX_RETRY_DELAY_S = 5.0
# Open-Meteo's per-minute quota clears within a minute; when it does not say
# exactly when, the caller is told to come back after this long.
MINUTELY_RETRY_AFTER_S = 60.0

_client: httpx.Client | None = None


class ExternalServiceError(Exception):
    """A third-party service failed or returned something unusable."""

    def __init__(
        self,
        service: str,
        message: str,
        status: int | None = None,
        retry_after_s: float | None = None,
    ) -> None:
        super().__init__(f"{service}: {message}")
        self.service = service
        self.message = message
        self.status = status
        # Set when the provider said the request can succeed later (a per-minute
        # quota): the API passes it on so the browser can retry by itself.
        self.retry_after_s = retry_after_s


def client() -> httpx.Client:
    global _client
    if _client is None:
        _client = httpx.Client(
            headers={"User-Agent": settings.HTTP_USER_AGENT, "Accept": "application/json"},
            timeout=httpx.Timeout(settings.HTTP_TIMEOUT_S, connect=5.0),
            limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
            follow_redirects=True,
        )
    return _client


def _retry_after(response: httpx.Response | None) -> float | None:
    if response is None or not (value := response.headers.get("Retry-After")):
        return None
    with contextlib.suppress(ValueError):
        return max(0.0, float(value))
    return None


def _retry_delay(attempt: int, response: httpx.Response | None) -> float:
    delay = settings.HTTP_RETRY_BASE_DELAY_S * (2**attempt)
    if (retry_after := _retry_after(response)) is not None:
        delay = max(delay, retry_after)
    return min(delay, MAX_RETRY_DELAY_S)


def _rate_limit_reason(response: httpx.Response) -> str:
    """Prefer the provider's own explanation (Open-Meteo says which quota was hit)."""
    try:
        reason = response.json().get("reason")
    except (ValueError, AttributeError):
        reason = None
    return f"rate limited: {reason}" if isinstance(reason, str) and reason else "rate limited"


def _quota_exhausted(reason: str) -> bool:
    """Open-Meteo says which limit was hit; hourly and daily ones cannot clear in time."""
    lowered = reason.lower()
    return "hourly" in lowered or "daily" in lowered


def _minutely_wait_s(reason: str, response: httpx.Response) -> float | None:
    """How long a per-minute quota needs to clear, if longer than we would wait.

    Without a short ``Retry-After`` the limit takes up to a minute to clear, so
    sleeping through retries would only add latency to a request that fails
    anyway; the caller is told when to try again instead.
    """
    if "minutely" not in reason.lower():
        return None
    retry_after = _retry_after(response)
    if retry_after is not None and retry_after <= MAX_RETRY_DELAY_S:
        return None
    return retry_after if retry_after is not None else MINUTELY_RETRY_AFTER_S


def get_json(
    service: str,
    url: str,
    params: dict[str, Any] | None = None,
    *,
    ok_statuses: Collection[int] = (200,),
    retries: int | None = None,
) -> Any:
    """GET ``url`` and decode JSON, retrying timeouts and 429/5xx with exponential backoff."""
    attempts = (settings.HTTP_RETRIES if retries is None else retries) + 1
    last_error = "no attempt made"
    status: int | None = None
    for attempt in range(attempts):
        response: httpx.Response | None = None
        try:
            response = client().get(url, params=params)
        except httpx.TimeoutException:
            last_error = "request timed out"
        except httpx.TransportError as exc:
            last_error = f"network error ({exc.__class__.__name__})"
        else:
            status = response.status_code
            if status in ok_statuses:
                try:
                    return response.json()
                except ValueError as exc:
                    raise ExternalServiceError(service, "invalid JSON response", status) from exc
            if status not in RETRYABLE_STATUSES:
                raise ExternalServiceError(service, f"unexpected HTTP {status}", status)
            last_error = _rate_limit_reason(response) if status == 429 else f"HTTP {status}"
            if status == 429 and _quota_exhausted(last_error):
                # An hourly/daily quota will not reset within our retry window.
                break
            if status == 429 and (wait_s := _minutely_wait_s(last_error, response)) is not None:
                raise ExternalServiceError(service, last_error, status, retry_after_s=wait_s)
        if attempt < attempts - 1:
            delay = _retry_delay(attempt, response)
            logger.warning("%s %s, retrying in %.2fs", service, last_error, delay)
            time.sleep(delay)
    raise ExternalServiceError(service, last_error, status)


def cache_key(namespace: str, payload: Any) -> str:
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True, default=str).encode()).hexdigest()
    return f"wtr:{namespace}:{digest[:40]}"


def cached[T](key: str, ttl_s: int, compute: Callable[[], T]) -> T:
    hit = cache.get(key)
    if hit is not None:
        return hit
    value = compute()
    cache.set(key, value, ttl_s)
    return value
