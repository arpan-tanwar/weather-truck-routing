"""Django settings. Everything deploy-specific comes from environment variables."""

from __future__ import annotations

import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
REPO_DIR = BASE_DIR.parent


def env_bool(name: str, default: bool = False) -> bool:
    return os.environ.get(name, str(default)).strip().lower() in {"1", "true", "yes", "on"}


def env_list(name: str, default: str = "") -> list[str]:
    return [item.strip() for item in os.environ.get(name, default).split(",") if item.strip()]


# Vercel sets VERCEL=1 in builds and functions (and VERCEL_URL to the deployment host).
ON_VERCEL = bool(os.environ.get("VERCEL"))

DEBUG = env_bool("DJANGO_DEBUG", False)
SECRET_KEY = os.environ.get("DJANGO_SECRET_KEY", "")
if not SECRET_KEY:
    if not DEBUG and os.environ.get("DJANGO_REQUIRE_SECRET", "") == "1":
        raise RuntimeError("DJANGO_SECRET_KEY must be set in production")
    SECRET_KEY = "dev-insecure-key-change-me"  # local development only

ALLOWED_HOSTS = env_list("DJANGO_ALLOWED_HOSTS", "localhost,127.0.0.1,[::1],testserver")
CSRF_TRUSTED_ORIGINS = env_list("DJANGO_CSRF_TRUSTED_ORIGINS")
if ON_VERCEL:
    # Preview and production deployments live on *.vercel.app (plus any custom
    # domain listed in DJANGO_ALLOWED_HOSTS). The API is same-origin with the SPA.
    ALLOWED_HOSTS += [".vercel.app"]
    ALLOWED_HOSTS += [h for h in (os.environ.get("VERCEL_URL"),) if h]

INSTALLED_APPS = [
    "django.contrib.contenttypes",
    "django.contrib.auth",
    "django.contrib.staticfiles",
    "corsheaders",
    "rest_framework",
    "routing",
]

MIDDLEWARE = [
    "django.middleware.security.SecurityMiddleware",
    "whitenoise.middleware.WhiteNoiseMiddleware",
    "corsheaders.middleware.CorsMiddleware",
    "django.middleware.gzip.GZipMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
]

ROOT_URLCONF = "config.urls"
WSGI_APPLICATION = "config.wsgi.application"

# The API is stateless; no models. An in-memory DB satisfies contrib.auth imports.
DATABASES = {"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}}

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [],
        "APP_DIRS": True,
        "OPTIONS": {"context_processors": []},
    }
]

# Caching of third-party responses (routes, forecasts, geocoding).
#
# * CACHE_URL / REDIS_URL / KV_URL (redis:// or rediss://): a cache shared by every
#   process and serverless instance. Recommended on Vercel (e.g. Upstash Redis).
# * CACHE_BACKEND=file (default locally and in Docker): survives restarts and is
#   shared by gunicorn workers.
# * CACHE_BACKEND=locmem (default on Vercel, whose disk is read-only apart from
#   /tmp): per-instance memory; warm instances still reuse it between requests.
CACHE_DIR = os.environ.get("CACHE_DIR", str(BASE_DIR / ".cache"))
CACHE_URL = next(
    (os.environ[k] for k in ("CACHE_URL", "REDIS_URL", "KV_URL") if os.environ.get(k)), ""
)
CACHE_BACKEND = os.environ.get(
    "CACHE_BACKEND", "redis" if CACHE_URL else ("locmem" if ON_VERCEL else "file")
)
_CACHE_OPTIONS: dict[str, dict[str, object]] = {
    "redis": {
        "BACKEND": "django.core.cache.backends.redis.RedisCache",
        "LOCATION": CACHE_URL,
        "TIMEOUT": 6 * 3600,
        "OPTIONS": {"socket_connect_timeout": 2, "socket_timeout": 2},
    },
    "locmem": {
        "BACKEND": "django.core.cache.backends.locmem.LocMemCache",
        "LOCATION": "wtr",
        "TIMEOUT": 6 * 3600,
        "OPTIONS": {"MAX_ENTRIES": 20_000},
    },
    "file": {
        "BACKEND": "django.core.cache.backends.filebased.FileBasedCache",
        "LOCATION": CACHE_DIR,
        "TIMEOUT": 6 * 3600,
        "OPTIONS": {"MAX_ENTRIES": 50_000, "CULL_FREQUENCY": 4},
    },
}
if CACHE_BACKEND not in _CACHE_OPTIONS:
    raise RuntimeError(f"CACHE_BACKEND must be one of {sorted(_CACHE_OPTIONS)}")
