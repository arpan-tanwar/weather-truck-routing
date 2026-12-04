from django.conf import settings
from django.http import FileResponse, Http404, HttpRequest
from django.urls import include, path, re_path


def spa_index(request: HttpRequest) -> FileResponse:
    """Serve the built React app's index.html for client-side routes."""
    index = settings.FRONTEND_DIST_DIR / "index.html"
    if not index.exists():
        raise Http404("Frontend build not found. Run `npm run build` in frontend/.")
    return FileResponse(index.open("rb"), content_type="text/html")


urlpatterns = [
    path("api/", include("routing.urls")),
    re_path(r"^(?!api/).*$", spa_index, name="spa"),
]
