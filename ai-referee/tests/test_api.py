"""End-to-end API tests with fake Twitch streams + deterministic fake OCR."""

from __future__ import annotations

import hashlib
import hmac
import json
import time
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from fastapi.testclient import TestClient

from conftest import FakeFrameSource, FakeOCREngine, FakeResolver, tok, words_tokens
from main import create_app

FRAME_H, FRAME_W = 360, 640
FRAMES = {
    "player1": np.full((FRAME_H, FRAME_W, 3), 40, dtype=np.uint8),
    "player2": np.full((FRAME_H, FRAME_W, 3), 200, dtype=np.uint8),
}
GAMERTAG_1 = "NeonPhantom#8821"
GAMERTAG_2 = "RivalAce#5521"


def mini_game_config() -> dict[str, Any]:
    return {
        "display_name": "Test Arena",
        "preprocess": {"upscale": 1.0, "grayscale": True, "threshold": None, "invert": False},
        "static_counters": [
            {
                "metric": "kills",
                "label": "Kills",
                "roi": {"x": 0.0, "y": 0.0, "w": 0.15, "h": 0.15},  # processed shape (54, 96)
                "regex": r"(\d+)",
                "max_step": 50,
            }
        ],
        "event_banners": {},
        "scoreboard": {"enabled": False, "label": "None", "columns": []},
        "gamertag_regions": [
            {
                "name": "lobby_slot",
                "location": "lobby",
                "slot": True,
                "roi": {"x": 0.5, "y": 0.0, "w": 0.3, "h": 0.12},  # shape (43, 192)
            }
        ],
        "pre_match_hud": {"required_metrics": ["kills"]},
        "match_end": {
            "banners": [
                {
                    "name": "end_banner",
                    "roi": {"x": 0.2, "y": 0.4, "w": 0.4, "h": 0.2},  # shape (72, 256)
                    "victory_texts": ["VICTORY"],
                    "defeat_texts": ["DEFEAT"],
                }
            ]
        },
    }


def fresh_state() -> dict[str, dict[str, Any]]:
    return {
        "player1": {"kills": "0", "gamertag": GAMERTAG_1, "banner": None},
        "player2": {"kills": "0", "gamertag": GAMERTAG_2, "banner": None},
    }


def make_ocr(state: dict[str, dict[str, Any]]) -> FakeOCREngine:
    """Dispatch OCR by crop shape; player slot is encoded by frame brightness."""

    def responder(image: np.ndarray):
        h, w = image.shape[:2]
        slot = "player1" if float(image.mean()) < 120 else "player2"
        st = state[slot]
        if (h, w) == (54, 96):
            text = st.get("kills")
            if text is None:
                return []
            return [tok(str(text), float(st.get("kills_conf", 0.97)), 0, 0, 40, 20)]
        if (h, w) == (43, 192):
            text = st.get("gamertag")
            if not text:
                return []
            return [tok(str(text), float(st.get("gamertag_conf", 0.97)), 0, 0, 150, 20)]
        if (h, w) == (72, 256):
            text = st.get("banner")
            if not text:
                return []
            return words_tokens(str(text), conf=float(st.get("banner_conf", 0.97)))
        return []

    return FakeOCREngine(responder)


def make_frame_factory():
    def factory(url: str, slot: str) -> FakeFrameSource:
        return FakeFrameSource(lambda: FRAMES[slot], name=f"{slot}:{url[-20:]}")

    return factory


def build_app(
    make_settings,
    state: dict[str, dict[str, Any]] | None = None,
    *,
    resolver: Any = None,
    webhook_sender: Any = None,
    **settings_overrides: Any,
):
    state = state if state is not None else fresh_state()
    settings = make_settings(**settings_overrides)
    app = create_app(
        settings,
        ocr_engine=make_ocr(state),
        resolver=resolver or FakeResolver(),
        frame_source_factory=make_frame_factory(),
        audio_probe=None,
        webhook_sender=webhook_sender,
        start_cleanup=False,
        games_config={"games": {"test_arena": mini_game_config()}},
    )
    return app, state, settings


def payload(
    *,
    match_id: str | None = None,
    wager_config: dict[str, Any] | None = None,
    webhook_url: str | None = None,
    **extra: Any,
) -> dict[str, Any]:
    data: dict[str, Any] = {
        "game": "test_arena",
        "player1_stream_url": "https://www.twitch.tv/alpha",
        "player2_stream_url": "https://www.twitch.tv/bravo",
        "player1_gamertag": GAMERTAG_1,
        "player2_gamertag": GAMERTAG_2,
        "player1_id": "u1",
        "player2_id": "u2",
        "wager_config": wager_config or {"type": "highest_total", "metric": "kills"},
    }
    if match_id is not None:
        data["match_id"] = match_id
    if webhook_url is not None:
        data["webhook_url"] = webhook_url
    data.update(extra)
    return data


