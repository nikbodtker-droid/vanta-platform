"""Security and hardware hardening tests for the VANTA AI worker."""

from __future__ import annotations

import sys
import types
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

SERVICE_DIR = Path(__file__).resolve().parents[1]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

import clip_review  # noqa: E402
import hardware  # noqa: E402
import ocr_readers  # noqa: E402
import twitch_auth  # noqa: E402
from evidence_locker import EvidenceConfig, EvidenceLocker  # noqa: E402
from gatekeeper import HelixClient  # noqa: E402
from main import create_app  # noqa: E402

SECRET = "test-worker-secret"
AUTH = {"X-VANTA-WORKER-SECRET": SECRET}
GAMES = {"games": {"warzone": {"display_name": "Warzone"}}}


def _client(make_settings, secret: str = SECRET) -> TestClient:
    settings = make_settings(worker_secret=secret)
    app = create_app(settings, start_cleanup=False, games_config=GAMES)
    return TestClient(app)


def test_worker_secret_required_on_all_worker_endpoints(make_settings):
    with _client(make_settings) as client:
        for method, path in [
            ("get", "/health"),
            ("get", "/healthz"),
            ("post", "/gatekeeper/test"),
            ("post", "/gatekeeper/self-test"),
            ("post", "/stream/start"),
            ("post", "/stream/stop"),
            ("post", "/sandbox/run"),
            ("get", "/vision/health"),
            ("get", "/clip-review/health"),
            ("post", "/start-wager"),
        ]:
            kwargs = {"json": {}} if method == "post" else {}
            denied = getattr(client, method)(path, **kwargs)
            assert denied.status_code == 401, path
            wrong = getattr(client, method)(path, headers={"X-VANTA-WORKER-SECRET": "wrong"}, **kwargs)
            assert wrong.status_code == 401, path

        health = client.get("/health", headers=AUTH)
        assert health.status_code == 200
        body = health.json()
        assert body["worker_secret_configured"] is True
        assert body["device"] in {"CUDA GPU", "CPU Fallback"}
        assert body["hardware"]["ocr_device"] in {"CUDA GPU", "CPU Fallback"}
        assert client.get("/vision/health", headers=AUTH).status_code == 200
        assert client.post("/gatekeeper/test", headers=AUTH, json={}).status_code == 422
        assert client.post("/sandbox/run", headers=AUTH, json={}).status_code == 422

        # Twitch EventSub keeps its own HMAC verification (no shared-secret header).
        eventsub = client.post("/vision/eventsub", json={})
        assert eventsub.status_code != 401


def test_worker_fails_closed_without_configured_secret(make_settings):
    with _client(make_settings, secret="") as client:
        denied = client.get("/health", headers=AUTH)
        assert denied.status_code == 503
        assert denied.json()["detail"]["error"] == "WORKER_SECRET_NOT_CONFIGURED"


def test_standalone_clip_reader_requires_worker_secret(monkeypatch):
    monkeypatch.setenv("AI_WORKER_SECRET", SECRET)
    with TestClient(clip_review.app) as client:
        assert client.get("/clip-review/health").status_code == 401
        assert client.get("/clip-review/health", headers={"X-VANTA-WORKER-SECRET": "wrong"}).status_code == 401
        ok = client.get("/clip-review/health", headers=AUTH)
        assert ok.status_code == 200
    monkeypatch.delenv("AI_WORKER_SECRET", raising=False)
    with TestClient(clip_review.app) as client:
        denied = client.get("/clip-review/health", headers=AUTH)
        assert denied.status_code == 503
        assert denied.json()["detail"]["error"] == "WORKER_SECRET_NOT_CONFIGURED"


def test_paddle_cpu_package_reports_cpu_fallback_even_with_cuda_torch(monkeypatch):
    class _Cuda:
        @staticmethod
        def is_available():
            return True

        @staticmethod
        def get_device_name(index):
            return "Fake CUDA GPU"

    built: list[tuple[bool, dict]] = []

    class FakePaddleOCR:
        def __init__(self, **kwargs):
            built.append((bool(kwargs.get("use_gpu")), kwargs))

        def ocr(self, image):
            return []

    fake_paddle = types.SimpleNamespace(
        device=types.SimpleNamespace(is_compiled_with_cuda=lambda: False)
    )
    fake_paddleocr = types.SimpleNamespace(PaddleOCR=FakePaddleOCR)
    monkeypatch.setitem(sys.modules, "torch", types.SimpleNamespace(cuda=_Cuda, __version__="test"))
    monkeypatch.setitem(sys.modules, "paddle", fake_paddle)
    monkeypatch.setitem(sys.modules, "paddleocr", fake_paddleocr)
    monkeypatch.delenv("AI_DEVICE", raising=False)
    hardware.reset_hardware_cache()
    try:
        engine = ocr_readers.PaddleOCREngine(languages=["en"], gpu=None)
        assert engine.gpu is True  # torch detects CUDA
        engine.ensure_ready()
        assert engine.gpu is False  # CPU-only paddle build falls back cleanly
        assert engine.device == "CPU Fallback"
        assert built and built[0][0] is False
    finally:
        hardware.reset_hardware_cache()


