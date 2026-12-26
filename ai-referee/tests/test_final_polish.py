"""Final polish add-on tests: stream self-test, Twitch refresh + rate queue,
match-start presence / no-show / host-stall timers, and worker presence routes."""

from __future__ import annotations

import sys
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

SERVICE_DIR = Path(__file__).resolve().parents[1]
TESTS_DIR = Path(__file__).resolve().parent
for _p in (str(SERVICE_DIR), str(TESTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from evidence_locker import EvidenceConfig, EvidenceLocker  # noqa: E402
from gatekeeper import (  # noqa: E402
    GatekeeperConfig,
    GatekeeperService,
    HelixClient,
    HelixError,
    PreflightRequest,
    SupabaseTwitchTokenStore,
    get_gatekeeper_service,
    router as gatekeeper_router,
)
from helix_queue import HelixRateQueue, get_helix_rate_queue, reset_helix_rate_queue  # noqa: E402
from test_evidence_locker import make_locker  # noqa: E402
from test_gatekeeper import (  # noqa: E402
    FakeHelix,
    FakeHttp,
    FakeProbe,
    FakeResponse,
    _DEFAULT,
    make_hud,
    make_sample,
    make_service,
)
from test_vision_worker import (  # noqa: E402
    H2H_ID,
    T_ID,
    TM_ID,
    FakeRepository,
    FakeVisionOcr,
    h2h_params,
    make_hub,
    tournament_params,
)
from twitch_auth import OAUTH_URL  # noqa: E402
from vision_engine import FrameAnalysis  # noqa: E402
from vision_guardrails import (  # noqa: E402
    FORMAT_SAME_LOBBY,
    FORMAT_SEPARATE_LOBBY,
    PRESENCE_ACTIVE,
    PRESENCE_IDLE,
    PRESENCE_IN_LOBBY,
    PRESENCE_LIVE_MATCH,
    PRESENCE_OFFLINE,
    StartPresenceTracker,
)
from vision_worker import (  # noqa: E402
    get_vision_hub,
    router as vision_router,
)


def fast_queue(**overrides) -> HelixRateQueue:
    state = {"now": 0.0}

    def sleep(seconds: float) -> None:
        state["now"] += float(seconds)

    base = dict(capacity=8, refill_per_sec=1000.0, clock=lambda: state["now"], sleep=sleep)
    base.update(overrides)
    return HelixRateQueue(**base)


# ---------------------------------------------------------------------------
# 7) Helix rate-limit queue + OAuth refresh
# ---------------------------------------------------------------------------
def test_helix_rate_queue_throttles_burst_in_order_and_reports_snapshot():
    state = {"now": 0.0}
    sleeps: list[float] = []

    def sleep(seconds: float) -> None:
        sleeps.append(float(seconds))
        state["now"] += float(seconds)

    queue = HelixRateQueue(capacity=2, refill_per_sec=1.0, clock=lambda: state["now"], sleep=sleep)
    ran: list[int] = []
    for index in range(4):
        queue.run(ran.append, index)
    assert ran == [0, 1, 2, 3]  # FIFO order is preserved
    assert len(sleeps) == 2 and all(seconds == pytest.approx(1.0) for seconds in sleeps)
    snap = queue.snapshot()
    assert queue.calls == 4
    assert snap["capacity"] == 2 and snap["refill_per_sec"] == 1.0
    assert snap["wait_seconds"] == pytest.approx(2.0, abs=0.05)


def test_helix_queue_singleton_helpers():
    previous = get_helix_rate_queue()
    try:
        replacement = fast_queue(capacity=3)
        returned = reset_helix_rate_queue(replacement)
        assert returned is previous
        assert get_helix_rate_queue() is replacement
    finally:
        reset_helix_rate_queue(previous)


def test_helix_clip_and_marker_writes_go_through_the_rate_queue():
    calls: list[str] = []

    def handler(method, url, params, headers):
        calls.append(f"{method} {url}")
        if url == OAUTH_URL:
            return FakeResponse(200, {"access_token": "app-token", "expires_in": 3600})
        if url.endswith("/helix/clips"):
            return FakeResponse(202, {"data": [{"id": "ClipQueue1", "edit_url": "https://clips.twitch.tv/edit/ClipQueue1"}]})
        if url.endswith("/helix/streams/markers"):
            return FakeResponse(200, {"data": [{"id": "marker-1", "position_seconds": 5}]})
        return FakeResponse(404, {})

    queue = fast_queue()
    client = HelixClient(
        "cid", "csec", "user-token",
        http_client=FakeHttp(handler),
        rate_queue=queue,
    )
    clip = client.create_clip("42")
    assert clip["clip_id"] == "ClipQueue1"
    marker = client.create_stream_marker("42", "VANTA match start")
    assert marker["marker_id"] == "marker-1"
    assert queue.calls == 2  # only the two POST writes were throttled
    assert sum(1 for call in calls if call == "POST https://api.twitch.tv/helix/clips") == 1
    assert sum(1 for call in calls if "POST" in call and "/helix/streams/markers" in call) == 1
    assert any(call == f"POST {OAUTH_URL}" for call in calls)


def test_helix_refreshes_expired_token_before_marker_and_persists_rotation():
    marker_auth: list[str] = []

    def handler(method, url, params, headers):
        if url == OAUTH_URL:
            if params.get("grant_type") == "refresh_token":
                assert params["refresh_token"] == "refresh-old"
                assert params["client_id"] == "cid" and params["client_secret"] == "csec"
                return FakeResponse(200, {"access_token": "fresh-token", "refresh_token": "refresh-new", "expires_in": 3600})
            return FakeResponse(200, {"access_token": "app-token", "expires_in": 3600})
        if url.endswith("/helix/streams/markers"):
            marker_auth.append(headers["Authorization"])
            return FakeResponse(200, {"data": [{"id": "marker-ok", "position_seconds": 3}]})
        return FakeResponse(404, {})

    saved: list[tuple[str, dict]] = []

    class Store:
        def load(self, login):
            return None

        def save(self, login, record):
            saved.append((login, dict(record)))
            return True

    queue = fast_queue()
    client = HelixClient(
        "cid", "csec", None,
        user_access_tokens={"NovaStriker": "expired-token"},
        user_refresh_tokens={"novastriker": "refresh-old"},
        initial_tokens={"novastriker": {"access_token": "expired-token", "expires_at": 1.0}},
        token_store=Store(),
        http_client=FakeHttp(handler),
        rate_queue=queue,
    )
    marker = client.create_stream_marker("42", "VANTA match start", login="novastriker")
    assert marker["marker_id"] == "marker-ok"
    assert client.refresh_count == 1
    assert client.last_refresh and client.last_refresh["login"] == "novastriker"
    assert client.user_access_tokens["novastriker"] == "fresh-token"
    assert client.user_refresh_tokens["novastriker"] == "refresh-new"
    assert marker_auth == ["Bearer fresh-token"]
    assert len(saved) == 1
    login, record = saved[0]
    assert login == "novastriker"
    assert record["access_token"] == "fresh-token" and record["refresh_token"] == "refresh-new"
    assert queue.calls == 1


def test_helix_401_retries_once_after_refresh_token_exchange():
    marker_tokens: list[str] = []
    refreshes = {"count": 0}

    def handler(method, url, params, headers):
        if url == OAUTH_URL:
            refreshes["count"] += 1
            return FakeResponse(200, {"access_token": "fresh-token", "refresh_token": "refresh-2", "expires_in": 3600})
        if url.endswith("/helix/streams/markers"):
            token = headers["Authorization"].replace("Bearer ", "")
            marker_tokens.append(token)
            if token == "stale-token":
                return FakeResponse(401, {"message": "Invalid OAuth token"})
            return FakeResponse(200, {"data": [{"id": "marker-after-retry", "position_seconds": 2}]})
        return FakeResponse(404, {})

    client = HelixClient(
        "cid", "csec", "stale-token",
        user_access_tokens={"novastriker": "stale-token"},
        user_refresh_tokens={"novastriker": "refresh-1"},
        initial_tokens={"novastriker": {"access_token": "stale-token", "expires_at": 4_102_444_800.0}},
        http_client=FakeHttp(handler),
        rate_queue=fast_queue(),
    )
    marker = client.create_stream_marker("42", "VANTA match start", login="novastriker")
    assert marker["marker_id"] == "marker-after-retry"
    assert marker_tokens == ["stale-token", "fresh-token"]
    assert refreshes["count"] == 1 and client.refresh_count == 1


def test_helix_prepare_user_token_reports_configuration_and_missing_refresh():
    def handler(method, url, params, headers):
        if url == OAUTH_URL:
            return FakeResponse(400, {"message": "Invalid refresh token"})
        return FakeResponse(404, {})

    client = HelixClient(
        "cid", "csec", None,
        user_access_tokens={"novastriker": "expired-token"},
        user_refresh_tokens={"novastriker": "bad-refresh"},
        initial_tokens={"novastriker": {"expires_at": 1.0}},
        http_client=FakeHttp(handler),
        rate_queue=fast_queue(),
    )
    info = client.prepare_user_token("novastriker")
    assert info["login"] == "novastriker"
    assert info["refresh_configured"] is True
    assert info["refreshed"] is False
    assert info["code"] == "token_refresh_failed"
    # The old token is still reported as present so callers can surface the error.
    assert info["token_present"] is True

    no_refresh = HelixClient("cid", "csec", "global-token", http_client=FakeHttp(handler), rate_queue=fast_queue())
    assert no_refresh.prepare_user_token("novastriker") == {
        "login": "novastriker",
        "token_present": True,
        "refresh_configured": False,
        "refreshed": False,
    }


def test_helix_prepare_user_token_refreshes_env_token_without_expiry_once():
    refreshes = {"count": 0}

    def handler(method, url, params, headers):
        if url == OAUTH_URL:
            refreshes["count"] += 1
            assert params.get("grant_type") == "refresh_token"
            assert params.get("refresh_token") == "refresh-env"
            return FakeResponse(200, {"access_token": "fresh-env-token", "refresh_token": "refresh-env-2", "expires_in": 3600})
        return FakeResponse(404, {})

    client = HelixClient(
        "cid", "csec", None,
        user_access_tokens={"novastriker": "expired-env-token"},
        user_refresh_tokens={"novastriker": "refresh-env"},
        http_client=FakeHttp(handler),
        rate_queue=fast_queue(),
    )
    info = client.prepare_user_token("novastriker")
    assert info["token_present"] is True and info["refresh_configured"] is True and info["refreshed"] is True
    assert client.user_access_tokens["novastriker"] == "fresh-env-token"
    assert client.user_refresh_tokens["novastriker"] == "refresh-env-2"
    assert refreshes["count"] == 1
    # The known expiry from the refresh response prevents a refresh on every later preflight.
    again = client.prepare_user_token("novastriker")
    assert again["refreshed"] is False and again["token_present"] is True
    assert refreshes["count"] == 1 and client.refresh_count == 1


def test_supabase_twitch_token_store_loads_and_saves_service_role_rows():
    calls: list[dict] = []

    class CapturingHttp:
        def request(self, method, url, params=None, headers=None, json=None, timeout=None):
            calls.append({"method": method, "url": url, "params": params or {}, "headers": headers or {}, "json": json})
            if method == "GET":
                return FakeResponse(200, [{
                    "login": "nova", "access_token": "stored-token", "refresh_token": "stored-refresh",
                    "expires_at": "2026-12-25T01:00:00Z", "twitch_user_id": "42",
                }])
            return FakeResponse(201, None)

    store = SupabaseTwitchTokenStore("https://project.supabase.test/", "service-key", http_client=CapturingHttp())
    row = store.load("Nova")
    assert row == {
        "access_token": "stored-token",
        "refresh_token": "stored-refresh",
        "expires_at": "2026-12-25T01:00:00Z",
        "twitch_user_id": "42",
    }
    assert calls[0]["url"] == "https://project.supabase.test/rest/v1/twitch_oauth_tokens"
    assert calls[0]["params"]["login"] == "eq.nova"
    assert calls[0]["headers"]["Authorization"] == "Bearer service-key"

    assert store.save("Nova", {
        "access_token": "new-token", "refresh_token": "new-refresh", "expires_at": 1_800_000_000.0, "twitch_user_id": "42",
    }) is True
    save_call = calls[1]
    assert save_call["method"] == "POST"
    assert save_call["params"] == {"on_conflict": "login"}
    assert "resolution=merge-duplicates" in save_call["headers"]["Prefer"]
    assert save_call["json"]["login"] == "nova"
    assert save_call["json"]["access_token"] == "new-token"
    assert save_call["json"]["expires_at"].endswith("Z")

    # A store without credentials is a silent no-op.
    empty = SupabaseTwitchTokenStore("", "")
    assert empty.load("nova") is None and empty.save("nova", {"access_token": "x"}) is False


def test_gatekeeper_config_from_env_reads_refresh_tokens_and_supabase(monkeypatch):
    monkeypatch.setenv("TWITCH_REFRESH_TOKEN", " default-refresh ")
    monkeypatch.setenv("TWITCH_USER_REFRESH_TOKENS", '{"NovaStriker": "r-nova", "empty": ""}')
    monkeypatch.setenv("SUPABASE_URL", "https://project.supabase.test")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "service-key")
    config = GatekeeperConfig.from_env()
    assert config.twitch_refresh_token == "default-refresh"
    assert config.twitch_user_refresh_tokens == {"novastriker": "r-nova"}
    assert config.supabase_url == "https://project.supabase.test"
    assert config.supabase_service_role_key == "service-key"


class RecordingRefreshHelix(FakeHelix):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.events: list[tuple] = []

    def prepare_user_token(self, channel: str):
        self.events.append(("prepare_user_token", channel))
        return {"login": channel.lower(), "token_present": True, "refresh_configured": True, "refreshed": True}

    def get_user(self, login: str):
        self.events.append(("get_user", login))
        return super().get_user(login)

    def get_stream(self, login: str):
        self.events.append(("get_stream", login))
        return super().get_stream(login)


def test_preflight_refreshes_user_token_before_module_a_checks():
    helix = RecordingRefreshHelix(stream=_DEFAULT, vod=_DEFAULT, clip=_DEFAULT)
    service = make_service(helix=helix)
    result = service.preflight(PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234"))
    assert helix.events[0] == ("prepare_user_token", "novastriker")
    assert helix.events[1][0] in {"get_user", "get_stream"}
    assert result["match"]["token_refresh"] == {
        "login": "novastriker", "token_present": True, "refresh_configured": True, "refreshed": True,
    }


# ---------------------------------------------------------------------------
# 1) Player "Test My Stream" 5-second dry run (zero escrow impact)
# ---------------------------------------------------------------------------
def test_self_test_returns_green_readiness_checklist_and_zero_escrow_fields():
    service = make_service()
    request = PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234", self_test=True)
    result = service.self_test(request)
    assert result["dry_run"] is True
    assert result["self_test"] is True
    assert result["sample_seconds"] == 5.0
    assert result["escrow_impact"] == "none"
    ids = [item["id"] for item in result["readiness"]]
    assert ids == ["live", "quality", "vod", "clips", "hud"]
    by_id = {item["id"]: item for item in result["readiness"]}
    assert by_id["live"]["label"] == "Stream is live on Twitch"
    assert by_id["quality"]["label"] == "Bitrate & resolution (720p30 / 720p60 / 1080p60)"
    assert by_id["vod"]["label"] == "VODs enabled (Store past broadcasts)"
    assert by_id["clips"]["label"] == "Clips enabled"
    assert by_id["hud"]["label"] == "Gamertag OCR readability"
    for item in result["readiness"]:
        assert item["ready"] is True and item["status"] == "pass"
        assert item["code"] and item["message"]
    assert result["ready_count"] == 5 and result["total_count"] == 5
    assert result["passed"] is True
    # No wallet, escrow, settlement or bracket keys are touched by the dry run.
    assert "wallet" not in result and "settlement" not in result and "bracket" not in result


def test_self_test_marks_failed_checks_red_without_blocking_others():
    helix = FakeHelix(
        stream=_DEFAULT,
        vod=_DEFAULT,
        clip=HelixError("Clips are disabled for this channel", code="clips_disabled"),
    )
    service = make_service(helix=helix)
    result = service.self_test(PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234"))
    by_id = {item["id"]: item for item in result["readiness"]}
    assert result["dry_run"] is True and result["escrow_impact"] == "none"
    assert by_id["live"]["ready"] is True and by_id["vod"]["ready"] is True
    assert by_id["clips"]["ready"] is False
    assert by_id["clips"]["status"] == "fail"
    assert by_id["hud"]["ready"] is True  # still gives the player every actionable check
    assert result["ready_count"] == 4 and result["total_count"] == 5
    assert result["passed"] is False


def test_self_test_endpoint_runs_dry_run():
    service = make_service()
    app = FastAPI()
    app.include_router(gatekeeper_router)
    app.dependency_overrides[get_gatekeeper_service] = lambda: service
    client = TestClient(app)
    response = client.post(
        "/gatekeeper/self-test",
        json={"channel": "novastriker", "in_game_gamertag": "NovaStriker#1234", "game_id": "warzone"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["dry_run"] is True and body["escrow_impact"] == "none"
    assert body["sample_seconds"] == 5.0
    assert [item["id"] for item in body["readiness"]] == ["live", "quality", "vod", "clips", "hud"]


def test_evidence_locker_backup_clip_uses_rate_queue():
    helix_calls: list = []
    locker = make_locker(helix_calls=helix_calls)
    queue = fast_queue()
    locker.rate_queue = queue
    clip = locker.create_backup_clip(broadcaster_id="1001", login="novaclutch", title="VANTA backup")
    assert clip and clip["id"] == "ClipBackup123"
    assert queue.calls == 1
    assert any(request.url.path == "/helix/clips" for request in helix_calls)
    # Constructor wiring also accepts an explicit queue.
    explicit = fast_queue()
    wired = EvidenceLocker(
        supabase_url="https://project.supabase.test",
        service_role_key="service-key",
        config=EvidenceConfig(bucket="vision-evidence", twitch_client_id="cid", twitch_client_secret="csec"),
        storage_client=locker._storage_client,
        helix_client=locker._helix_client,
        rate_queue=explicit,
    )
    assert wired.rate_queue is explicit


# ---------------------------------------------------------------------------
# 2) Smart 10-minute start / no-show timer + 5-minute host stall
# ---------------------------------------------------------------------------
def test_start_presence_separate_lobby_awards_no_show_after_10_minutes():
    tracker = StartPresenceTracker(format_kind=FORMAT_SEPARATE_LOBBY, game_id="pubg", now=0.0)
    snap = tracker.report("player1", PRESENCE_LIVE_MATCH, now=100.0)
    assert snap["status"] == "MONITORING"
    assert snap["first_ready_slot"] == "player1"
    assert snap["no_show_seconds_remaining"] == pytest.approx(600.0)
    idle = tracker.report("player2", PRESENCE_IDLE, now=500.0)
    assert idle["status"] == "MONITORING" and idle["no_show_forfeit"] is False
    before = tracker.evaluate(699.0)
    assert before["status"] == "MONITORING" and before["no_show_seconds_remaining"] == pytest.approx(1.0)
    awarded = tracker.evaluate(700.0)
    assert awarded["status"] == "NO_SHOW_AWARDED"
    assert awarded["winner_slot"] == "player1"
    assert awarded["resolution_rule"] == "NO_SHOW_FORFEIT"
    assert awarded["no_show_forfeit"] is True
    assert awarded["no_show_deadline"] is None
    # Further reports are ignored after the forfeit is awarded.
    assert tracker.report("player2", PRESENCE_LIVE_MATCH, now=800.0)["ignored"] is True
    assert tracker.status == "NO_SHOW_AWARDED"


def test_start_presence_separate_lobby_offline_and_both_live_cancel():
    offline = StartPresenceTracker(format_kind=FORMAT_SEPARATE_LOBBY, game_id="warzone", now=0.0)
    offline.report("player2", PRESENCE_LIVE_MATCH, now=10.0)
    offline.report("player1", PRESENCE_OFFLINE, now=20.0)
    result = offline.evaluate(610.0)
    assert result["status"] == "NO_SHOW_AWARDED" and result["winner_slot"] == "player2"

    both = StartPresenceTracker(format_kind=FORMAT_SEPARATE_LOBBY, game_id="warzone", now=0.0)
    both.report("player1", PRESENCE_LIVE_MATCH, now=10.0)
    both.report("player2", PRESENCE_LIVE_MATCH, now=30.0)
    snap = both.evaluate(30.0)
    assert snap["status"] == "CANCELLED" and snap["no_show_forfeit"] is False
    assert snap["started_at"] is not None and snap["no_show_deadline"] is None
    assert both.evaluate(9999.0)["status"] == "CANCELLED"


def test_start_presence_same_lobby_no_show_and_wrong_game():
    tracker = StartPresenceTracker(format_kind=FORMAT_SAME_LOBBY, game_id="r6siege", now=0.0)
    tracker.report("player1", PRESENCE_IN_LOBBY, live_correct_game=True, now=0.0)
    wrong = tracker.report("player2", PRESENCE_LIVE_MATCH, live_correct_game=False, now=50.0)
    assert wrong["player_2_live_correct_game"] is False
    assert wrong["status"] == "MONITORING"
    snap = tracker.evaluate(600.0)
    assert snap["status"] == "NO_SHOW_AWARDED"
    assert snap["winner_slot"] == "player1" and snap["resolution_rule"] == "NO_SHOW_FORFEIT"

    # A player live in the wrong game never counts as ready.
    wrong_state = StartPresenceTracker(format_kind=FORMAT_SAME_LOBBY, game_id="r6siege", now=0.0)
    wrong_state.report("player1", PRESENCE_IN_LOBBY, now=0.0)
    snap = wrong_state.report("player2", "LIVE_WRONG_GAME", now=10.0)
    assert snap["player_2_state"] == "LIVE_WRONG_GAME"
    assert snap["player_2_live_correct_game"] is False
    assert wrong_state.evaluate(600.0)["status"] == "NO_SHOW_AWARDED"


def test_start_presence_same_lobby_host_stall_after_5_minutes_both_in_lobby():
    tracker = StartPresenceTracker(format_kind=FORMAT_SAME_LOBBY, game_id="r6siege", now=0.0)
    tracker.report("player1", PRESENCE_IN_LOBBY, now=0.0)
    first = tracker.report("player2", PRESENCE_IN_LOBBY, now=10.0)
    assert first["status"] == "MONITORING"
    assert first["both_in_lobby_since"] is not None
    assert first["host_stall_review"] is False
    early = tracker.evaluate(309.0)
    assert early["status"] == "MONITORING" and early["host_stall_review"] is False
    flagged = tracker.evaluate(310.0)
    assert flagged["status"] == "HOST_STALL_REVIEW"
    assert flagged["host_stall_review"] is True
    assert flagged["host_stall_flagged_at"] is not None
    assert flagged["no_show_forfeit"] is False and flagged["winner_slot"] is None


def test_start_presence_same_lobby_start_cancels_host_stall_timer_and_validates():
    tracker = StartPresenceTracker(format_kind=FORMAT_SAME_LOBBY, game_id="r6siege", now=0.0)
    tracker.report("player1", PRESENCE_IN_LOBBY, now=0.0)
    tracker.report("player2", PRESENCE_IN_LOBBY, now=10.0)
    started = tracker.report("player1", PRESENCE_LIVE_MATCH, now=100.0)
    assert started["status"] == "CANCELLED" and started["started_at"] is not None
    assert tracker.evaluate(10_000.0)["status"] == "CANCELLED"
    assert tracker.evaluate(10_000.0)["host_stall_review"] is False

    with pytest.raises(ValueError):
        StartPresenceTracker(format_kind="split_screen")
    with pytest.raises(ValueError):
        tracker.report("player9", PRESENCE_ACTIVE, now=1.0)
    with pytest.raises(ValueError):
        tracker.report("player1", "WARMUP", now=1.0)


# ---------------------------------------------------------------------------
# Worker presence reporting, routes, evaluate sweep
# ---------------------------------------------------------------------------
class PresenceRepository(FakeRepository):
    def __init__(self, templates=None) -> None:
        super().__init__(templates=templates)
        self.presence_reports: list[dict] = []
        self.evaluate_calls: list[str | None] = []
        self.presence_response: dict = {"watch_id": "w-1", "status": "MONITORING"}

    def report_match_presence(self, payload: dict):
        self.presence_reports.append(dict(payload))
        return dict(self.presence_response)

    def evaluate_start_watches(self, now_iso: str | None = None):
        self.evaluate_calls.append(now_iso)
        return {"processed": 1, "no_show_awarded": 0, "host_stall_review": 0, "evaluated_at": now_iso}


def test_worker_session_reports_initial_presence_for_separate_and_same_lobby():
    repo = PresenceRepository()
    hub = make_hub(repo=repo, ocr=FakeVisionOcr())

    pubg = hub.create_session(h2h_params("pubg"))
    assert pubg.format_kind == FORMAT_SEPARATE_LOBBY
    assert pubg.snapshot()["format_kind"] == FORMAT_SEPARATE_LOBBY
    assert len(repo.presence_reports) == 1
    first = repo.presence_reports[0]
    assert first["h2h_match_id"] == H2H_ID
    assert first["player_slot"] == "player1"
    assert first["state"] == "IDLE"
    assert first["game_id"] == "pubg" and first["format_kind"] == FORMAT_SEPARATE_LOBBY
    assert first["now"].endswith("+00:00")
    assert pubg.snapshot()["presence_reports"] == 1

    r6 = hub.create_session(h2h_params("r6siege", player_slot="player2", gamertag="BravoGG", twitch_login="bravogg"))
    assert r6.format_kind == FORMAT_SAME_LOBBY
    assert r6.snapshot()["format_kind"] == FORMAT_SAME_LOBBY
    second = repo.presence_reports[1]
    assert second["player_slot"] == "player2"
    assert second["state"] == "IDLE" and second["format_kind"] == FORMAT_SAME_LOBBY

    tournament = hub.create_session(tournament_params("pubg"))
    third = repo.presence_reports[2]
    assert third["tournament_id"] == T_ID and third["tournament_match_id"] == TM_ID
    assert "h2h_match_id" not in third
    assert third["state"] == "IDLE"
    assert tournament.scope_key == f"tour:{T_ID}:{TM_ID}:player2"


def test_worker_session_does_not_write_presence_for_sandbox_sessions():
    repo = PresenceRepository()
    hub = make_hub(repo=repo, ocr=FakeVisionOcr())
    from test_vision_part4 import sandbox_params

    session = hub.create_session(sandbox_params("pubg"))
    assert repo.presence_reports == []
    report = session.report_presence(PRESENCE_LIVE_MATCH)
    assert report["sandbox"] is True and report["ignored"] is True
    assert repo.presence_reports == []


def test_worker_session_reports_wrong_game_and_active_once_on_first_gameplay():
    repo = PresenceRepository()
    clock_values = {"now": 1000.0}
    hub = make_hub(repo=repo, ocr=FakeVisionOcr(), clock=lambda: clock_values["now"])
    session = hub.create_session(h2h_params("r6siege"))
    assert repo.presence_reports[-1]["state"] == "IDLE"

    wrong = session.report_presence("LIVE_WRONG_GAME", now=1010.0)
    assert wrong["payload"]["live_correct_game"] is False
    assert repo.presence_reports[-1]["state"] == "LIVE_WRONG_GAME"
    assert repo.presence_reports[-1]["live_correct_game"] is False

    before = len(repo.presence_reports)
    session._process_analysis(FrameAnalysis(flags={}), 1020.0)
    assert [item["state"] for item in repo.presence_reports[before:]] == ["ACTIVE"]
    active_payload = repo.presence_reports[-1]
    assert active_payload["live_correct_game"] is True
    assert active_payload["now"].endswith("+00:00")
    # A second gameplay frame does not re-send ACTIVE.
    session._process_analysis(FrameAnalysis(flags={}), 1021.0)
    assert len(repo.presence_reports) == before + 1
    assert session.snapshot()["presence"]["status"] == "CANCELLED"


def test_worker_separate_lobby_sessions_do_not_both_start_ready():
    repo = PresenceRepository()
    hub = make_hub(repo=repo, ocr=FakeVisionOcr())
    player_a = hub.create_session(h2h_params("pubg", player_slot="player1", gamertag="AlphaGG", twitch_login="alphagg"))
    player_b = hub.create_session(
        h2h_params("pubg", player_slot="player2", gamertag="BravoGG", twitch_login="bravogg")
    )
    # Both watcher sessions start IDLE; a warmup/main-menu frame keeps Player B IDLE.
    assert [item["state"] for item in repo.presence_reports] == ["IDLE", "IDLE"]
    player_b._process_analysis(FrameAnalysis(flags={"warmup": True}), 500.0)
    player_b._process_analysis(FrameAnalysis(flags={"main_menu": True}), 505.0)
    assert [item["state"] for item in repo.presence_reports] == ["IDLE", "IDLE"]
    # Player A enters the actual match: only Player A becomes ACTIVE (ready).
    player_a._process_analysis(FrameAnalysis(flags={"plane_infil": True}), 510.0)
    assert repo.presence_reports[-1]["player_slot"] == "player1"
    assert repo.presence_reports[-1]["state"] == "ACTIVE"
    assert repo.presence_reports[-1]["live_correct_game"] is True
    assert player_a.snapshot()["presence"]["status"] == "MONITORING"
    assert player_b.snapshot()["presence"]["player_2_state"] == "IDLE"


def test_worker_same_lobby_reports_in_lobby_and_offline_online_presence():
    repo = PresenceRepository()
    hub = make_hub(repo=repo, ocr=FakeVisionOcr())
    session = hub.create_session(h2h_params("r6siege"))
    assert repo.presence_reports[-1]["state"] == "IDLE"
    session._process_analysis(FrameAnalysis(flags={"lobby": True}), 100.0)
    session._process_analysis(FrameAnalysis(flags={"lobby": True}), 101.0)
    assert [item["state"] for item in repo.presence_reports] == ["IDLE", "IN_LOBBY"]
    session._process_analysis(FrameAnalysis(flags={"main_menu": True}), 102.0)
    assert repo.presence_reports[-1]["state"] == "IDLE"
    session.handle_stream_offline(110.0)
    assert repo.presence_reports[-1]["state"] == "OFFLINE"
    session.handle_stream_online(120.0)
    assert repo.presence_reports[-1]["state"] == "IDLE"
    session._process_analysis(FrameAnalysis(flags={}), 130.0)
    assert repo.presence_reports[-1]["state"] == "ACTIVE"
    hub.stop_session(session.session_id)
    assert repo.presence_reports[-1]["state"] == "OFFLINE"


def test_worker_presence_routes_and_evaluate_sweep():
    repo = PresenceRepository()
    hub = make_hub(repo=repo, ocr=FakeVisionOcr())
    session = hub.create_session(h2h_params("r6siege"))
    app = FastAPI()
    app.include_router(vision_router)
    app.dependency_overrides[get_vision_hub] = lambda: hub
    client = TestClient(app)

    response = client.post("/vision/start-watches/presence", json={
        "session_id": session.session_id,
        "state": "LIVE_MATCH",
        "live_correct_game": True,
    })
    assert response.status_code == 200
    body = response.json()
    assert body["reported"] == "LIVE_MATCH"
    assert body["response"]["watch_id"] == "w-1"
    assert repo.presence_reports[-1]["state"] == "LIVE_MATCH"

    raw = client.post("/vision/start-watches/presence", json={
        "tournament_id": T_ID,
        "tournament_match_id": TM_ID,
        "player_slot": "player2",
        "state": "OFFLINE",
        "format_kind": "separate_lobby",
        "now": "2026-12-25T01:00:00Z",
    })
    assert raw.status_code == 200
    assert raw.json()["configured"] is True
    last = repo.presence_reports[-1]
    assert last["tournament_id"] == T_ID and last["state"] == "OFFLINE"
    assert last["now"] == "2026-12-25T01:00:00Z"

    missing = client.post("/vision/start-watches/presence", json={"session_id": "vs_missing", "state": "ACTIVE"})
    assert missing.status_code == 404
    invalid = client.post("/vision/start-watches/presence", json={"h2h_match_id": H2H_ID, "state": "BOGUS"})
    assert invalid.status_code == 422
    bad_scope = client.post("/vision/start-watches/presence", json={"state": "ACTIVE"})
    assert bad_scope.status_code == 422

    evaluated = client.post("/vision/start-watches/evaluate", json={"now": "2026-12-25T01:10:00Z"})
    assert evaluated.status_code == 200
    assert evaluated.json()["processed"] == 1
    assert repo.evaluate_calls == ["2026-12-25T01:10:00Z"]
    evaluated_default = client.post("/vision/start-watches/evaluate", json={})
    assert evaluated_default.status_code == 200
    assert repo.evaluate_calls[-1] is None


def test_hub_evaluate_start_watches_handles_unconfigured_and_errors():
    from vision_worker import NullVisionRepository, VisionWorkerHub

    hub = VisionWorkerHub(repository=NullVisionRepository(), ocr_factory=lambda: FakeVisionOcr())
    assert hub.evaluate_start_watches() == {"processed": 0, "configured": False}

    class BrokenRepo(PresenceRepository):
        def evaluate_start_watches(self, now_iso=None):
            raise RuntimeError("rpc unavailable")

    broken = VisionWorkerHub(repository=BrokenRepo(), ocr_factory=lambda: FakeVisionOcr())
    result = broken.evaluate_start_watches()
    assert result["processed"] == 0 and "rpc unavailable" in result["error"]
    assert broken.report_start_presence({"h2h_match_id": H2H_ID, "state": "IDLE"})["configured"] is True


def test_main_settlement_loop_runs_evaluate_start_watches():
    source = (SERVICE_DIR / "main.py").read_text(encoding="utf-8")
    assert "hub.evaluate_start_watches" in source


def test_worker_presence_without_repo_method_does_not_count_persist_errors():
    repo = FakeRepository()  # older fake: no presence methods
    hub = make_hub(repo=repo, ocr=FakeVisionOcr())
    session = hub.create_session(h2h_params("pubg"))
    assert session.presence_reports == 1
    assert session.persist_errors == 0
    assert session.last_presence_response is None
    result = hub.evaluate_start_watches()
    assert result["processed"] == 0 and result["configured"] is False