def wait_for(fn, *, timeout: float = 10.0, interval: float = 0.02, desc: str = "condition"):
    deadline = time.time() + timeout
    last: Any = None
    while time.time() < deadline:
        try:
            value = fn()
            if value:
                return value
            last = value
        except Exception as exc:  # noqa: BLE001 - surfaced on timeout
            last = exc
        time.sleep(interval)
    raise AssertionError(f"Timed out waiting for {desc}; last={last!r}")


def start_wager(client: TestClient, **kwargs: Any) -> dict[str, Any]:
    response = client.post("/start-wager", json=payload(**kwargs))
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["accepted"] is True and body["status"] == "accepted"
    return body


def get_wager(client: TestClient, match_id: str, view: str | None = None) -> dict[str, Any]:
    url = f"/wager/{match_id}" + (f"?view={view}" if view else "")
    response = client.get(url)
    assert response.status_code == 200, response.text
    return response.json()


def wait_ready(
    client: TestClient,
    match_id: str,
    kills_p1: int = 15,
    kills_p2: int = 9,
    *,
    require_gamertags: bool = True,
    timeout: float = 10.0,
) -> dict[str, Any]:
    def check():
        snap = get_wager(client, match_id)
        p1, p2 = snap["players"]["player1"], snap["players"]["player2"]
        ok = (
            p1["verified_metrics"].get("kills") == kills_p1
            and p2["verified_metrics"].get("kills") == kills_p2
            and p1["hud"]["complete"]
            and p2["hud"]["complete"]
        )
        if require_gamertags:
            ok = ok and p1["gamertag_verified"] and p2["gamertag_verified"]
        return snap if ok else None

    return wait_for(check, timeout=timeout, desc=f"verified stats kills={kills_p1}/{kills_p2}")


def finish_match(client: TestClient, match_id: str, state: dict[str, Any], *, keep_status: str | None = None) -> dict[str, Any]:
    state["player1"]["banner"] = "VICTORY"
    state["player2"]["banner"] = "DEFEAT"

    def check():
        snap = get_wager(client, match_id)
        if snap["referee_status"] == "ai_completed" and snap.get("ai_result"):
            return snap
        return None

    return wait_for(check, timeout=10.0, desc="ai_completed")


# ---------------------------------------------------------------------------
# Validation + health
# ---------------------------------------------------------------------------
def test_healthz_and_start_wager_validation(make_settings):
    app, state, _ = build_app(make_settings)
    with TestClient(app, headers={"X-VANTA-WORKER-SECRET": "test-worker-secret"}) as client:
        health = client.get("/healthz").json()
        assert health["status"] == "ok"
        assert health["max_concurrent_matches"] == 4
        assert health["ocr_confidence_gate"] == 0.9
        assert health["stable_frames"] == 3
        assert "test_arena" in health["supported_games"]

        bad_cases = [
            {**payload(), "game": "unknown_game"},
            {**payload(), "player1_stream_url": "https://youtube.com/watch?v=abc"},
            {**payload(), "player1_stream_url": "not a url"},
            {**payload(), "player2_gamertag": "   "},
            {**payload(), "wager_config": {"type": "no_such_wager"}},
            {**payload(), "wager_config": {"type": "first_to_target", "metric": "kills", "target": 0}},
            {**payload(), "match_id": "../escape"},
            {**payload(), "match_id": "bad id"},
            {**payload(), "webhook_url": "ftp://bad"},
            {k: v for k, v in payload().items() if k != "wager_config"},
            {**payload(), "player1_id": "same", "player2_id": "same"},
        ]
        for body in bad_cases:
            response = client.post("/start-wager", json=body)
            assert response.status_code == 422, f"expected 422 for {body!r}, got {response.status_code}: {response.text}"

        # Valid request: URL is normalized to the canonical channel URL; match_id can be supplied.
        started = start_wager(client, match_id="match_alpha_1")
        assert started["match_id"] == "match_alpha_1"
        assert started["wager_type"] == "highest_total"
        assert started["wager"]["type"] == "highest_total"
        duplicate = client.post("/start-wager", json=payload(match_id="match_alpha_1"))
        assert duplicate.status_code == 409
        assert duplicate.json()["detail"]["error"] == "MATCH_ID_EXISTS"

        assert client.get("/wager/does_not_exist").status_code == 404
        assert client.get("/wager/bad%20id").status_code == 422  # invalid match_id rejected
        assert client.get("/wager/match_alpha_1?view=bogus").status_code == 422
        # Default match IDs are generated.
        second = start_wager(client)
        assert second["match_id"].startswith("w_") and second["match_id"] != "match_alpha_1"