def test_hardware_detection_uses_cuda_and_falls_back_to_cpu(monkeypatch):
    hardware.reset_hardware_cache()
    try:
        class _Cuda:
            available = False
            name = "Fake CUDA GPU"

            @staticmethod
            def is_available():
                return _Cuda.available

            @staticmethod
            def get_device_name(index):
                return _Cuda.name

        fake_torch = types.SimpleNamespace(cuda=_Cuda, __version__="test")
        monkeypatch.setitem(sys.modules, "torch", fake_torch)
        monkeypatch.delenv("AI_DEVICE", raising=False)

        hardware.reset_hardware_cache()
        assert hardware.resolve_use_gpu(None) is False
        assert hardware.hardware_summary()["ocr_device"] == "CPU Fallback"
        assert hardware.resolve_use_gpu(True) is False  # clean fallback when CUDA is absent

        _Cuda.available = True
        hardware.reset_hardware_cache()
        assert hardware.resolve_use_gpu(None) is True
        assert hardware.hardware_summary()["ocr_device"] == "CUDA GPU"
        assert hardware.hardware_summary()["yolo_device"] == "CUDA GPU"

        monkeypatch.setenv("AI_DEVICE", "cpu")
        hardware.reset_hardware_cache()
        assert hardware.resolve_use_gpu(None) is False

        monkeypatch.delenv("AI_DEVICE", raising=False)
        monkeypatch.delitem(sys.modules, "torch", raising=False)
        hardware.reset_hardware_cache()
        assert hardware.resolve_use_gpu(None) is False
    finally:
        monkeypatch.undo()
        hardware.reset_hardware_cache()


class _FakeResp:
    def __init__(self, status_code: int, payload=None, text: str = "") -> None:
        self.status_code = status_code
        self._payload = payload
        self.text = text

    def json(self):
        if self._payload is None:
            raise ValueError("no json")
        return self._payload

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


def test_gatekeeper_app_token_refreshes_on_expiry_and_401():
    calls: list[tuple[str, str, str | None]] = []

    class _Http:
        def request(self, method, url, params=None, headers=None, json=None, timeout=None):
            calls.append((method, url, (headers or {}).get("Authorization")))
            if url == twitch_auth.OAUTH_URL:
                n = sum(1 for c in calls if c[1] == twitch_auth.OAUTH_URL)
                return _FakeResp(200, {"access_token": f"app-token-{n}", "expires_in": 3600})
            auth = (headers or {}).get("Authorization")
            expected = {
                f"{twitch_auth.HELIX_BASE}/streams": "Bearer app-token-2",
                f"{twitch_auth.HELIX_BASE}/videos": "Bearer app-token-3",
                f"{twitch_auth.HELIX_BASE}/clips": "Bearer app-token-4",
            }[url]
            if auth != expected:
                return _FakeResp(401, {"message": "token expired"})
            if url.endswith("/clips"):
                return _FakeResp(202, {"data": [{"id": "clip-1"}]})
            return _FakeResp(200, {"data": [{"id": "ok", "created_at": "2026-12-25T01:00:00Z"}]})

    client = HelixClient("cid", "csec", http_client=_Http())
    assert client.get_stream("alpha") == {"id": "ok", "created_at": "2026-12-25T01:00:00Z"}
    assert client.get_latest_archive_vod("42") == {"id": "ok", "created_at": "2026-12-25T01:00:00Z"}
    assert client.create_clip("42")["clip_id"] == "clip-1"
    assert sum(1 for c in calls if c[1] == twitch_auth.OAUTH_URL) == 4
    assert client.app_token_refreshes == 3


def test_evidence_locker_backup_clip_refreshes_app_token_on_401():
    calls: list[tuple[str, str, str | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, request.url.path, request.headers.get("authorization")))
        if request.url.path == "/oauth2/token":
            n = sum(1 for c in calls if c[1] == "/oauth2/token")
            return httpx.Response(200, json={"access_token": f"tok-{n}", "expires_in": 3600})
        if request.headers.get("authorization") == "Bearer tok-1":
            return httpx.Response(401, json={"message": "revoked"})
        if request.url.path == "/helix/users":
            return httpx.Response(200, json={"data": [{"id": "1001"}]})
        if request.url.path == "/helix/clips":
            return httpx.Response(202, json={"data": [{"id": "clip-backup"}]})
        return httpx.Response(404)

    http = httpx.Client(transport=httpx.MockTransport(handler))
    locker = EvidenceLocker(
        supabase_url="https://project.test",
        service_role_key="service-key",
        config=EvidenceConfig(twitch_client_id="cid", twitch_client_secret="csec"),
        storage_client=http,
        helix_client=http,
        clock=lambda: 1_800_000_000.0,
    )
    clip = locker.create_backup_clip(login="alpha")
    assert clip and clip["id"] == "clip-backup"
    assert sum(1 for c in calls if c[1] == "/oauth2/token") == 2


def test_twitch_auth_helix_get_retries_once_after_401(monkeypatch):
    twitch_auth.invalidate_app_token()
    calls: list[str] = []
    token_calls = 0

    def fake_post(url, params=None, timeout=None):
        nonlocal token_calls
        token_calls += 1
        calls.append("token")
        return _FakeResp(200, {"access_token": f"token-{token_calls}", "expires_in": 3600})

    def fake_get(url, params=None, headers=None, timeout=None):
        calls.append(headers["Authorization"])
        if headers["Authorization"] == "Bearer token-1":
            return _FakeResp(401, {"message": "expired"})
        return _FakeResp(200, {"data": [{"id": "live"}]})

    monkeypatch.setattr(twitch_auth.httpx, "post", fake_post)
    monkeypatch.setattr(twitch_auth.httpx, "get", fake_get)
    try:
        data = twitch_auth._helix_get("/streams", {"user_login": "alpha"}, "cid", "csec")
        assert data == {"data": [{"id": "live"}]}
        assert calls == ["token", "Bearer token-1", "token", "Bearer token-2"]
    finally:
        twitch_auth.invalidate_app_token()
