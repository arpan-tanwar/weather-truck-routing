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

_client: httpx.Client | None = None


class ExternalServiceError(Exception):
    """A third-party service failed or returned something unusable."""

    def __init__(self, service: str, message: str, status: int | None = None) -> None:
        super().__init__(f"{service}: {message}")
        self.service = service
        self.message = message
        self.status = status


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


def _retry_delay(attempt: int, response: httpx.Response | None) -> float:
    base = settings.HTTP_RETRY_BASE_DELAY_S
    delay = base * (2**attempt)
    if response is not None and (retry_after := response.headers.get("Retry-After")):
        with contextlib.suppress(ValueError):
            delay = max(delay, float(retry_after))
    return min(delay, 5.0)


def _rate_limit_reason(response: httpx.Response) -> str:
    """Prefer the provider's own explanation (Open-Meteo says which quota was hit)."""
    try:
        reason = response.json().get("reason")
    except (ValueError, AttributeError):
        reason = None
    return f"rate limited: {reason}" if isinstance(reason, str) and reason else "rate limited"


def _quota_exhausted(reason: str) -> bool:
    """Open-Meteo says which limit was hit; only the per-minute one is worth retrying."""
    lowered = reason.lower()
    return "hourly" in lowered or "daily" in lowered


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