# ---------------------------------------------------------------------------
# Decision matrix case 1: both players agree
# ---------------------------------------------------------------------------
def test_both_players_agree_confirmed_by_players_and_spectator_sanitized(make_settings):
    app, state, _ = build_app(make_settings)
    with TestClient(app, headers={"X-VANTA-WORKER-SECRET": "test-worker-secret"}) as client:
        started = start_wager(client, match_id="agree_case")
        mid = started["match_id"]
        wait_for(lambda: get_wager(client, mid)["status"] in {"monitoring", "pre_match_check"}, desc="worker monitoring")

        r = client.post(
            f"/wager/{mid}/submit-scores",
            json={
                "player1_reported_winner": "player1",
                "player2_reported_winner": "player1",
                "player1_reported_score": {"kills": 15},
                "player2_reported_score": {"kills": 9},
            },
        )
        assert r.status_code == 200, r.text
        result = r.json()
        assert result["status"] == "confirmed_by_players"
        assert result["winner_slot"] == "player1" and result["winner_id"] == "u1"
        assert result["admin_required"] is False and result["idempotent"] is False
        assert result["reason"] == "both_players_agreed"

        full = get_wager(client, mid)
        assert full["status"] == "confirmed_by_players"
        assert full["resolution"]["winner_id"] == "u1"
        # Final outcomes are immutable/idempotent even if a later report disagrees.
        again = client.post(
            f"/wager/{mid}/submit-scores",
            json={"player1_reported_winner": "player1", "player2_reported_winner": "player2"},
        ).json()
        assert again["status"] == "confirmed_by_players"
        assert again["idempotent"] is True and again["winner_id"] == "u1"
        assert get_wager(client, mid)["resolution"]["status"] == "confirmed_by_players"

        # Spectator feed is sanitized (no gamertags, stream URLs, proofs or resolution internals).
        spectator = get_wager(client, mid, "spectator")
        spectator_text = json.dumps(spectator)
        assert spectator["match_id"] == mid
        assert spectator["status"] == "confirmed_by_players"
        assert spectator["winner_slot"] == "player1"
        for forbidden in [GAMERTAG_1, GAMERTAG_2, "twitch.tv", "proof", "gamertag", ".jpg", "resolution"]:
            assert forbidden not in spectator_text
        # Full backend view still exposes registered gamertags and ids.
        assert full["players"]["player1"]["gamertag"] == GAMERTAG_1
        assert full["players"]["player2"]["id"] == "u2"

        # Agreeing early frees the worker slot and releases the worker object/frames.
        wait_for(lambda: client.get("/healthz").json()["active_matches"] == 0, desc="slot freed")
        runtime = app.state.runtime
        wait_for(
            lambda: runtime.records[mid].worker is None and runtime.records[mid].worker_task is None,
            desc="worker released",
        )
        # Completed in-memory records are pruned after 24h (proofs keep their own 7-day TTL).
        runtime.records[mid].updated_at = time.time() - 25 * 3600
        assert client.get("/healthz").json()["status"] == "ok"
        assert mid not in runtime.records
        assert client.get(f"/wager/{mid}").status_code == 404