CACHES = {"default": _CACHE_OPTIONS[CACHE_BACKEND]}

LANGUAGE_CODE = "en-us"
TIME_ZONE = "UTC"
USE_I18N = False
USE_TZ = True

# Static files: the built React app (frontend/dist) is served by WhiteNoise so the
# whole product can run as a single service.
STATIC_URL = "/static/"
FRONTEND_DIST_DIR = Path(os.environ.get("FRONTEND_DIST_DIR", REPO_DIR / "frontend" / "dist"))
WHITENOISE_ROOT = FRONTEND_DIST_DIR if FRONTEND_DIST_DIR.exists() else None
WHITENOISE_MAX_AGE = 3600
WHITENOISE_INDEX_FILE = True
# Vite emits content-hashed files under /assets/: cache them forever.
WHITENOISE_IMMUTABLE_FILE_TEST = r"^/?assets/"

CORS_ALLOWED_ORIGINS = env_list(
    "CORS_ALLOWED_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173"
)

REST_FRAMEWORK = {
    "DEFAULT_AUTHENTICATION_CLASSES": [],
    "DEFAULT_PERMISSION_CLASSES": ["rest_framework.permissions.AllowAny"],
    "UNAUTHENTICATED_USER": None,
    "DEFAULT_RENDERER_CLASSES": ["rest_framework.renderers.JSONRenderer"],
    "DEFAULT_PARSER_CLASSES": ["rest_framework.parsers.JSONParser"],
    "DEFAULT_THROTTLE_RATES": {
        "plan": os.environ.get("THROTTLE_PLAN", "30/min"),
        "geocode": os.environ.get("THROTTLE_GEOCODE", "120/min"),
    },
}

# Third-party services (all keyless). Identify ourselves politely; no personal data.
HTTP_USER_AGENT = os.environ.get(
    "HTTP_USER_AGENT",
    "weather-truck-routing/1.0 (+https://github.com/; demo app for truck route weather risk)",
)
# Serverless functions have a hard time limit (vercel.json sets 60 s), so retries
# there are fewer and shorter: worst case ~3 × 10 s per upstream call.
HTTP_TIMEOUT_S = float(os.environ.get("HTTP_TIMEOUT_S", "10" if ON_VERCEL else "20"))
HTTP_RETRIES = int(os.environ.get("HTTP_RETRIES", "2" if ON_VERCEL else "3"))
HTTP_RETRY_BASE_DELAY_S = float(os.environ.get("HTTP_RETRY_BASE_DELAY_S", "0.5"))
OSRM_BASE_URL = os.environ.get("OSRM_BASE_URL", "https://router.project-osrm.org")
# With a commercial key, also set OPEN_METEO_BASE_URL=https://customer-api.open-meteo.com
OPEN_METEO_BASE_URL = os.environ.get("OPEN_METEO_BASE_URL", "https://api.open-meteo.com")
OPEN_METEO_API_KEY = os.environ.get("OPEN_METEO_API_KEY", "")
# Weather locations per trip on the free tier, each one Open-Meteo "location call"
# (~600 per minute allowed). A plan uses at most WEATHER_PLAN_MAX_LOCATIONS (the
# lattice coarsens on long trips), its heatmap at most HEATMAP_MAX_POINTS, so a
# cold plan + heatmap stays within ~500 however long the trip; see docs/DESIGN.md.
# With OPEN_METEO_API_KEY the plan always uses the 0.1° lattice and the heatmap
# budget grows with trip length.
WEATHER_PLAN_MAX_LOCATIONS = int(os.environ.get("WEATHER_PLAN_MAX_LOCATIONS", "280"))
HEATMAP_MAX_POINTS = int(os.environ.get("HEATMAP_MAX_POINTS", "220"))
PHOTON_BASE_URL = os.environ.get("PHOTON_BASE_URL", "https://photon.komoot.io")
NOMINATIM_BASE_URL = os.environ.get("NOMINATIM_BASE_URL", "https://nominatim.openstreetmap.org")

if not DEBUG:
    SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")
    SECURE_CONTENT_TYPE_NOSNIFF = True

LOGGING = {
    "version": 1,
    "disable_existing_loggers": False,
    "handlers": {"console": {"class": "logging.StreamHandler"}},
    "root": {"handlers": ["console"], "level": os.environ.get("LOG_LEVEL", "INFO")},
    "loggers": {"httpx": {"level": "WARNING"}, "httpcore": {"level": "WARNING"}},
}
