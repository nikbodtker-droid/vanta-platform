"""Self-hosted AI referee microservice -- FastAPI entrypoint.

Endpoints (all require X-VANTA-WORKER-SECRET = AI_WORKER_SECRET)
--------- 
GET  /health  /healthz
POST /start-wager  (alias: POST /stream/start)
POST /stream/stop                       ({"match_id": "..."} cancels the capture task)
GET  /wager/{match_id}                  (?view=spectator for public feed data)
POST /wager/{match_id}/submit-scores
POST /wager/{match_id}/lock-dispute
POST /sandbox/run                       (alias of POST /clip-review/sandbox-scan)
POST /gatekeeper/test                   (alias of POST /gatekeeper/self-test)
GET  /clip-review/health                (local clip reader: one clip -> local OCR or Gemini -> player stats)
POST /clip-review
POST /clip-review/upload
POST /clip-review/sandbox-scan          (AI Stream Sandbox: read a Twitch VOD kill timeline with local OCR)
POST /gatekeeper/preflight              (Module A: live, VOD, clips, bitrate/resolution, HUD gamertag)
POST /gatekeeper/markers                (Twitch stream markers at match start / match end)
GET  /gatekeeper/health                 (Gatekeeper configuration + local tool availability)

Run locally:  uvicorn main:app --host 0.0.0.0 --port 8000
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import inspect
import json
import logging
import os
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

from cleanup_worker import ProofRecorder, cleanup_loop, validate_match_id
from clip_review import ClipError, ClipReviewer, ClipSettings, SandboxScanRequest, router as clip_review_router
from config import Settings
from gatekeeper import router as gatekeeper_router
from hardware import hardware_summary, log_startup_hardware
from models import PlayerJob, WagerJob
from ocr_readers import create_ocr_engine
from rules_engine import RulesEngine, WagerConfigError, iso_time
from stream_worker import RefereeWorker
from twitch_auth import normalize_twitch_url
from vision_worker import get_vision_hub, router as vision_router

logger = logging.getLogger("ai_referee.main")

AI_HIGH_CONFIDENCE_THRESHOLD = 0.90
RECORD_RETENTION_SECONDS = 24 * 3600.0  # completed in-memory records are pruned after 24h
FINAL_RESOLUTION_STATUSES = {"confirmed_by_players", "resolved_by_ai_referee"}
RESOLUTION_STATUSES = FINAL_RESOLUTION_STATUSES | {"needs_admin_review"}
SLOTS = ("player1", "player2")


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
def load_games_config(path: str | Path) -> dict[str, Any]:
    config_path = Path(path).expanduser()
    if not config_path.is_file():
        raise RuntimeError(f"games_config.json not found at {config_path}")
    try:
        data = json.loads(config_path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise RuntimeError(f"Invalid games_config.json: {exc}") from exc
    if not isinstance(data, dict) or not isinstance(data.get("games"), dict) or not data["games"]:
        raise RuntimeError("games_config.json must contain a non-empty 'games' object")
    games = {str(key).lower(): value for key, value in data["games"].items()}
    data["games"] = games
    return data


# ---------------------------------------------------------------------------
# Request models
# ---------------------------------------------------------------------------
class StartWagerRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    match_id: str | None = Field(default=None, description="Optional website match ID; generated when omitted")
    game: str
    player1_stream_url: str
    player2_stream_url: str
    player1_gamertag: str
    player2_gamertag: str
    player1_id: str | None = Field(default=None, description="Website user ID for player 1")
    player2_id: str | None = Field(default=None, description="Website user ID for player 2")
    wager_config: dict[str, Any]
    webhook_url: str | None = Field(default=None, description="Per-match callback URL; falls back to WEBHOOK_URL")
    pre_match_window_seconds: float | None = Field(
        default=None, ge=0, le=30, description="Optional override for HUD visibility window (max 30s)"
    )

    @field_validator("game")
    @classmethod
    def _clean_game(cls, value: str) -> str:
        text = str(value or "").strip().lower()
        if not text:
            raise ValueError("game is required")
        return text

    @field_validator("match_id")
    @classmethod
    def _clean_match_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        text = str(value).strip()
        if not text:
            return None
        try:
            return validate_match_id(text)
        except ValueError as exc:
            raise ValueError(str(exc)) from exc

    @field_validator("player1_stream_url", "player2_stream_url")
    @classmethod
    def _clean_twitch_url(cls, value: str) -> str:
        normalized = normalize_twitch_url(str(value or ""))
        if not normalized:
            raise ValueError("must be a public Twitch channel URL such as https://www.twitch.tv/channel")
        return normalized

    @field_validator("player1_gamertag", "player2_gamertag")
    @classmethod
    def _clean_gamertag(cls, value: str) -> str:
        text = str(value or "").strip()
        if not text:
            raise ValueError("gamertag is required")
        if len(text) > 64:
            raise ValueError("gamertag must be 64 characters or fewer")
        return text

    @field_validator("player1_id", "player2_id")
    @classmethod
    def _clean_player_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        text = str(value).strip()
        if not text:
            return None
        if len(text) > 100:
            raise ValueError("player id must be 100 characters or fewer")
        return text

    @field_validator("webhook_url")
    @classmethod
    def _clean_webhook(cls, value: str | None) -> str | None:
        if value is None:
            return None
        text = str(value).strip()
        if not text:
            return None
        if not (text.startswith("http://") or text.startswith("https://")):
            raise ValueError("webhook_url must start with http:// or https://")
        return text


class SubmitScoresRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    player1_reported_winner: str | None = None
    player2_reported_winner: str | None = None
    player1_reported_score: Any | None = None
    player2_reported_score: Any | None = None
    timeout_expired: bool = False


class LockDisputeRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    reason: str | None = Field(default=None, max_length=500)


class StopStreamRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    match_id: str = Field(min_length=1, max_length=128)


# ---------------------------------------------------------------------------
# Runtime state
# ---------------------------------------------------------------------------
@dataclass
class WagerRecord:
    job: WagerJob
    proofs: ProofRecorder
    status: str = "accepted"
    referee_status: str = "accepted"
    snapshot: dict[str, Any] = field(default_factory=dict)
    ai_result: dict[str, Any] | None = None
    integrity: dict[str, Any] | None = None
    proof_paths: list[str] = field(default_factory=list)
    webhook: dict[str, Any] = field(default_factory=dict)
    resolution: dict[str, Any] | None = None
    submission: dict[str, Any] | None = None
    worker: RefereeWorker | None = None
    worker_task: asyncio.Task[Any] | None = None
    worker_active: bool = False
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    completed_at: float | None = None
    error: str | None = None


class Runtime:
    """In-memory match registry + worker orchestration (single process)."""

    def __init__(
        self,
        settings: Settings,
        games_config: dict[str, Any],
        *,
        ocr_engine: Any = None,
        resolver: Any = None,
        frame_source_factory: Callable[[str, str], Any] | None = None,
        audio_probe: Any = None,
        webhook_sender: Callable[[str, dict[str, Any], dict[str, str]], Awaitable[Any]] | None = None,
        start_cleanup: bool = True,
    ) -> None:
        self.settings = settings
        self.games_config = games_config
        self.ocr_engine = ocr_engine or create_ocr_engine(settings)
        self.resolver = resolver
        self.frame_source_factory = frame_source_factory
        self.audio_probe = audio_probe
        self.webhook_sender = webhook_sender
        self.start_cleanup = start_cleanup
        self.records: dict[str, WagerRecord] = {}
        self.cleanup_task: asyncio.Task[Any] | None = None
        self.cleanup_stop_event: asyncio.Event | None = None
        self.webhook_tasks: set[asyncio.Task[Any]] = set()

    @property
    def active_count(self) -> int:
        return sum(1 for record in self.records.values() if record.worker_active)

    def prune_stale_records(self, now: float | None = None) -> int:
        """Drop old completed in-memory match records (workers already released).

        Proof folders stay on disk until the 7-day cleanup, and disputed matches keep
        their record for GET/idempotency. This bound prevents long-running servers from
        retaining every finished match snapshot forever.
        """
        current = time.time() if now is None else float(now)
        cutoff = current - RECORD_RETENTION_SECONDS
        removable: list[str] = []
        for match_id, record in self.records.items():
            if record.worker_active:
                continue
            if record.worker_task is not None and not record.worker_task.done():
                continue
            if record.updated_at > cutoff:
                continue
            if record.proofs.is_disputed_locked():
                continue
            finished = (
                record.resolution is not None
                or record.referee_status in {"ai_completed", "failed"}
                or record.status in {"confirmed_by_players", "resolved_by_ai_referee", "needs_admin_review", "failed", "cancelled"}
            )
            if finished:
                removable.append(match_id)
        for match_id in removable:
            self.records.pop(match_id, None)
        return len(removable)

    def game_config(self, game: str) -> dict[str, Any]:
        config = self.games_config["games"].get(game)
        if config is None:
            available = ", ".join(sorted(self.games_config["games"].keys()))
            raise HTTPException(
                status_code=422,
                detail={"error": "UNKNOWN_GAME", "message": f"Unsupported game {game!r}. Available: {available}"},
            )
        return config

    # ------------------------------------------------------------------
    # Worker callbacks
    # ------------------------------------------------------------------
    async def handle_update(self, match_id: str, snapshot: dict[str, Any]) -> None:
        record = self.records.get(match_id)
        if record is None:
            return
        record.snapshot = snapshot
        record.referee_status = str(snapshot.get("status") or record.referee_status)
        if record.status not in RESOLUTION_STATUSES:
            record.status = record.referee_status
        record.proof_paths = list(snapshot.get("proof_screenshot_paths") or record.proof_paths)
        if snapshot.get("integrity"):
            record.integrity = snapshot["integrity"]
        record.updated_at = time.time()

    async def handle_final(self, match_id: str, payload: dict[str, Any]) -> None:
        record = self.records.get(match_id)
        if record is None:
            return
        record.worker_active = False
        record.updated_at = time.time()
        if payload.get("type") == "failed" or payload.get("status") == "failed":
            record.error = str(payload.get("error") or "AI referee failed")
            record.referee_status = "failed"
            if record.status not in RESOLUTION_STATUSES:
                record.status = "failed"
            record.snapshot = payload.get("snapshot") or record.snapshot
            return
        self._apply_ai_completion(record, payload)

    def _apply_ai_completion(self, record: WagerRecord, payload: dict[str, Any]) -> None:
        record.ai_result = payload.get("ai_result")
        record.integrity = payload.get("integrity") or record.integrity
        record.proof_paths = list(payload.get("proof_screenshot_paths") or record.proof_paths)
        if payload.get("snapshot"):
            record.snapshot = payload["snapshot"]
        record.referee_status = "ai_completed"
        if record.status not in RESOLUTION_STATUSES:
            record.status = "ai_completed"
        record.completed_at = time.time()
        record.updated_at = time.time()

        # The proof folder is complete at this point; persist paths into snapshot too.
        if record.snapshot:
            record.snapshot["status"] = record.status
            record.snapshot["referee_status"] = record.referee_status
            record.snapshot["ai_result"] = record.ai_result
            record.snapshot["integrity"] = record.integrity
            record.snapshot["proof_screenshot_paths"] = record.proofs.proof_paths()

        webhook_url = record.job.webhook_url or self.settings.webhook_url
        if not webhook_url:
            record.webhook = {"status": "not_configured", "attempts": 0}
            return
        record.webhook = {
            "status": "pending",
            "url": webhook_url,
            "attempts": 0,
            "max_attempts": self.settings.webhook_max_attempts,
        }
        task = asyncio.create_task(self._deliver_webhook(record, webhook_url, payload))
        self.webhook_tasks.add(task)
        task.add_done_callback(self.webhook_tasks.discard)

    def _worker_done(self, match_id: str, task: asyncio.Task[Any]) -> None:
        record = self.records.get(match_id)
        if record is None:
            return
        record.worker_active = False
        # Release the worker (and any frame references it held) once its task is done;
        # the immutable snapshot/resolution stay available through GET and submit-scores.
        record.worker = None
        record.worker_task = None
        if task.cancelled():
            if record.status not in RESOLUTION_STATUSES and record.status not in {"failed", "ai_completed"}:
                record.status = "cancelled"
            record.updated_at = time.time()
            return
        try:
            exc = task.exception()
        except Exception:
            exc = None
        if exc is not None:
            logger.error("Worker task crashed for %s: %s", match_id, exc)
            record.error = record.error or f"Worker task crashed: {exc}"
            record.referee_status = "failed"
            if record.status not in RESOLUTION_STATUSES:
                record.status = "failed"
            record.updated_at = time.time()
        elif record.referee_status not in {"ai_completed", "failed"} and record.status not in RESOLUTION_STATUSES:
            # Worker returned without a final callback (should not happen); recover cleanly.
            if record.status not in {"failed", "cancelled"}:
                record.status = "failed"
                record.error = record.error or "Worker stopped before recording an AI verdict."
                record.updated_at = time.time()

    # ------------------------------------------------------------------
    # Webhook delivery
    # ------------------------------------------------------------------
    async def _deliver_webhook(
        self,
        record: WagerRecord,
        url: str,
        payload: dict[str, Any],
    ) -> None:
        body = {key: value for key, value in payload.items() if key != "snapshot"}
        body["event"] = "wager.ai_completed"
        body["match_id"] = record.job.match_id
        raw = json.dumps(body, ensure_ascii=False, separators=(",", ":"), default=str).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "User-Agent": "vanta-ai-referee/1.0",
        }
        secret = self.settings.webhook_secret
        if secret:
            digest = hmac.new(secret.encode("utf-8"), raw, hashlib.sha256).hexdigest()
            headers["X-Referee-Signature"] = f"sha256={digest}"

        attempts_allowed = max(1, int(self.settings.webhook_max_attempts))
        for attempt in range(1, attempts_allowed + 1):
            status_code: int | None = None
            error_text: str | None = None
            try:
                if self.webhook_sender is not None:
                    result = self.webhook_sender(url, body, headers)
                    if inspect.isawaitable(result):
                        result = await result
                    if isinstance(result, tuple):
                        status_code = int(result[0])
                    elif isinstance(result, dict):
                        status_code = int(result.get("status_code", 0))
                    else:
                        status_code = int(result)
                else:
                    async with httpx.AsyncClient(timeout=self.settings.webhook_timeout_seconds) as client:
                        response = await client.post(url, content=raw, headers=headers)
                        status_code = response.status_code
            except Exception as exc:
                error_text = str(exc)
            delivered = bool(status_code is not None and 200 <= status_code < 300)
            record.webhook = {
                "status": "delivered" if delivered else ("retrying" if attempt < attempts_allowed else "failed"),
                "url": url,
                "attempts": attempt,
                "max_attempts": attempts_allowed,
                "last_status_code": status_code,
                "last_error": error_text,
                "delivered_at": iso_time(time.time()) if delivered else None,
            }
            record.updated_at = time.time()
            if delivered:
                return
            if attempt < attempts_allowed:
                delay = self.settings.webhook_retry_base_seconds * (2 ** (attempt - 1))
                await asyncio.sleep(max(0.0, delay))
        logger.warning("Webhook delivery failed for match %s after %d attempts", record.job.match_id, attempts_allowed)

    # ------------------------------------------------------------------
    # Start / resolve / snapshot
    # ------------------------------------------------------------------
    def start_wager(self, request: StartWagerRequest) -> dict[str, Any]:
        self.prune_stale_records()
        game_cfg = self.game_config(request.game)
        try:
            engine = RulesEngine(request.wager_config)
        except WagerConfigError as exc:
            raise HTTPException(
                status_code=422,
                detail={"error": "INVALID_WAGER_CONFIG", "message": str(exc)},
            ) from exc

        match_id = request.match_id or f"w_{uuid.uuid4().hex[:12]}"
        if match_id in self.records:
            raise HTTPException(
                status_code=409,
                detail={"error": "MATCH_ID_EXISTS", "message": f"Match {match_id} already exists."},
            )

        # Concurrency cap: fall back to standard player submission, never overload the server.
        if self.active_count >= self.settings.max_concurrent_matches:
            return {
                "status": "queue_full_manual_review",
                "accepted": False,
                "match_id": match_id,
                "detail": (
                    "AI referee is at MAX_CONCURRENT_MATCHES. Use standard player score "
                    "submission and admin review for this match."
                ),
                "max_concurrent_matches": self.settings.max_concurrent_matches,
                "active_matches": self.active_count,
            }

        player1_id = request.player1_id or "player1"
        player2_id = request.player2_id or "player2"
        if player1_id == player2_id:
            raise HTTPException(
                status_code=422,
                detail={"error": "DUPLICATE_PLAYER_ID", "message": "player1_id and player2_id must differ."},
            )
        job = WagerJob(
            match_id=match_id,
            game=request.game,
            display_name=str(game_cfg.get("display_name") or request.game),
            player1=PlayerJob("player1", player1_id, request.player1_stream_url, request.player1_gamertag),
            player2=PlayerJob("player2", player2_id, request.player2_stream_url, request.player2_gamertag),
            wager_config=dict(request.wager_config),
            webhook_url=request.webhook_url,
            pre_match_window_seconds=request.pre_match_window_seconds,
            contract_type=engine.contract_type,
        )
        try:
            proofs = ProofRecorder(
                match_id,
                self.settings.proofs_path,
                jpeg_quality=self.settings.jpeg_quality,
                max_width=self.settings.proof_max_width,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail={"error": "INVALID_MATCH_ID", "message": str(exc)}) from exc

        record = WagerRecord(job=job, proofs=proofs, created_at=time.time(), updated_at=time.time())

        async def on_update(snapshot: dict[str, Any]) -> None:
            await self.handle_update(match_id, snapshot)

        async def on_final(payload: dict[str, Any]) -> None:
            await self.handle_final(match_id, payload)

        try:
            worker = RefereeWorker(
                job,
                self.settings,
                game_cfg,
                self.ocr_engine,
                proofs,
                resolver=self.resolver,
                frame_source_factory=self.frame_source_factory,
                audio_probe=self.audio_probe,
                on_update=on_update,
                on_final=on_final,
            )
        except (ValueError, KeyError) as exc:
            raise HTTPException(
                status_code=422,
                detail={"error": "INVALID_GAME_CONFIG", "message": f"Game vision config error: {exc}"},
            ) from exc

        record.worker = worker
        record.snapshot = worker.snapshot or {}
        record.proof_paths = proofs.proof_paths()
        record.worker_active = True
        self.records[match_id] = record
        task = asyncio.create_task(worker.run(), name=f"referee:{match_id}")
        record.worker_task = task
        task.add_done_callback(lambda done, mid=match_id: self._worker_done(mid, done))
        return {
            "status": "accepted",
            "accepted": True,
            "match_id": match_id,
            "game": request.game,
            "wager_type": engine.wager_type,
            "max_concurrent_matches": self.settings.max_concurrent_matches,
            "active_matches": self.active_count,
            "wager": record.snapshot.get("wager"),
        }

    def _ai_high_confidence_state(self, record: WagerRecord) -> tuple[bool, str | None]:
        """Return (usable_for_tie_break, failure_reason).

        Requires: AI verdict ready, winner identified, confidence >= 0.90,
        both gamertags verified, no mismatch, and no blocking stream issue.
        """
        ai = record.ai_result
        integrity = record.integrity or (record.snapshot or {}).get("integrity") or {}
        if not ai:
            return False, "ai_referee_not_finished"
        if integrity.get("gamertag_mismatch"):
            return False, "gamertag_mismatch"
        if not integrity.get("gamertags_verified"):
            return False, "gamertags_not_verified"
        blocking = list(integrity.get("blocking_issues") or integrity.get("stream_issues") or [])
        if blocking:
            return False, "stream_issue:" + ",".join(str(item) for item in blocking)
        if ai.get("winner_slot") not in SLOTS:
            return False, f"ai_verdict_inconclusive:{ai.get('reason', 'no_winner')}"
        confidence = float(ai.get("confidence") or 0.0)
        if confidence + 1e-9 < AI_HIGH_CONFIDENCE_THRESHOLD:
            return False, "ai_low_confidence"
        return True, None

    def _normalize_reported_winner(self, value: Any, job: WagerJob) -> str | None:
        if value is None:
            return None
        text = str(value).strip()
        if not text:
            return None
        lowered = text.lower()
        if lowered in {"player1", "player2"}:
            return lowered
        if text == job.player1.player_id:
            return "player1"
        if text == job.player2.player_id:
            return "player2"
        # Also allow case-insensitive custom ids to be forgiving with website forms.
        if lowered == job.player1.player_id.lower() and job.player1.player_id.lower() not in {
            job.player2.player_id.lower()
        }:
            return "player1"
        if lowered == job.player2.player_id.lower() and job.player2.player_id.lower() not in {
            job.player1.player_id.lower()
        }:
            return "player2"
        raise HTTPException(
            status_code=422,
            detail={
                "error": "INVALID_REPORTED_WINNER",
                "message": (
                    f"Reported winner {value!r} must be 'player1', 'player2', "
                    f"{job.player1.player_id!r} or {job.player2.player_id!r}."
                ),
            },
        )

    def resolve_submission(
        self, record: WagerRecord, request: SubmitScoresRequest
    ) -> dict[str, Any]:
        """Apply the exact four-case dual-player submission decision matrix."""
        job = record.job
        p1 = self._normalize_reported_winner(request.player1_reported_winner, job)
        p2 = self._normalize_reported_winner(request.player2_reported_winner, job)
        proof_paths = record.proofs.proof_paths()
        ai = record.ai_result
        ai_confidence = float(ai.get("confidence")) if ai and ai.get("confidence") is not None else None
        submission_record = {
            "player1_reported_winner": p1,
            "player2_reported_winner": p2,
            "player1_reported_score": request.player1_reported_score,
            "player2_reported_score": request.player2_reported_score,
            "timeout_expired": bool(request.timeout_expired),
            "submitted_at": iso_time(time.time()),
        }

        def build(
            status: str,
            *,
            winner_slot: str | None,
            reason: str,
            basis: str,
            admin_required: bool,
            extra: dict[str, Any] | None = None,
        ) -> dict[str, Any]:
            result: dict[str, Any] = {
                "match_id": job.match_id,
                "status": status,
                "winner_slot": winner_slot,
                "winner_id": job.player_id(winner_slot),
                "reason": reason,
                "resolution_basis": basis,
                "admin_required": admin_required,
                "ai_confidence": ai_confidence,
                "ai_winner_slot": ai.get("winner_slot") if ai else None,
                "ai_reason": ai.get("reason") if ai else None,
                "proof_screenshot_paths": proof_paths,
                "proof_folder": str(record.proofs.folder),
                "reported_winners": {"player1": p1, "player2": p2},
                "reported_scores": {
                    "player1": request.player1_reported_score,
                    "player2": request.player2_reported_score,
                },
                "timeout_expired": bool(request.timeout_expired),
                "decided_at": iso_time(time.time()),
            }
            if extra:
                result.update(extra)
            return result

        # Case 1: both players agree (only when both submitted the same valid winner).
        if p1 is not None and p2 is not None and p1 == p2:
            return build(
                "confirmed_by_players",
                winner_slot=p1,
                reason="both_players_agreed",
                basis="both_players_agreed",
                admin_required=False,
            )

        # Case 2 / 3: both players submitted different winners (conflict).
        if p1 is not None and p2 is not None and p1 != p2:
            usable, why = self._ai_high_confidence_state(record)
            if usable and ai is not None:
                return build(
                    "resolved_by_ai_referee",
                    winner_slot=ai["winner_slot"],
                    reason="ai_tie_breaker",
                    basis="ai_tie_breaker",
                    admin_required=False,
                    extra={"ai_confidence": ai_confidence, "ai_reason": ai.get("reason")},
                )
            return build(
                "needs_admin_review",
                winner_slot=None,
                reason=why or "ai_low_confidence",
                basis="admin_review",
                admin_required=True,
            )

        # Case 4: single-player submission with timeout_expired=true.
        single_winner = p1 or p2
        if request.timeout_expired and single_winner is not None and (p1 is None) != (p2 is None):
            submitting_slot = "player1" if p1 is not None else "player2"
            usable, why = self._ai_high_confidence_state(record)
            if usable and ai is not None and ai.get("winner_slot") == single_winner:
                return build(
                    "resolved_by_ai_referee",
                    winner_slot=ai["winner_slot"],
                    reason="timeout_single_submission_confirmed_by_ai",
                    basis="timeout_ai_confirmation",
                    admin_required=False,
                    extra={
                        "submitting_player_slot": submitting_slot,
                        "confirmed_submitting_player": True,
                    },
                )
            if usable and ai is not None and ai.get("winner_slot") != single_winner:
                reason = "ai_disagrees_with_submitting_player"
            else:
                reason = why or "ai_unavailable_for_timeout_submission"
            return build(
                "needs_admin_review",
                winner_slot=None,
                reason=reason,
                basis="admin_review",
                admin_required=True,
                extra={"submitting_player_slot": submitting_slot},
            )

        # Everything else: missing submission, or a single report without timeout_expired.
        if p1 is None and p2 is None:
            reason = "no_player_submissions"
        elif (p1 is None) != (p2 is None):
            reason = (
                "single_submission_without_timeout"
                if not request.timeout_expired
                else "timeout_requires_exactly_one_submitting_player"
            )
        else:
            reason = "insufficient_player_submissions"
        return build(
            "needs_admin_review",
            winner_slot=None,
            reason=reason,
            basis="admin_review",
            admin_required=True,
        )

    def submit_scores(self, match_id: str, request: SubmitScoresRequest) -> dict[str, Any]:
        record = self.records.get(match_id)
        if record is None:
            raise HTTPException(status_code=404, detail={"error": "WAGER_NOT_FOUND", "message": f"Unknown match {match_id}"})
        # Final outcomes are immutable/idempotent; needs_admin_review may be retried
        # (for example after the AI callback finishes or an admin corrects a report).
        if record.resolution and record.resolution.get("status") in FINAL_RESOLUTION_STATUSES:
            previous = dict(record.resolution)
            previous["idempotent"] = True
            return previous

        resolution = self.resolve_submission(record, request)
        resolution["idempotent"] = False
        record.submission = {
            "player1_reported_winner": resolution["reported_winners"]["player1"],
            "player2_reported_winner": resolution["reported_winners"]["player2"],
            "player1_reported_score": request.player1_reported_score,
            "player2_reported_score": request.player2_reported_score,
            "timeout_expired": bool(request.timeout_expired),
            "submitted_at": iso_time(time.time()),
        }
        record.resolution = resolution
        record.status = resolution["status"]
        record.updated_at = time.time()

        if resolution["status"] in FINAL_RESOLUTION_STATUSES:
            # A final player/AI resolution frees the worker slot.
            if record.worker_task is not None and not record.worker_task.done():
                record.worker_active = False
                record.worker_task.cancel()
            record.worker_active = False
        return resolution

    def build_get_response(self, record: WagerRecord, *, view: str = "full") -> dict[str, Any]:
        snapshot = dict(record.snapshot or {})
        snapshot["match_id"] = record.job.match_id
        snapshot["status"] = record.status
        snapshot["referee_status"] = record.referee_status
        snapshot["ai_result"] = record.ai_result
        snapshot["integrity"] = record.integrity or snapshot.get("integrity") or {}
        snapshot["proof_screenshot_paths"] = record.proofs.proof_paths()
        snapshot["proof_folder"] = str(record.proofs.folder)
        snapshot["disputed_locked"] = record.proofs.is_disputed_locked()
        snapshot["resolution"] = record.resolution
        snapshot["submission"] = record.submission
        snapshot["webhook"] = record.webhook
        snapshot["error"] = record.error
        snapshot["updated_at"] = iso_time(record.updated_at)
        snapshot["created_at"] = iso_time(record.created_at)

        # Sanitized TikTok-style public spectator feed (no gamertags, stream URLs or proofs).
        base_spec = dict(snapshot.get("spectator") or {})
        base_spec["match_id"] = record.job.match_id
        base_spec["game"] = record.job.game
        base_spec["game_display_name"] = record.job.display_name
        base_spec["status"] = record.status
        base_spec["updated_at"] = iso_time(record.updated_at)
        if record.ai_result:
            base_spec["ai_confidence"] = record.ai_result.get("confidence")
            base_spec["reason"] = record.ai_result.get("reason")
        resolution = record.resolution or {}
        resolved_final = resolution.get("status") in FINAL_RESOLUTION_STATUSES
        base_spec["winner_slot"] = resolution.get("winner_slot") if resolved_final else None
        base_spec["leader"] = resolution.get("winner_slot") if resolved_final else base_spec.get("leader")
        base_spec["final"] = bool(resolved_final or (record.referee_status == "ai_completed" and not record.resolution))
        snapshot["spectator"] = base_spec

        if view == "spectator":
            return base_spec
        return snapshot


# ---------------------------------------------------------------------------
# FastAPI application factory
# ---------------------------------------------------------------------------
def create_app(
    settings: Settings | None = None,
    *,
    ocr_engine: Any = None,
    resolver: Any = None,
    frame_source_factory: Callable[[str, str], Any] | None = None,
    audio_probe: Any = None,
    webhook_sender: Callable[[str, dict[str, Any], dict[str, str]], Awaitable[Any]] | None = None,
    start_cleanup: bool = True,
    games_config: dict[str, Any] | None = None,
) -> FastAPI:
    effective_settings = settings or Settings.from_env()
    effective_settings.validate()
    config = games_config or load_games_config(effective_settings.games_config_path)

    runtime = Runtime(
        effective_settings,
        config,
        ocr_engine=ocr_engine,
        resolver=resolver,
        frame_source_factory=frame_source_factory,
        audio_probe=audio_probe,
        webhook_sender=webhook_sender,
        start_cleanup=start_cleanup,
    )

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        rt: Runtime = app.state.runtime
        # Log the active device once at startup (CUDA GPU on RunPod, CPU Fallback on Windows).
        log_startup_hardware(rt.settings.ocr_gpu)
        if not (rt.settings.worker_secret or "").strip():
            logger.warning(
                "AI_WORKER_SECRET is not set: all worker endpoints except /vision/eventsub "
                "will reject requests with HTTP 503 until X-VANTA-WORKER-SECRET is configured."
            )
        else:
            logger.info("Worker shared-secret authentication is enabled (X-VANTA-WORKER-SECRET).")
        if rt.start_cleanup:
            rt.cleanup_stop_event = asyncio.Event()
            rt.cleanup_task = asyncio.create_task(
                cleanup_loop(
                    rt.settings.proofs_path,
                    rt.settings.retention_days,
                    rt.settings.cleanup_interval_hours,
                    stop_event=rt.cleanup_stop_event,
                ),
                name="referee:cleanup",
            )
        # Part 3 background tick: Rule 3 timeout auto-settle, overtime replay
        # re-arm and the 7-day undisputed evidence purge run automatically.
        settlement_stop = asyncio.Event()

        async def settlement_loop() -> None:
            while not settlement_stop.is_set():
                try:
                    await asyncio.wait_for(settlement_stop.wait(), timeout=30.0)
                    break
                except asyncio.TimeoutError:
                    pass
                try:
                    hub = get_vision_hub()
                    await asyncio.to_thread(hub.expire_settlements)
                    await asyncio.to_thread(hub.evaluate_start_watches)
                    await asyncio.to_thread(hub.rearm_overtime_settlements)
                    await asyncio.to_thread(hub.purge_evidence)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # pragma: no cover - background safety
                    logger.warning("Vision settlement tick failed: %s", exc)

        settlement_task = asyncio.create_task(settlement_loop(), name="referee:vision-settlements")
        yield
        if rt.cleanup_stop_event is not None:
            rt.cleanup_stop_event.set()
        if rt.cleanup_task is not None:
            rt.cleanup_task.cancel()
        settlement_stop.set()
        if settlement_task is not None:
            settlement_task.cancel()
        tasks: list[asyncio.Task[Any]] = []
        for record in rt.records.values():
            if record.worker_task is not None and not record.worker_task.done():
                record.worker_task.cancel()
                tasks.append(record.worker_task)
        for task in list(rt.webhook_tasks):
            task.cancel()
            tasks.append(task)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    if not logging.getLogger().handlers:
        logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")

    app = FastAPI(
        title="VANTA AI Referee",
        version="1.0.0",
        description=(
            "Self-hosted computer-vision referee for head-to-head match streams. "
            "Uses Streamlink + OpenCV + local EasyOCR/PaddleOCR + FFmpeg audio probing; no paid APIs. "
            "Also mounts /clip-review (local clip reader API), /clip-review/sandbox-scan (AI Stream Sandbox VOD reader) "
            "and /gatekeeper (Module A pre-match stream, VOD, clip, bitrate and HUD gatekeeper + stream markers), "
            "and /vision (Module B/C adaptive 2-5 FPS sampling, 60 FPS ring buffer, PaddleOCR/RapidFuzz row lock, "
            "and anti-cheat voting/spectator-freeze/early-forfeit/EventSub state machine)."
        ),
        lifespan=lifespan,
    )
    app.state.runtime = runtime

    worker_secret = (effective_settings.worker_secret or "").strip()

    @app.middleware("http")
    async def require_worker_secret(request: Request, call_next):
        """Require X-VANTA-WORKER-SECRET on every worker endpoint.

        CORS preflight (OPTIONS) never carries custom headers.  The Twitch
        EventSub callback (/vision/eventsub) keeps its own Twitch HMAC
        signature verification because Twitch cannot send a shared secret.
        """
        if request.method == "OPTIONS" or request.url.path == "/vision/eventsub":
            return await call_next(request)
        if not worker_secret:
            return JSONResponse(
                status_code=503,
                content={
                    "detail": {
                        "error": "WORKER_SECRET_NOT_CONFIGURED",
                        "message": "Set AI_WORKER_SECRET in ai-referee/.env and send the same value in X-VANTA-WORKER-SECRET.",
                    }
                },
            )
        provided = request.headers.get("X-VANTA-WORKER-SECRET") or ""
        if not hmac.compare_digest(provided.strip(), worker_secret):
            return JSONResponse(
                status_code=401,
                content={
                    "detail": {
                        "error": "UNAUTHORIZED",
                        "message": "Missing or invalid X-VANTA-WORKER-SECRET header.",
                    }
                },
            )
        return await call_next(request)

    app.include_router(clip_review_router)
    app.include_router(gatekeeper_router)
    app.include_router(vision_router)

    @app.get("/healthz")
    @app.get("/health")
    async def healthz() -> dict[str, Any]:
        runtime.prune_stale_records()
        hardware = hardware_summary(runtime.settings.ocr_gpu)
        return {
            "status": "ok",
            "service": "vanta-ai-worker",
            "active_matches": runtime.active_count,
            "max_concurrent_matches": runtime.settings.max_concurrent_matches,
            "ocr_backend": runtime.settings.ocr_backend,
            "ocr_confidence_gate": runtime.settings.ocr_confidence_gate,
            "stable_frames": runtime.settings.ocr_stable_frames,
            "proofs_dir": str(runtime.settings.proofs_path),
            "retention_days": runtime.settings.retention_days,
            "cleanup_interval_hours": runtime.settings.cleanup_interval_hours,
            "supported_games": sorted(runtime.games_config["games"].keys()),
            "worker_secret_configured": bool(worker_secret),
            "device": hardware["ocr_device"],
            "hardware": hardware,
        }

    @app.post("/start-wager")
    @app.post("/stream/start")
    async def start_wager(payload: StartWagerRequest) -> dict[str, Any]:
        return runtime.start_wager(payload)

    @app.post("/stream/stop")
    async def stop_stream(payload: StopStreamRequest) -> dict[str, Any]:
        """Stop an active dual-stream capture job (cancels its worker task)."""
        try:
            validate_match_id(payload.match_id)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail={"error": "INVALID_MATCH_ID", "message": str(exc)}) from exc
        record = runtime.records.get(payload.match_id)
        if record is None:
            raise HTTPException(
                status_code=404,
                detail={"error": "WAGER_NOT_FOUND", "message": f"Unknown match {payload.match_id}"},
            )
        task = record.worker_task
        was_active = bool(record.worker_active or (task is not None and not task.done()))
        if task is not None and not task.done():
            task.cancel()
        if was_active and record.status not in RESOLUTION_STATUSES and record.status not in {"failed", "ai_completed"}:
            record.status = "cancelled"
            record.referee_status = "cancelled"
        record.worker_active = False
        record.updated_at = time.time()
        return {
            "ok": True,
            "match_id": payload.match_id,
            "stopped": was_active,
            "status": record.status,
        }

    @app.post("/sandbox/run")
    async def sandbox_run(payload: SandboxScanRequest) -> dict[str, Any]:
        """Alias of POST /clip-review/sandbox-scan (read one Twitch VOD kill timeline)."""
        try:
            return await ClipReviewer(ClipSettings.from_env()).scan_sandbox_vod(payload.url)
        except ClipError as exc:
            raise HTTPException(
                status_code=exc.status_code,
                detail={"error": exc.code, "message": exc.message},
            ) from exc

    @app.get("/wager/{match_id}")
    async def get_wager(
        match_id: str,
        view: str = Query(default="full", pattern="^(full|spectator)$"),
    ) -> dict[str, Any]:
        try:
            validate_match_id(match_id)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail={"error": "INVALID_MATCH_ID", "message": str(exc)}) from exc
        record = runtime.records.get(match_id)
        if record is None:
            raise HTTPException(status_code=404, detail={"error": "WAGER_NOT_FOUND", "message": f"Unknown match {match_id}"})
        return runtime.build_get_response(record, view=view)

    @app.post("/wager/{match_id}/submit-scores")
    async def submit_scores(match_id: str, payload: SubmitScoresRequest) -> dict[str, Any]:
        try:
            validate_match_id(match_id)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail={"error": "INVALID_MATCH_ID", "message": str(exc)}) from exc
        return runtime.submit_scores(match_id, payload)

    @app.post("/wager/{match_id}/lock-dispute")
    async def lock_dispute(match_id: str, payload: LockDisputeRequest | None = None) -> dict[str, Any]:
        try:
            validate_match_id(match_id)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail={"error": "INVALID_MATCH_ID", "message": str(exc)}) from exc
        record = runtime.records.get(match_id)
        reason = payload.reason if payload else ""
        if record is not None:
            lock_path = record.proofs.lock_dispute(reason or "")
            record.updated_at = time.time()
            if record.snapshot:
                record.snapshot["disputed_locked"] = True
        else:
            # Allow locking an existing proof folder even after an in-memory restart.
            recorder = ProofRecorder(match_id, runtime.settings.proofs_path)
            lock_path = recorder.lock_dispute(reason or "")
        return {
            "ok": True,
            "match_id": match_id,
            "disputed_lock": True,
            "lock_file": lock_path,
            "reason": (reason or "").strip(),
        }

    return app


# Uvicorn / gunicorn entrypoint.
app = create_app()


if __name__ == "__main__":  # pragma: no cover
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    boot_settings = Settings.from_env()
    uvicorn.run(app, host=boot_settings.host, port=boot_settings.port, log_level="info")