# ---------------------------------------------------------------------------
# Decision matrix cases 2 + 3: conflict, AI high/low confidence, gamertag mismatch
# ---------------------------------------------------------------------------
def test_conflict_with_high_confidence_ai_resolves_and_early_conflict_needs_review(make_settings):
    state = fresh_state()
    app, _, settings = build_app(make_settings, state)
    with TestClient(app, headers={"X-VANTA-WORKER-SECRET": "test-worker-secret"}) as client:
        mid = start_wager(client, match_id="conflict_ai")["match_id"]
        wait_for(lambda: get_wager(client, mid)["status"] in {"monitoring", "pre_match_check"}, desc="worker live")

        # Conflict BEFORE the AI has a verdict -> never guess; needs_admin_review with proofs.
        early = client.post(
            f"/wager/{mid}/submit-scores",
            json={
                "player1_reported_winner": "player1",
                "player2_reported_winner": "player2",
                "player1_reported_score": 15,
                "player2_reported_score": 9,
            },
        ).json()
        assert early["status"] == "needs_admin_review"
        assert early["winner_slot"] is None and early["winner_id"] is None
        assert early["admin_required"] is True
        assert early["reason"] == "ai_referee_not_finished"
        assert get_wager(client, mid)["status"] == "needs_admin_review"

        # AI now observes player1 winning 15 kills to 9, both gamertags verified, VICTORY/DEFEAT banners.
        state["player1"]["kills"] = "15"
        state["player2"]["kills"] = "9"
        wait_ready(client, mid, 15, 9)
        snap = finish_match(client, mid, state)
        assert snap["status"] == "needs_admin_review"  # prior unresolved submission state retained
        assert snap["referee_status"] == "ai_completed"
        ai = snap["ai_result"]
        assert ai["winner_slot"] == "player1" and ai["winner_id"] == "u1"
        assert ai["confidence"] >= 0.90 and ai["verdict_status"] == "verified"
        assert ai["reason"] == "higher_total_wins"
        integrity = snap["integrity"]
        assert integrity["gamertags_verified"] is True and integrity["gamertag_mismatch"] is False
        assert integrity["blocking_issues"] == [] and integrity["can_ai_break_tie"] is True
        proofs = snap["proof_screenshot_paths"]
        assert len(proofs) >= 3  # two lobby gamertag checks + final screen proof
        for proof in proofs:
            assert Path(proof).is_file() and proof.endswith(".jpg")
            assert str(settings.proofs_path.resolve()) in proof
        assert any("gamertag_check_player1" in p for p in proofs)
        assert any("gamertag_check_player2" in p for p in proofs)
        # At least one final proof exists (a banner screen or the in-memory fallback snapshot).
        assert any(Path(p).name.startswith("final_") for p in proofs)

        # Conflict again, now with high-confidence verified AI -> resolved_by_ai_referee.
        r = client.post(
            f"/wager/{mid}/submit-scores",
            json={
                "player1_reported_winner": "u1",
                "player2_reported_winner": "u2",
                "player1_reported_score": {"kills": 15},
                "player2_reported_score": {"kills": 9},
            },
        )
        assert r.status_code == 200, r.text
        result = r.json()
        assert result["status"] == "resolved_by_ai_referee"
        assert result["winner_slot"] == "player1" and result["winner_id"] == "u1"
        assert result["ai_confidence"] >= 0.90
        assert result["admin_required"] is False and result["idempotent"] is False
        assert result["resolution_basis"] == "ai_tie_breaker"
        assert result["proof_screenshot_paths"] == proofs
        for proof in result["proof_screenshot_paths"]:
            assert Path(proof).is_file()

        final = get_wager(client, mid)
        assert final["status"] == "resolved_by_ai_referee"
        assert final["resolution"]["winner_id"] == "u1"
        spectator = get_wager(client, mid, "spectator")
        assert spectator["status"] == "resolved_by_ai_referee"
        assert spectator["winner_slot"] == "player1" and spectator["final"] is True
        for forbidden in [GAMERTAG_1, GAMERTAG_2, "twitch.tv", ".jpg", "proofs"]:
            assert forbidden not in json.dumps(spectator)
        # Webhook is not configured for this match.
        assert final["webhook"]["status"] == "not_configured"
        # Idempotency after final AI resolution.
        replay = client.post(
            f"/wager/{mid}/submit-scores",
            json={"player1_reported_winner": "player2", "player2_reported_winner": "player1"},
        ).json()
        assert replay["status"] == "resolved_by_ai_referee" and replay["idempotent"] is True
        assert replay["winner_id"] == "u1"


def test_conflict_with_gamertag_mismatch_needs_admin_review(make_settings):
    state = fresh_state()
    # Player 2's lobby HUD shows a different gamertag than their registered one.
    state["player2"]["gamertag"] = "SpoofedPlayer#0001"
    app, _, _ = build_app(make_settings, state)
    with TestClient(app, headers={"X-VANTA-WORKER-SECRET": "test-worker-secret"}) as client:
        mid = start_wager(client, match_id="conflict_mismatch")["match_id"]
        state["player1"]["kills"] = "15"
        state["player2"]["kills"] = "9"

        def mismatch_ready():
            snap = get_wager(client, mid)
            p1, p2 = snap["players"]["player1"], snap["players"]["player2"]
            ok = (
                p1["verified_metrics"].get("kills") == 15
                and p2["verified_metrics"].get("kills") == 9
                and p1["gamertag_verified"]
                and p2["gamertag_mismatch"]
            )
            return snap if ok else None

        wait_for(mismatch_ready, desc="player2 gamertag mismatch flagged")
        snap = finish_match(client, mid, state)
        assert snap["ai_result"]["winner_slot"] == "player1"  # AI saw stats but integrity fails
        integrity = snap["integrity"]
        assert integrity["gamertag_mismatch"] is True
        assert integrity["gamertags_verified"] is False
        assert integrity["can_ai_break_tie"] is False
        proofs = snap["proof_screenshot_paths"]
        assert any("gamertag_mismatch_player2" in p for p in proofs)
        for proof in proofs:
            assert Path(proof).is_file()

        result = client.post(
            f"/wager/{mid}/submit-scores",
            json={"player1_reported_winner": "player1", "player2_reported_winner": "player2"},
        ).json()
        assert result["status"] == "needs_admin_review"
        assert result["winner_slot"] is None and result["admin_required"] is True
        assert result["reason"] == "gamertag_mismatch"
        assert result["proof_screenshot_paths"] == proofs and len(proofs) > 0
        # Spectator feed must not leak the unverified AI winner while admin review is pending.
        spectator = get_wager(client, mid, "spectator")
        assert spectator["status"] == "needs_admin_review"
        assert spectator["winner_slot"] is None
        # Retrying keeps needing admin review (no guessing).
        retry = client.post(
            f"/wager/{mid}/submit-scores",
            json={"player1_reported_winner": "player1", "player2_reported_winner": "player2"},
        ).json()
        assert retry["status"] == "needs_admin_review" and retry["idempotent"] is False


