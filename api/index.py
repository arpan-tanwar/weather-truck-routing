"""Vercel entry point: the Django API as one Python serverless function.

``vercel.json`` rewrites ``/api/*`` here; Django still sees the original path
(``/api/routes/plan``) and routes it as usual. The static React build is served
by Vercel's CDN, not by this function.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "config.settings")

from django.core.wsgi import get_wsgi_application  # noqa: E402

# Vercel's Python runtime serves the WSGI callable named ``app``.
app = get_wsgi_application()
