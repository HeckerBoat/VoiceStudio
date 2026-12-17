"""SPA asset caching: hashed Vite bundles must be immutable, index must revalidate.

Every launch re-fetched the ~60 /assets/*.js|css chunks through StaticFiles'
ETag revalidation (a 304 round trip each) before the UI could paint — cheap
on loopback, but seconds of latency for LAN/remote clients. SpaAssetCacheMiddleware
stamps `immutable` on hashed bodies and `no-cache` on the index that references
them. FAILED before the change: no Cache-Control on any response.
"""

from __future__ import annotations

import sys
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1] / "backend"


def _client() -> TestClient:
    sys.path.insert(0, str(BACKEND_DIR))
    from main import SpaAssetCacheMiddleware

    app = FastAPI()
    app.add_middleware(SpaAssetCacheMiddleware)

    @app.get("/{path:path}")
    def echo(path: str):
        return {"path": path}

    return TestClient(app)


def test_hashed_assets_are_immutable():
    r = _client().get("/assets/index-DBCt9Wev.js")
    assert r.status_code == 200
    assert r.headers["cache-control"] == "public, max-age=31536000, immutable"


def test_index_and_root_revalidate_but_apis_are_untouched():
    client = _client()
    assert client.get("/").headers["cache-control"] == "no-cache"
    assert client.get("/index.html").headers["cache-control"] == "no-cache"
    assert "cache-control" not in client.get("/health").headers