# ---------------------------------------------------------------------------
# Decision matrix case 4: single submission + timeout_expired
# ---------------------------------------------------------------------------
def test_single_submission_timeout_requires_high_confidence_ai_agreement(make_settings):
    state = fresh_state()
    app, _, _ = build_app(make_settings, state)
    with TestClient(app, headers={"X-VANTA-WORKER-SECRET": "test-worker-secret"}) as client:
        mid = start_wager(client, match_id="timeout_case")["match_id"]
        wait_for(lambda: get_wager(client, mid)["status"] in {"monitoring", "pre_match_check"}, desc="worker live")

        # Single submission before AI finishes -> not confirmed.
        early = client.post(
            f"/wager/{mid}/submit-scores",
            json={"player1_reported_winner": "player1", "timeout_expired": True},
        ).json()
        assert early["status"] == "needs_admin_review" and early["reason"] == "ai_referee_not_finished"

        state["player1"]["kills"] = "15"
        state["player2"]["kills"] = "9"
        wait_ready(client, mid, 15, 9)
        finish_match(client, mid, state)

        # Invalid reported winner value -> 422.
        invalid = client.post(f"/wager/{mid}/submit-scores", json={"player1_reported_winner": "nobody"})
        assert invalid.status_code == 422 and invalid.json()["detail"]["error"] == "INVALID_REPORTED_WINNER"

        # Single submission WITHOUT timeout_expired -> needs admin review.
        no_timeout = client.post(
            f"/wager/{mid}/submit-scores",
            json={"player1_reported_winner": "player1"},
        ).json()
        assert no_timeout["status"] == "needs_admin_review"
        assert no_timeout["reason"] == "single_submission_without_timeout"

        # Timeout expired, but the single submitter claims the AI's loser won -> never guessed.
        disagree = client.post(
            f"/wager/{mid}/submit-scores",
            json={"player2_reported_winner": "player2", "timeout_expired": True},
        ).json()
        assert disagree["status"] == "needs_admin_review"
        assert disagree["reason"] == "ai_disagrees_with_submitting_player"
        assert disagree["winner_slot"] is None

        # Timeout expired + high-confidence AI agrees with the submitting player -> confirmed.
        agreed = client.post(
            f"/wager/{mid}/submit-scores",
            json={
                "player1_reported_winner": "player1",
                "player1_reported_score": {"kills": 15},
                "timeout_expired": True,
            },
        ).json()
        assert agreed["status"] == "resolved_by_ai_referee"
        assert agreed["winner_slot"] == "player1" and agreed["winner_id"] == "u1"
        assert agreed["ai_confidence"] >= 0.90
        assert agreed["resolution_basis"] == "timeout_ai_confirmation"
        assert agreed["confirmed_submitting_player"] is True
        assert agreed["admin_required"] is False and len(agreed["proof_screenshot_paths"]) > 0

        replay = client.post(
            f"/wager/{mid}/submit-scores",
            json={"player1_reported_winner": "player1", "timeout_expired": True},
        ).json()
        assert replay["idempotent"] is True and replay["status"] == "resolved_by_ai_referee"


