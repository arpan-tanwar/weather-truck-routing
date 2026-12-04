"""Vercel deployment: the serverless entry point, its settings and its config files.

The entry point is exercised in a subprocess with ``VERCEL=1`` so the settings
module is evaluated exactly as it would be inside the function.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tomllib
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]

PROBE = r"""
import importlib.util, io, json, sys
spec = importlib.util.spec_from_file_location("vercel_entry", "api/index.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
from django.conf import settings

def call(path, host):
    status = {}
    environ = {
        "REQUEST_METHOD": "GET", "PATH_INFO": path, "QUERY_STRING": "",
        "SERVER_NAME": host, "SERVER_PORT": "443", "HTTP_HOST": host,
        "HTTP_X_FORWARDED_PROTO": "https", "wsgi.url_scheme": "https",
        "wsgi.input": io.BytesIO(b""), "wsgi.errors": sys.stderr,
        "wsgi.version": (1, 0), "wsgi.multithread": True, "wsgi.multiprocess": False,
        "wsgi.run_once": False,
    }
    body = b"".join(mod.app(environ, lambda s, h: status.setdefault("s", s)))
    return status["s"], body.decode()

print(json.dumps({
    "health": call("/api/health", "headwind-git-main.vercel.app"),
    "custom": call("/api/health", "evil.example.com"),
    "cache": settings.CACHES["default"]["BACKEND"],
    "hosts": settings.ALLOWED_HOSTS,
    "timeout": settings.HTTP_TIMEOUT_S,
    "retries": settings.HTTP_RETRIES,
}))
"""


def run_probe(**env: str) -> dict:
    clean = {k: v for k, v in os.environ.items() if not k.startswith(("DJANGO_", "CACHE"))}
    clean.pop("REDIS_URL", None)
    clean.pop("KV_URL", None)
    result = subprocess.run(
        [sys.executable, "-c", PROBE],
        cwd=REPO,
        env={**clean, **env},
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout.strip().splitlines()[-1])


def test_vercel_function_serves_the_api() -> None:
    out = run_probe(VERCEL="1", VERCEL_URL="headwind-abc123.vercel.app")
    assert out["health"] == ["200 OK", '{"status":"ok"}']
    # Unknown hosts are still rejected (Django answers 400 for a disallowed Host).
    assert out["custom"][0].startswith("400")
    assert ".vercel.app" in out["hosts"]
    assert "headwind-abc123.vercel.app" in out["hosts"]
    # No writable disk on Vercel: per-instance memory cache, shorter upstream budget.
    assert out["cache"].endswith("LocMemCache")
    assert out["timeout"] * (out["retries"] + 1) <= 40


def test_shared_redis_cache_when_configured() -> None:
    out = run_probe(VERCEL="1", REDIS_URL="redis://cache.example:6379/0")
    assert out["cache"].endswith("RedisCache")


def test_local_default_is_file_cache() -> None:
    out = run_probe()
    assert out["cache"].endswith("FileBasedCache")
    assert ".vercel.app" not in out["hosts"]


def test_vercel_json_routes_api_to_the_function_and_spa_to_index() -> None:
    config = json.loads((REPO / "vercel.json").read_text())
    rewrites = {r["source"]: r["destination"] for r in config["rewrites"]}
    assert rewrites["/api/(.*)"] == "/api/index"
    assert rewrites["/(.*)"] == "/index.html"
    assert next(iter(rewrites)) == "/api/(.*)"  # API rule must win over the SPA fallback
    function = config["functions"]["api/index.py"]
    assert function["maxDuration"] == 60
    assert "backend/" in function["includeFiles"]
    assert config["outputDirectory"] == "frontend/dist"


def test_requirements_cover_runtime_dependencies() -> None:
    pyproject = tomllib.loads((REPO / "backend" / "pyproject.toml").read_text())
    wanted = {
        re.split(r"[<>=!~ \[]", d, maxsplit=1)[0].lower()
        for d in pyproject["project"]["dependencies"]
    }
    pinned = {
        line.split("==")[0].strip().lower()
        for line in (REPO / "requirements.txt").read_text().splitlines()
        if line and not line.startswith("#")
    }
    assert wanted <= pinned, f"run `make requirements` (missing {wanted - pinned})"
    assert (REPO / ".python-version").read_text().strip() == "3.12"