def test_single_submission_timeout_with_low_confidence_ai_needs_review(make_settings):
    state = fresh_state()
    # Lower the OCR acceptance gate so 0.85-confidence tokens are kept, then verify the
    # AI tie-breaker's stricter >= 0.90 confidence bar refuses to guess.
    app, _, _ = build_app(make_settings, state, ocr_confidence_gate=0.80)
    with TestClient(app, headers={"X-VANTA-WORKER-SECRET": "test-worker-secret"}) as client:
        mid = start_wager(client, match_id="timeout_lowconf")["match_id"]
        state["player1"]["kills"] = "15"
        state["player1"]["kills_conf"] = 0.95
        state["player2"]["kills"] = "9"
        state["player2"]["kills_conf"] = 0.85
        wait_ready(client, mid, 15, 9)
        finish_match(client, mid, state)
        snap = get_wager(client, mid)
        assert snap["referee_status"] == "ai_completed"
        ai = snap["ai_result"]
        assert ai["winner_slot"] == "player1"  # stats complete, but confidence is 0.85 < 0.90
        assert ai["confidence"] == pytest.approx(0.85)
        assert snap["integrity"]["can_ai_break_tie"] is False

        # Single submitter with timeout_expired: AI confidence too low -> admin review, no winner.
        timeout_result = client.post(
            f"/wager/{mid}/submit-scores",
            json={"player1_reported_winner": "player1", "timeout_expired": True},
        ).json()
        assert timeout_result["status"] == "needs_admin_review"
        assert timeout_result["winner_slot"] is None and timeout_result["admin_required"] is True
        assert timeout_result["reason"] == "ai_low_confidence"
        assert timeout_result["ai_confidence"] == pytest.approx(0.85)
        assert len(timeout_result["proof_screenshot_paths"]) > 0

        # Conflicting players with low-confidence AI -> also admin review, never a guess.
        conflict = client.post(
            f"/wager/{mid}/submit-scores",
            json={"player1_reported_winner": "player1", "player2_reported_winner": "player2"},
        ).json()
        assert conflict["status"] == "needs_admin_review"
        assert conflict["winner_slot"] is None and conflict["reason"] == "ai_low_confidence"


# ---------------------------------------------------------------------------
# Webhook
# ---------------------------------------------------------------------------
def test_webhook_delivery_retries_signature_and_payload(make_settings):
    state = fresh_state()
    deliveries: list[dict[str, Any]] = []

    async def flaky_sender(url: str, body: dict[str, Any], headers: dict[str, str]):
        deliveries.append({"url": url, "body": body, "headers": dict(headers), "time": time.time()})
        return 500 if len(deliveries) == 1 else 200

    app, _, settings = build_app(
        make_settings,
        state,
        webhook_sender=flaky_sender,
        webhook_secret="super-secret",
        webhook_max_attempts=3,
        webhook_retry_base_seconds=0.005,
    )
    with TestClient(app, headers={"X-VANTA-WORKER-SECRET": "test-worker-secret"}) as client:
        mid = start_wager(
            client, match_id="webhook_case", webhook_url="https://website.example/hooks/referee"
        )["match_id"]
        state["player1"]["kills"] = "15"
        state["player2"]["kills"] = "9"
        wait_ready(client, mid, 15, 9)
        finish_match(client, mid, state)

        wait_for(lambda: len(deliveries) >= 2, timeout=5.0, desc="webhook retries")
        final = wait_for(
            lambda: (s := get_wager(client, mid))["webhook"]["status"] == "delivered" and s,
            timeout=5.0,
            desc="webhook delivered",
        )
        assert len(deliveries) == 2  # first attempt 500, second attempt 200
        assert final["webhook"]["attempts"] == 2 and final["webhook"]["last_status_code"] == 200
        assert final["webhook"]["url"] == "https://website.example/hooks/referee"

        first, second = deliveries
        assert first["url"] == second["url"] == "https://website.example/hooks/referee"
        body = second["body"]
        assert body["event"] == "wager.ai_completed"
        assert body["match_id"] == mid and body["status"] == "ai_completed"
        assert body["ai_result"]["winner_slot"] == "player1"
        assert body["ai_result"]["confidence"] >= 0.90
        assert isinstance(body["proof_screenshot_paths"], list) and len(body["proof_screenshot_paths"]) > 0
        assert "snapshot" not in body  # avoid doubling the payload
        assert body["integrity"]["gamertags_verified"] is True
        # HMAC signature matches the exact canonical JSON bytes of the body.
        raw = json.dumps(body, ensure_ascii=False, separators=(",", ":"), default=str).encode("utf-8")
        expected = "sha256=" + hmac.new(b"super-secret", raw, hashlib.sha256).hexdigest()
        assert second["headers"]["X-Referee-Signature"] == expected
        assert second["headers"]["Content-Type"] == "application/json"
        # A second AI completion does not duplicate the webhook.
        time.sleep(0.1)
        assert len(deliveries) == 2


def test_webhook_failure_marks_failed_after_attempts(make_settings):
    state = fresh_state()

    async def failing_sender(url, body, headers):
        return 503

    app, _, _ = build_app(
        make_settings, state, webhook_sender=failing_sender, webhook_max_attempts=2, webhook_retry_base_seconds=0.002
    )
    with TestClient(app, headers={"X-VANTA-WORKER-SECRET": "test-worker-secret"}) as client:
        mid = start_wager(client, match_id="webhook_fail", webhook_url="https://website.example/hook")["match_id"]
        state["player1"]["kills"] = "15"
        state["player2"]["kills"] = "9"
        wait_ready(client, mid, 15, 9)
        finish_match(client, mid, state)
        final = wait_for(
            lambda: (s := get_wager(client, mid))["webhook"]["status"] == "failed" and s,
            timeout=5.0,
            desc="webhook failed status",
        )
        assert final["webhook"]["attempts"] == 2 and final["webhook"]["last_status_code"] == 503


# ---------------------------------------------------------------------------
# Concurrency cap
# ---------------------------------------------------------------------------
def test_queue_full_manual_review_when_concurrency_cap_reached(make_settings):
    app, state, _ = build_app(make_settings, max_concurrent_matches=1)
    with TestClient(app, headers={"X-VANTA-WORKER-SECRET": "test-worker-secret"}) as client:
        first = start_wager(client, match_id="cap_match_1")
        assert first["accepted"] is True and first["active_matches"] == 1
        second_response = client.post("/start-wager", json=payload(match_id="cap_match_2"))
        assert second_response.status_code == 200
        second = second_response.json()
        assert second["status"] == "queue_full_manual_review"
        assert second["accepted"] is False and second["match_id"] == "cap_match_2"
        assert second["max_concurrent_matches"] == 1 and second["active_matches"] == 1
        assert client.get("/wager/cap_match_2").status_code == 404
        assert client.get("/healthz").json()["active_matches"] == 1

        # Resolving the first match frees the slot; standard player submission is not needed for the cap.
        result = client.post(
            "/wager/cap_match_1/submit-scores",
            json={"player1_reported_winner": "player1", "player2_reported_winner": "player1"},
        ).json()
        assert result["status"] == "confirmed_by_players"
        wait_for(lambda: client.get("/healthz").json()["active_matches"] == 0, desc="slot freed")
        third = start_wager(client, match_id="cap_match_3")
        assert third["accepted"] is True and third["active_matches"] == 1


# ---------------------------------------------------------------------------
# Pre-match HUD check
# ---------------------------------------------------------------------------
def test_hud_blocked_warning_status_then_recovery(make_settings):
    state = fresh_state()
    state["player1"]["kills"] = None  # HUD counter unreadable/covered
    state["player2"]["kills"] = None
    app, _, _ = build_app(make_settings, state, pre_match_window_seconds=0.08)
    with TestClient(app, headers={"X-VANTA-WORKER-SECRET": "test-worker-secret"}) as client:
        mid = start_wager(client, match_id="hud_case")["match_id"]
        blocked = wait_for(
            lambda: (s := get_wager(client, mid))["status"] == "hud_blocked"
            and all(s["players"][slot]["hud"]["blocked"] for slot in ("player1", "player2"))
            and s,
            timeout=8.0,
            desc="hud_blocked status for both players",
        )
        for slot in ("player1", "player2"):
            hud = blocked["players"][slot]["hud"]
            assert hud["blocked"] is True and hud["complete"] is False
            assert hud["warning"]["code"] == "hud_blocked"
            assert "kills" in hud["warning"]["unreadable_metrics"]
            assert blocked["players"][slot]["hud_blocked"] is True
        assert any(issue.startswith("hud_blocked:") for issue in blocked["integrity"]["blocking_issues"])
        assert any("hud_blocked_player1" in p for p in blocked["proof_screenshot_paths"])
        for proof in blocked["proof_screenshot_paths"]:
            assert Path(proof).is_file()

        # Uncover the HUD: counters become readable and status recovers automatically.
        state["player1"]["kills"] = "2"
        state["player2"]["kills"] = "1"
        snap = wait_ready(client, mid, 2, 1, require_gamertags=False)
        assert snap["status"] == "monitoring"
        assert snap["players"]["player1"]["hud"]["blocked"] is False
        assert snap["players"]["player1"]["hud"]["complete"] is True
        assert any(event["type"] == "hud_recovered" for event in snap["events"])
        assert not any(issue.startswith("hud_blocked:") for issue in snap["integrity"]["blocking_issues"])


# ---------------------------------------------------------------------------
# Offline stream safeguard
# ---------------------------------------------------------------------------
def test_offline_stream_reports_status_and_forces_inconclusive_review(make_settings):
    state = fresh_state()
    resolver = FakeResolver(offline_channels={"bravo"})
    app, _, _ = build_app(
        make_settings,
        state,
        resolver=resolver,
        stream_connect_timeout_seconds=0.2,
        offline_retry_seconds=0.05,
    )
    with TestClient(app, headers={"X-VANTA-WORKER-SECRET": "test-worker-secret"}) as client:
        mid = start_wager(client, match_id="offline_case")["match_id"]
        offline = wait_for(
            lambda: (s := get_wager(client, mid))["status"] == "stream_offline" and s,
            timeout=8.0,
            desc="stream_offline status",
        )
        assert offline["players"]["player2"]["stream"]["offline"] is True
        assert "stream_offline:player2" in offline["integrity"]["blocking_issues"]

        # The player who never connected cannot hold the worker slot forever.
        final = wait_for(
            lambda: (s := get_wager(client, mid))["referee_status"] == "ai_completed" and s,
            timeout=8.0,
            desc="forced end after connect timeout",
        )
        assert final["status"] == "ai_completed"
        assert final["ai_result"]["winner_slot"] is None
        assert "stream_offline:player2" in final["integrity"]["blocking_issues"]
        assert final["integrity"]["can_ai_break_tie"] is False
        # The connected stream still gets a final-snapshot proof for admin review.
        assert any("final_snapshot_player1" in p for p in final["proof_screenshot_paths"])
        result = client.post(
            f"/wager/{mid}/submit-scores",
            json={"player1_reported_winner": "player1", "player2_reported_winner": "player2"},
        ).json()
        assert result["status"] == "needs_admin_review"
        assert result["winner_slot"] is None and result["admin_required"] is True
        assert len(result["proof_screenshot_paths"]) > 0
        for proof in result["proof_screenshot_paths"]:
            assert Path(proof).is_file()


# ---------------------------------------------------------------------------
# Dispute lock endpoint
# ---------------------------------------------------------------------------
def test_lock_dispute_endpoint_creates_disputed_lock(make_settings):
    app, _, settings = build_app(make_settings)
    with TestClient(app, headers={"X-VANTA-WORKER-SECRET": "test-worker-secret"}) as client:
        mid = start_wager(client, match_id="lock_case_1")["match_id"]
        wait_for(lambda: get_wager(client, mid)["status"] in {"monitoring", "pre_match_check"}, desc="worker live")
        assert get_wager(client, mid)["disputed_locked"] is False
        response = client.post(f"/wager/{mid}/lock-dispute", json={"reason": "Score dispute under review"})
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["ok"] is True and body["disputed_lock"] is True
        lock_file = Path(body["lock_file"])
        assert lock_file.is_file() and lock_file.name == "disputed.lock"
        assert str(settings.proofs_path.resolve()) in str(lock_file)
        payload_data = json.loads(lock_file.read_text(encoding="utf-8"))
        assert payload_data["match_id"] == mid and payload_data["locked"] is True
        assert "Score dispute" in payload_data["reason"]
        assert get_wager(client, mid)["disputed_locked"] is True

        # Empty body is accepted; unknown but safe match IDs can still lock an existing proof folder.
        response2 = client.post("/wager/ghost_match/lock-dispute")
        assert response2.status_code == 200
        assert Path(response2.json()["lock_file"]).is_file()
        assert (settings.proofs_path / "ghost_match" / "disputed.lock").is_file()


def test_start_wager_url_normalization_and_wager_configs(make_settings):
    app, state, _ = build_app(make_settings)
    with TestClient(app, headers={"X-VANTA-WORKER-SECRET": "test-worker-secret"}) as client:
        body = payload(
            match_id="normalize_1",
            wager_config={"type": "first_to_target", "metric": "kills", "target": 2},
        )
        body["player1_stream_url"] = "twitch.tv/Alpha_Channel"
        body["player2_stream_url"] = "https://m.twitch.tv/bravo?foo=1"
        response = client.post("/start-wager", json=body)
        assert response.status_code == 200, response.text
        started = response.json()
        assert started["accepted"] is True and started["wager_type"] == "first_to_target"
        snap = get_wager(client, "normalize_1")
        assert snap["players"]["player1"]["stream_url"] == "https://www.twitch.tv/Alpha_Channel"
        assert snap["players"]["player2"]["stream_url"] == "https://www.twitch.tv/bravo"
        # Target is reached quickly for first_to_target (2 kills stable -> final, no end banner needed).
        state["player1"]["kills"] = "2"
        final = wait_for(
            lambda: (s := get_wager(client, "normalize_1"))["referee_status"] == "ai_completed" and s,
            timeout=10.0,
            desc="first_to_target reaches target",
        )
        assert final["ai_result"]["winner_slot"] == "player1"
        assert final["ai_result"]["reason"] == "target_reached"
        assert final["ai_result"]["confidence"] >= 0.90
        assert final["ai_result"]["first_reached_at"]["player1"] is not None
