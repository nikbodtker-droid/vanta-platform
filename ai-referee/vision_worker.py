"""Module B + C entry point — FastAPI vision worker, persistence and EventSub.

Endpoints (mounted by ``main.py`` under ``/vision``):

* ``GET  /vision/health``              — configuration + active session count
* ``GET  /vision/templates``           — games with a bundled/DB template
* ``GET  /vision/templates/{game_id}`` — compiled bounding-box profile
* ``POST /vision/sessions``            — start a match session (H2H or bracket)
* ``GET  /vision/sessions/{id}``       — state machine + stats snapshot
* ``POST /vision/sessions/{id}/frames`` — ingest one base64 frame (manual mode)
* ``DELETE /vision/sessions/{id}``     — stop capture and close the session
* ``POST /vision/eventsub``            — Twitch EventSub webhook (HMAC checked)

The worker persists to the Part 1 tables (``match_telemetry``,
``anti_cheat_signals``) and to ``match_integrity_states`` (Part 2), which works
for both Head-to-Head matches and bracket tournament matches.  All writes use
the Supabase service role key through PostgREST; no in-game API is used.

Production capture resolves the Twitch HLS URL with Streamlink and reads frames
with OpenCV at the stream rate (the 60 FPS ring buffer).  Tests and local tools
can push frames through ``/frames`` or drive :class:`VisionWorkerHub` directly.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Literal, Mapping, Protocol, Sequence

import cv2
import httpx
import numpy as np
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel, Field, field_validator, model_validator

from hardware import device_label, resolve_use_gpu
from vision_engine import (
    AdaptiveSampler,
    FrameAnalysis,
    FrameRingBuffer,
    VisionOcrEngine,
    VisionPipeline,
    YoloV8Detector,
    PaddleVisionOcr,
    decode_base64_image,
)
from vision_guardrails import (
    FORMAT_SAME_LOBBY,
    FORMAT_SEPARATE_LOBBY,
    MatchStateMachine,
    PRESENCE_ACTIVE,
    PRESENCE_IN_LOBBY,
    PRESENCE_LIVE_WRONG_GAME,
    PRESENCE_OFFLINE,
    PRESENCE_IDLE,
    PRESENCE_STATES,
    REVIEW_INTERRUPTED,
    StartPresenceTracker,
    iso_utc,
)
from vision_templates import (
    LoadedTemplate,
    TemplateLoader,
    TemplateNotFound,
    VisionProfile,
    canonical_game_id,
)
from evidence_locker import EvidenceConfig, EvidenceLocker

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
def _env_str(name: str, default: str | None = None) -> str | None:
    value = os.environ.get(name)
    if value is None:
        return default
    value = value.strip()
    return value or default


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return float(default)
    try:
        return float(raw.strip())
    except ValueError:
        return float(default)


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return int(default)
    try:
        return int(float(raw.strip()))
    except ValueError:
        return int(default)


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return bool(default)
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _env_optional_bool(name: str, default: bool | None = None) -> bool | None:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    value = raw.strip().lower()
    if value in {"auto", "detect", "cuda", "gpu"}:
        return None
    if value in {"1", "true", "yes", "on"}:
        return True
    if value in {"0", "false", "no", "off", "cpu"}:
        return False
    return default


@dataclass
class VisionConfig:
    """Runtime configuration for the AI Vision Worker (all env-overridable)."""

    normal_fps: float = 3.0
    ring_fps: float = 60.0
    ring_seconds: float = 15.0
    rewind_seconds: float = 2.0
    burst_cooldown_seconds: float = 1.0
    offline_threshold_seconds: float = 15.0
    voting_window_size: int = 10
    voting_required: int = 7
    jpeg_quality: int = 85
    ring_max_bytes: int = 256 * 1024 * 1024
    ocr_languages: tuple[str, ...] = ("en",)
    # None = auto-detect torch.cuda.is_available(); True requests CUDA (CPU fallback if absent).
    ocr_gpu: bool | None = None
    yolo_model: str | None = None
    yolo_confidence: float = 0.35
    # None = auto-detect torch.cuda.is_available() for YOLOv8.
    yolo_gpu: bool | None = None
    capture_quality: str = "720p60"
    capture_retry_seconds: float = 2.0
    eventsub_secret: str | None = None
    eventsub_max_age_seconds: float = 600.0
    supabase_url: str | None = None
    supabase_service_role_key: str | None = None
    http_timeout_seconds: float = 10.0
    evidence_bucket: str = "vision-evidence"
    evidence_purge_days: int = 7
    evidence_clip_seconds: float = 10.0

    @classmethod
    def from_env(cls) -> "VisionConfig":
        languages = tuple(
            item.strip().lower()
            for item in (_env_str("VISION_OCR_LANGUAGES", "en") or "en").split(",")
            if item.strip()
        ) or ("en",)
        return cls(
            normal_fps=_env_float("VISION_NORMAL_FPS", cls.normal_fps),
            ring_fps=_env_float("VISION_RING_FPS", cls.ring_fps),
            ring_seconds=_env_float("VISION_RING_SECONDS", cls.ring_seconds),
            rewind_seconds=_env_float("VISION_REWIND_SECONDS", cls.rewind_seconds),
            burst_cooldown_seconds=_env_float("VISION_BURST_COOLDOWN_SECONDS", cls.burst_cooldown_seconds),
            offline_threshold_seconds=_env_float("VISION_OFFLINE_THRESHOLD_SECONDS", cls.offline_threshold_seconds),
            voting_window_size=_env_int("VISION_VOTE_WINDOW", cls.voting_window_size),
            voting_required=_env_int("VISION_VOTE_REQUIRED", cls.voting_required),
            jpeg_quality=_env_int("VISION_RING_JPEG_QUALITY", cls.jpeg_quality),
            ring_max_bytes=_env_int("VISION_RING_MAX_MB", 256) * 1024 * 1024,
            ocr_languages=languages,
            ocr_gpu=_env_optional_bool("VISION_OCR_GPU", cls.ocr_gpu),
            yolo_model=_env_str("VISION_YOLO_MODEL"),
            yolo_confidence=_env_float("VISION_YOLO_CONFIDENCE", cls.yolo_confidence),
            yolo_gpu=_env_optional_bool("VISION_YOLO_GPU", cls.yolo_gpu),
            capture_quality=_env_str("VISION_CAPTURE_QUALITY", cls.capture_quality) or "720p60",
            capture_retry_seconds=_env_float("VISION_CAPTURE_RETRY_SECONDS", cls.capture_retry_seconds),
            eventsub_secret=_env_str("TWITCH_EVENTSUB_SECRET"),
            eventsub_max_age_seconds=_env_float("TWITCH_EVENTSUB_MAX_AGE_SECONDS", cls.eventsub_max_age_seconds),
            supabase_url=_env_str("SUPABASE_URL"),
            supabase_service_role_key=_env_str("SUPABASE_SERVICE_ROLE_KEY"),
            http_timeout_seconds=_env_float("VISION_SUPABASE_TIMEOUT_SECONDS", cls.http_timeout_seconds),
            evidence_bucket=_env_str("VISION_EVIDENCE_BUCKET", cls.evidence_bucket) or cls.evidence_bucket,
            evidence_purge_days=max(1, _env_int("VISION_EVIDENCE_PURGE_DAYS", cls.evidence_purge_days)),
            evidence_clip_seconds=max(1.0, _env_float("VISION_EVIDENCE_CLIP_SECONDS", cls.evidence_clip_seconds)),
        )


# ---------------------------------------------------------------------------
# Match scope (shared by H2H matches and bracket tournament matches)
# ---------------------------------------------------------------------------
def _normalize_uuid(value: str) -> str:
    return str(uuid.UUID(str(value)))


SETTLEMENT_BATTLE_FAMILIES = {"pubg", "warzone", "fortnite", "battlefield"}


def settlement_profile_for(profile: VisionProfile) -> dict[str, Any]:
    """Map a Part 2 game profile to the Part 3 settlement contract.

    Sports games use points + the OVERTIME_REPLAY loop; Battle/Royale games
    (PUBG, Warzone, Fortnite, Battlefield) use kills/points + the Total Match
    Damage tie-breaker; every other game has no tie-breaker (a verified tie
    escalates to staff).
    """
    family = str(getattr(profile, "family", "") or "").lower()
    summary_fields = [str(f) for f in (getattr(profile, "summary_required", []) or [])]
    tiebreaker = getattr(profile, "tiebreaker", None) or {}
    rule = str(tiebreaker.get("rule") or "").upper()
    is_br = bool(getattr(profile, "is_br", False))
    secondary: str | None = None
    if family == "sports":
        kind, metric, label = "sports", "points", "POINTS"
    elif family in SETTLEMENT_BATTLE_FAMILIES or (is_br and rule == "TIEBREAKER_DAMAGE"):
        kind = "battle_damage"
        metric = "kills" if ("kills" in summary_fields or family in SETTLEMENT_BATTLE_FAMILIES) else next(
            (f for f in ("kills", "score", "points") if f in summary_fields), "score"
        )
        label = {"kills": "KILLS", "damage": "DAMAGE", "placement": "PLACEMENT"}.get(metric, metric.upper())
        if "damage" in summary_fields or str(tiebreaker.get("metric") or "").lower() == "damage":
            secondary = "DAMAGE"
    else:
        kind = "none"
        metric = next((f for f in ("kills", "score", "points") if f in summary_fields), summary_fields[0] if summary_fields else "score")
        label = {"kills": "KILLS", "score": "SCORE", "points": "POINTS"}.get(metric, metric.upper())
        if "damage" in summary_fields:
            secondary = "DAMAGE"
    return {
        "primary_metric": metric,
        "primary_label": label,
        "secondary_label": secondary,
        "tie_breaker_kind": kind,
    }


@dataclass(frozen=True)
class MatchScope:
    h2h_match_id: str | None = None
    tournament_match_id: str | None = None
    tournament_id: str | None = None
    # Part 4: Staff Console AI Stream Sandbox. Sandbox sessions are ephemeral:
    # zero settlement/wallet/telemetry writes, no escrow impact.
    sandbox_id: str | None = None

    def validate(self) -> "MatchScope":
        has_h2h = bool(self.h2h_match_id)
        has_tournament_match = bool(self.tournament_match_id)
        has_sandbox = bool(self.sandbox_id)
        if int(has_h2h) + int(has_tournament_match) + int(has_sandbox) != 1:
            raise ValueError(
                "Provide exactly one match scope: h2h_match_id, tournament_id + tournament_match_id, or sandbox_id."
            )
        if bool(self.tournament_id) != has_tournament_match:
            raise ValueError("tournament_id is required when tournament_match_id is set, and only then.")
        return self

    @property
    def is_tournament(self) -> bool:
        return bool(self.tournament_match_id)

    @property
    def is_sandbox(self) -> bool:
        return bool(self.sandbox_id)

    def columns(self) -> dict[str, Any]:
        # Sandbox sessions never write to match-scoped tables, so they have no
        # persisted scope columns.
        if self.sandbox_id:
            return {}
        return {
            "h2h_match_id": self.h2h_match_id,
            "tournament_match_id": self.tournament_match_id,
            "tournament_id": self.tournament_id,
        }

    def as_dict(self) -> dict[str, Any]:
        payload = {
            "h2h_match_id": self.h2h_match_id,
            "tournament_match_id": self.tournament_match_id,
            "tournament_id": self.tournament_id,
        }
        if self.sandbox_id:
            payload["sandbox_id"] = self.sandbox_id
        return payload

    def scope_key(self, player_slot: str) -> str:
        self.validate()
        if self.sandbox_id:
            return f"sandbox:{self.sandbox_id}:{player_slot}"
        if self.h2h_match_id:
            return f"h2h:{self.h2h_match_id}:{player_slot}"
        return f"tour:{self.tournament_id}:{self.tournament_match_id}:{player_slot}"


@dataclass
class SessionParams:
    game_id: str
    scope: MatchScope
    player_slot: str
    gamertag: str
    twitch_login: str
    twitch_user_id: str | None = None
    team_size: int = 1
    player_side: str = "left"
    auto_capture: bool = False
    session_kind: str = "live"
    vod_url: str | None = None
    # 2v2 / 3v3 / 4v4 team integration (additive; defaults keep 1v1 behaviour).
    team_role: str = "captain"
    team_gamertags: list[str] = field(default_factory=list)
    team_roster: list[dict[str, Any]] | None = None
    team_payment_mode: str | None = None
    team_split: dict[str, Any] | None = None
    combine_streams: bool = False
    player_user_id: str | None = None


# ---------------------------------------------------------------------------
# Persistence (Supabase PostgREST, service role; injectable for tests)
# ---------------------------------------------------------------------------
class VisionRepositoryError(RuntimeError):
    pass


class VisionRepository(Protocol):
    configured: bool

    def insert_telemetry(self, row: dict[str, Any]) -> Any:  # pragma: no cover - protocol
        ...

    def insert_signal(self, row: dict[str, Any]) -> Any:  # pragma: no cover - protocol
        ...

    def upsert_integrity_state(self, row: dict[str, Any]) -> Any:  # pragma: no cover - protocol
        ...

    def fetch_active_rows(self, game_id: str) -> list[dict[str, Any]]:  # pragma: no cover - protocol
        ...

    def open_settlement(self, payload: dict[str, Any]) -> Any:  # pragma: no cover - protocol
        ...

    def sync_watch_live(self, settlement_id: str, player_slot: str, **kwargs: Any) -> Any:  # pragma: no cover - protocol
        ...

    def finalize_player(self, settlement_id: str, player_slot: str, **kwargs: Any) -> Any:  # pragma: no cover - protocol
        ...

    def open_blind_submission(self, settlement_id: str, player_slot: str, trigger: str | None = None) -> Any:  # pragma: no cover - protocol
        ...

    def mark_replay_armed(self, settlement_id: str, note: str | None = None) -> Any:  # pragma: no cover - protocol
        ...

    def expire_blind_settlements(self) -> Any:  # pragma: no cover - protocol
        ...

    def fetch_replay_settlements(self) -> list[dict[str, Any]]:  # pragma: no cover - protocol
        ...

    def insert_evidence(self, row: dict[str, Any]) -> Any:  # pragma: no cover - protocol
        ...

    def fetch_purgeable_evidence(self, now_iso: str) -> list[dict[str, Any]]:  # pragma: no cover - protocol
        ...

    def mark_evidence_purged(self, artifact_id: str, now_iso: str, note: str | None = None) -> Any:  # pragma: no cover - protocol
        ...

    def report_match_presence(self, payload: dict[str, Any]) -> Any:  # pragma: no cover - protocol
        ...

    def evaluate_start_watches(self, now_iso: str | None = None) -> Any:  # pragma: no cover - protocol
        ...


class NullVisionRepository:
    """No-op repository used when Supabase credentials are not configured."""

    configured = False

    def insert_telemetry(self, row: dict[str, Any]) -> Any:
        return None

    def insert_signal(self, row: dict[str, Any]) -> Any:
        return None

    def upsert_integrity_state(self, row: dict[str, Any]) -> Any:
        return None

    def fetch_active_rows(self, game_id: str) -> list[dict[str, Any]]:
        return []

    def open_settlement(self, payload: dict[str, Any]) -> Any:
        return None

    def sync_watch_live(self, settlement_id: str, player_slot: str, **kwargs: Any) -> Any:
        return None

    def finalize_player(self, settlement_id: str, player_slot: str, **kwargs: Any) -> Any:
        return None

    def open_blind_submission(self, settlement_id: str, player_slot: str, trigger: str | None = None) -> Any:
        return None

    def mark_replay_armed(self, settlement_id: str, note: str | None = None) -> Any:
        return None

    def expire_blind_settlements(self) -> Any:
        return None

    def fetch_replay_settlements(self) -> list[dict[str, Any]]:
        return []

    def insert_evidence(self, row: dict[str, Any]) -> Any:
        return None

    def fetch_purgeable_evidence(self, now_iso: str) -> list[dict[str, Any]]:
        return []

    def mark_evidence_purged(self, artifact_id: str, now_iso: str, note: str | None = None) -> Any:
        return None

    def report_match_presence(self, payload: dict[str, Any]) -> Any:
        return None

    def evaluate_start_watches(self, now_iso: str | None = None) -> Any:
        return None


class SupabaseVisionRepository:
    """Minimal PostgREST client for the AI referee tables (service role key)."""

    configured = True

    def __init__(
        self,
        base_url: str,
        service_role_key: str,
        *,
        timeout: float = 10.0,
        client: httpx.Client | None = None,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        if not base_url or not service_role_key:
            raise ValueError("SupabaseVisionRepository needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY")
        self.base_url = base_url.rstrip("/")
        self._service_role_key = service_role_key
        self._client = client or httpx.Client(timeout=timeout, transport=transport)
        self._headers = {
            "apikey": service_role_key,
            "Authorization": f"Bearer {service_role_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }

    def _request(self, method: str, path: str, *, params: dict[str, str] | None = None, payload: Any = None, prefer: str | None = None) -> Any:
        headers = dict(self._headers)
        if prefer:
            headers["Prefer"] = prefer
        try:
            response = self._client.request(
                method, f"{self.base_url}{path}", params=params, json=payload, headers=headers
            )
        except httpx.HTTPError as exc:
            raise VisionRepositoryError(f"{method} {path} failed: {exc}") from exc
        if response.status_code >= 400:
            raise VisionRepositoryError(
                f"{method} {path} returned HTTP {response.status_code}: {response.text[:300]}"
            )
        if not response.content:
            return None
        try:
            return response.json()
        except ValueError:
            return None

    def insert_telemetry(self, row: dict[str, Any]) -> Any:
        return self._request("POST", "/rest/v1/match_telemetry", payload=row, prefer="return=minimal")

    def insert_signal(self, row: dict[str, Any]) -> Any:
        return self._request("POST", "/rest/v1/anti_cheat_signals", payload=row, prefer="return=representation")

    def upsert_integrity_state(self, row: dict[str, Any]) -> Any:
        return self._request(
            "POST",
            "/rest/v1/match_integrity_states",
            params={"on_conflict": "scope_key"},
            payload=row,
            prefer="resolution=merge-duplicates,return=representation",
        )

    def fetch_active_rows(self, game_id: str) -> list[dict[str, Any]]:
        data = self._request(
            "GET",
            "/rest/v1/game_ocr_templates",
            params={
                "game_id": f"eq.{game_id}",
                "is_active": "eq.true",
                "select": "*",
                "order": "hud_type.asc",
            },
        )
        return data if isinstance(data, list) else []

    # -- Part 3: settlement RPCs (service_role) + evidence locker -----------
    def rpc(self, name: str, payload: dict[str, Any] | None = None) -> Any:
        return self._request("POST", f"/rest/v1/rpc/{name}", payload=payload or {})

    # -- Part 5: smart match-start / no-show timer -------------------------
    def report_match_presence(self, payload: dict[str, Any]) -> Any:
        return self.rpc("vision_report_match_presence", {"p_payload": payload})

    def evaluate_start_watches(self, now_iso: str | None = None) -> Any:
        params: dict[str, Any] = {"p_now": now_iso} if now_iso else {}
        return self.rpc("vision_evaluate_start_watches", params)


    def open_settlement(self, payload: dict[str, Any]) -> Any:
        return self.rpc("vision_open_settlement", {"p_payload": payload})

    def sync_watch_live(
        self,
        settlement_id: str,
        player_slot: str,
        *,
        primary: float | None = None,
        secondary: dict[str, Any] | None = None,
        confidence: float | None = None,
        latency: float = 0.0,
        is_live: bool = True,
    ) -> Any:
        return self.rpc(
            "vision_sync_watch_live",
            {
                "p_settlement_id": settlement_id,
                "p_player_slot": player_slot,
                "p_primary": primary,
                "p_secondary": secondary or {},
                "p_confidence": confidence,
                "p_latency": latency,
                "p_is_live": is_live,
            },
        )

    def finalize_player(
        self,
        settlement_id: str,
        player_slot: str,
        *,
        primary: float | None = None,
        damage: float | None = None,
        confidence: float | None = None,
        damage_confidence: float | None = None,
        stats: dict[str, Any] | None = None,
    ) -> Any:
        return self.rpc(
            "vision_finalize_player",
            {
                "p_settlement_id": settlement_id,
                "p_player_slot": player_slot,
                "p_primary": primary,
                "p_damage": damage,
                "p_confidence": confidence,
                "p_damage_confidence": damage_confidence,
                "p_stats": stats or {},
            },
        )

    def open_blind_submission(
        self,
        settlement_id: str,
        player_slot: str,
        trigger: str | None = None,
    ) -> Any:
        return self.rpc(
            "vision_open_blind_submission",
            {
                "p_settlement_id": settlement_id,
                "p_player_slot": player_slot,
                "p_trigger": trigger or "end_of_match_screen",
            },
        )

    def mark_replay_armed(self, settlement_id: str, note: str | None = None) -> Any:
        return self.rpc("vision_mark_replay_armed", {"p_settlement_id": settlement_id, "p_note": note})

    def expire_blind_settlements(self) -> Any:
        return self.rpc("expire_blind_settlements", {})

    def fetch_replay_settlements(self) -> list[dict[str, Any]]:
        data = self._request(
            "GET",
            "/rest/v1/match_settlements",
            params={"status": "eq.OVERTIME_REPLAY", "armed_at": "is.null", "select": "*", "order": "updated_at.asc"},
        )
        return data if isinstance(data, list) else []

    def insert_evidence(self, row: dict[str, Any]) -> Any:
        return self._request(
            "POST", "/rest/v1/ai_evidence_artifacts", payload=row, prefer="return=representation"
        )

    def fetch_purgeable_evidence(self, now_iso: str) -> list[dict[str, Any]]:
        data = self._request(
            "GET",
            "/rest/v1/ai_evidence_artifacts",
            params={
                "purge_after": f"lte.{now_iso}",
                "purged_at": "is.null",
                "dispute_case_id": "is.null",
                "select": "*",
            },
        )
        return data if isinstance(data, list) else []

    def mark_evidence_purged(self, artifact_id: str, now_iso: str, note: str | None = None) -> Any:
        return self._request(
            "PATCH",
            "/rest/v1/ai_evidence_artifacts",
            params={"id": f"eq.{artifact_id}"},
            payload={"purged_at": now_iso},
            prefer="return=minimal",
        )


# ---------------------------------------------------------------------------
# Pydantic request/response models
# ---------------------------------------------------------------------------
class CreateSessionRequest(BaseModel):
    game_id: str = Field(min_length=1, max_length=80)
    h2h_match_id: str | None = None
    tournament_id: str | None = None
    tournament_match_id: str | None = None
    sandbox: bool = False
    sandbox_id: str | None = Field(default=None, max_length=80)
    player_slot: Literal["player1", "player2"]
    gamertag: str = Field(min_length=1, max_length=64)
    team_size: int = Field(default=1, ge=1, le=8)
    twitch_login: str = Field(min_length=1, max_length=64)
    twitch_user_id: str | None = Field(default=None, max_length=64)
    player_side: Literal["left", "right"] = "left"
    auto_capture: bool = False
    vod_url: str | None = Field(default=None, max_length=500)
    team_role: Literal["captain", "teammate"] = "captain"
    team_gamertags: list[str] = Field(default_factory=list, max_length=4)
    team_roster: list[dict[str, Any]] | None = None
    team_payment_mode: Literal["captain_covers", "split_entry", "split"] | None = None
    team_split: dict[str, Any] | None = None
    combine_streams: bool = False
    player_user_id: str | None = Field(default=None, max_length=64)

    @field_validator("game_id", "gamertag", "twitch_login")
    @classmethod
    def _strip_required(cls, value: str) -> str:
        cleaned = str(value or "").strip()
        if not cleaned:
            raise ValueError("must not be blank")
        return cleaned

    @field_validator("twitch_login")
    @classmethod
    def _clean_login(cls, value: str) -> str:
        return value.strip().lstrip("@").lower()

    @field_validator("team_gamertags")
    @classmethod
    def _clean_team_gamertags(cls, value: list[str]) -> list[str]:
        cleaned: list[str] = []
        for raw in value or []:
            tag = str(raw or "").strip()
            if tag and tag.lower() not in {item.lower() for item in cleaned}:
                cleaned.append(tag)
        return cleaned[:4]

    @field_validator("team_payment_mode")
    @classmethod
    def _clean_team_payment_mode(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = str(value).strip().lower()
        return "split_entry" if cleaned == "split" else cleaned or None

    @field_validator("h2h_match_id")
    @classmethod
    def _clean_h2h(cls, value: str | None) -> str | None:
        if value is None or not str(value).strip():
            return None
        try:
            return _normalize_uuid(str(value).strip())
        except (ValueError, AttributeError) as exc:
            raise ValueError("h2h_match_id must be a UUID") from exc

    @field_validator("tournament_id", "tournament_match_id", "twitch_user_id", "sandbox_id", "player_user_id")
    @classmethod
    def _clean_optional(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = str(value).strip()
        return cleaned or None

    @field_validator("vod_url")
    @classmethod
    def _clean_vod_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = str(value).strip()
        if not cleaned:
            return None
        if not re.match(r"^https?://(www\.|m\.)?twitch\.tv/videos/\d+", cleaned, re.IGNORECASE):
            raise ValueError("vod_url must be a Twitch VOD URL (https://www.twitch.tv/videos/<id>)")
        return cleaned

    @model_validator(mode="after")
    def _check_scope(self) -> "CreateSessionRequest":
        has_h2h = bool(self.h2h_match_id)
        has_tm = bool(self.tournament_match_id)
        has_sandbox = bool(self.sandbox_id) or bool(self.sandbox)
        if int(has_h2h) + int(has_tm) + int(has_sandbox) != 1:
            raise ValueError(
                "Provide exactly one match scope: h2h_match_id, tournament_id + tournament_match_id, or sandbox_id."
            )
        if bool(self.tournament_id) != has_tm:
            raise ValueError("tournament_id is required when tournament_match_id is set, and only then.")
        if len(str(self.tournament_match_id or "")) > 120:
            raise ValueError("tournament_match_id must be at most 120 characters")
        if has_sandbox:
            self.sandbox = True
            if not self.sandbox_id:
                self.sandbox_id = f"sbx_{uuid.uuid4().hex[:10]}"
        return self

    def to_params(self) -> SessionParams:
        return SessionParams(
            game_id=canonical_game_id(self.game_id),
            scope=MatchScope(
                h2h_match_id=self.h2h_match_id,
                tournament_match_id=self.tournament_match_id,
                tournament_id=self.tournament_id,
                sandbox_id=self.sandbox_id,
            ).validate(),
            player_slot=self.player_slot,
            gamertag=self.gamertag,
            twitch_login=self.twitch_login,
            twitch_user_id=self.twitch_user_id,
            team_size=max(self.team_size, len(self.team_gamertags) if self.team_size > 1 else 1),
            player_side=self.player_side,
            auto_capture=self.auto_capture,
            session_kind="vod" if self.vod_url else "live",
            vod_url=self.vod_url,
            team_role=self.team_role,
            team_gamertags=list(self.team_gamertags),
            team_roster=[dict(m) for m in (self.team_roster or [])] or None,
            team_payment_mode=self.team_payment_mode,
            team_split=dict(self.team_split) if self.team_split else None,
            combine_streams=bool(self.combine_streams),
            player_user_id=self.player_user_id,
        )


class IngestFrameRequest(BaseModel):
    image_base64: str = Field(min_length=8)
    timestamp: float | None = Field(default=None, ge=0.0)


class StartWatchPresenceRequest(BaseModel):
    """Part 5: start presence for a session, or raw H2H/tournament scope."""

    session_id: str | None = Field(default=None, max_length=80)
    h2h_match_id: str | None = None
    tournament_id: str | None = Field(default=None, max_length=120)
    tournament_match_id: str | None = Field(default=None, max_length=120)
    player_slot: Literal["player1", "player2"] = "player1"
    state: Literal["IDLE", "OFFLINE", "IN_LOBBY", "LIVE_MATCH", "LIVE_WRONG_GAME", "ACTIVE"]
    game_id: str | None = Field(default=None, max_length=80)
    format_kind: Literal["separate_lobby", "same_lobby"] | None = None
    live_correct_game: bool | None = None
    now: str | None = Field(default=None, max_length=64)

    @field_validator("h2h_match_id")
    @classmethod
    def _clean_h2h(cls, value: str | None) -> str | None:
        if value is None or not str(value).strip():
            return None
        try:
            return _normalize_uuid(str(value).strip())
        except (ValueError, AttributeError) as exc:
            raise ValueError("h2h_match_id must be a UUID") from exc

    @model_validator(mode="after")
    def _check_scope(self) -> "StartWatchPresenceRequest":
        if self.session_id:
            return self
        has_h2h = bool(self.h2h_match_id)
        has_tm = bool(self.tournament_match_id)
        if has_h2h == has_tm:
            raise ValueError("Provide session_id, h2h_match_id, or tournament_id + tournament_match_id.")
        if bool(self.tournament_id) != has_tm:
            raise ValueError("tournament_id is required when tournament_match_id is set, and only then.")
        return self

    def to_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "player_slot": self.player_slot,
            "state": self.state,
        }
        for key in ("h2h_match_id", "tournament_id", "tournament_match_id", "game_id", "format_kind"):
            value = getattr(self, key)
            if value is not None and str(value).strip():
                payload[key] = str(value).strip()
        if self.live_correct_game is not None:
            payload["live_correct_game"] = bool(self.live_correct_game)
        if self.now:
            payload["now"] = self.now
        return payload


class StartWatchEvaluateRequest(BaseModel):
    now: str | None = Field(default=None, max_length=64)


# ---------------------------------------------------------------------------
# Streamlink capture thread
# ---------------------------------------------------------------------------
class StreamlinkCaptureThread(threading.Thread):
    """Resolve the Twitch HLS URL with Streamlink and feed frames to a session.

    The stream must already have passed the Part 1 gatekeeper (>= 720p60 and
    bitrate minimums).  Capture runs at the HLS frame rate so the session's
    60 FPS / 15-second ring buffer is filled continuously.
    """

    def __init__(self, session: "VisionSession", *, quality: str = "720p60", retry_seconds: float = 2.0) -> None:
        super().__init__(name=f"vision-capture-{session.session_id}", daemon=True)
        self.session = session
        self.quality = quality or "720p60"
        self.retry_seconds = max(0.2, float(retry_seconds))
        self.stop_event = threading.Event()

    def stop(self) -> None:
        self.stop_event.set()

    def run(self) -> None:  # pragma: no cover - needs a live Twitch stream + Streamlink
        from stream_worker import StreamlinkResolver

        vod_url = getattr(self.session, "vod_url", None)
        if vod_url:
            self._run_vod(str(vod_url))
            return

        login = self.session.twitch_login
        url = f"https://www.twitch.tv/{login}"
        while not self.stop_event.is_set() and not self.session.closed:
            info = StreamlinkResolver(quality=self.quality).resolve(url)
            if not info.live or not info.hls_url:
                self.session.note_capture_error(info.error or "Stream is offline or unavailable.")
                self.stop_event.wait(self.retry_seconds)
                continue
            capture = self._open_capture(info.hls_url)
            if capture is None:
                self.session.note_capture_error("Could not open the Twitch HLS stream with OpenCV/FFmpeg.")
                self.stop_event.wait(self.retry_seconds)
                continue
            self.session.note_capture_error(None)
            while not self.stop_event.is_set() and not self.session.closed:
                ok, frame = capture.read()
                if not ok or frame is None:
                    break
                try:
                    self.session.ingest_frame(frame, time.time())
                except Exception as exc:
                    logger.warning("Vision capture ingest failed for %s: %s", self.session.session_id, exc)
                    break
            capture.release()
            if not self.stop_event.is_set() and not self.session.closed:
                self.session.note_capture_error("Stream capture disconnected; reconnecting.")
                self.stop_event.wait(self.retry_seconds)

    @staticmethod
    def _open_capture(hls_url: str) -> Any:
        capture = cv2.VideoCapture(hls_url, cv2.CAP_FFMPEG)
        for prop_name, value in (
            ("CAP_PROP_BUFFERSIZE", 1),
            ("CAP_PROP_OPEN_TIMEOUT_MSEC", 10000),
            ("CAP_PROP_READ_TIMEOUT_MSEC", 10000),
        ):
            prop = getattr(cv2, prop_name, None)
            if prop is not None:
                try:
                    capture.set(prop, value)
                except Exception:
                    pass
        if not capture.isOpened():
            capture.release()
            return None
        return capture

    def _run_vod(self, vod_url: str) -> None:  # pragma: no cover - needs Twitch VOD + Streamlink
        """Read a recorded Twitch VOD once (sandbox only). Frames get a synthetic
        30 FPS timeline so the sampler, ring buffer and state machine behave the
        same as for a live stream; EOF marks the capture complete and stops."""
        from stream_worker import StreamlinkResolver

        info = StreamlinkResolver(quality=self.quality).resolve(vod_url)
        if not info.live or not info.hls_url:
            error = info.error or "Twitch VOD is unavailable or deleted."
            self.session.note_capture_error(error)
            # Deleted VOD (404) checks feed the live anti-cheat queue for real
            # match sessions. Sandbox sessions stay ephemeral.
            if not self.session.is_sandbox and any(
                token in error.lower() for token in ("404", "deleted", "unavailable", "gone")
            ):
                self.session.raise_signal(
                    "vod_disabled",
                    f"Deleted VOD (404) check: {error}",
                    severity="high",
                    evidence={"vod_url": vod_url, "check": "Streamlink Twitch VOD resolver", "error": error},
                )
            return
        capture = self._open_capture(info.hls_url)
        if capture is None:
            self.session.note_capture_error("Could not open the Twitch VOD stream with OpenCV/FFmpeg.")
            return
        self.session.note_capture_error(None)
        started = time.time()
        index = 0
        try:
            while not self.stop_event.is_set() and not self.session.closed:
                ok, frame = capture.read()
                if not ok or frame is None:
                    break
                try:
                    self.session.ingest_frame(frame, started + index / 30.0)
                except Exception as exc:
                    logger.warning("Vision VOD ingest failed for %s: %s", self.session.session_id, exc)
                    break
                index += 1
        finally:
            capture.release()
        if not self.stop_event.is_set() and not self.session.closed:
            self.session.capture_complete = True


# ---------------------------------------------------------------------------
# Per-stream session
# ---------------------------------------------------------------------------
class SessionClosedError(RuntimeError):
    pass


class VisionSession:
    """One player's stream: ring buffer, pipeline, state machine, persistence."""

    def __init__(
        self,
        *,
        session_id: str,
        params: SessionParams,
        loaded: LoadedTemplate,
        pipeline: VisionPipeline,
        config: VisionConfig,
        repository: VisionRepository | None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.session_id = session_id
        self.params = params
        self.scope = params.scope.validate()
        self.scope_key = self.scope.scope_key(params.player_slot)
        self.player_slot = params.player_slot
        self.gamertag = params.gamertag
        self.twitch_login = params.twitch_login.lower()
        self.twitch_user_id = params.twitch_user_id
        self.team_size = max(1, int(params.team_size or 1))
        self.team_role = str(params.team_role or "captain")
        self.team_gamertags: list[str] = []
        for raw in [self.gamertag, *(params.team_gamertags or [])]:
            tag = str(raw or "").strip()
            if tag and tag.lower() not in {item.lower() for item in self.team_gamertags}:
                self.team_gamertags.append(tag)
        self.team_roster: list[dict[str, Any]] = [dict(m) for m in (params.team_roster or []) if isinstance(m, dict)]
        self.team_payment_mode = params.team_payment_mode
        self.team_split = dict(params.team_split) if params.team_split else None
        self.combine_streams = bool(params.combine_streams)
        self.player_user_id: str | None = None
        if params.player_user_id:
            try:
                self.player_user_id = _normalize_uuid(str(params.player_user_id).strip())
            except (ValueError, AttributeError):
                self.player_user_id = None
        self.team_reset_callback: Callable[["VisionSession"], None] | None = None
        self.is_team_session = bool(
            len(self.team_gamertags) > 1
            or self.team_roster
            or self.team_payment_mode
            or self.team_split
            or self.combine_streams
            or self.team_role == "teammate"
        )
        self.team_aggregator: Callable[["VisionSession", dict[str, Any]], dict[str, Any]] | None = None
        self.player_side = params.player_side
        self.auto_capture = bool(params.auto_capture)
        self.session_kind = str(params.session_kind or ("vod" if params.vod_url else "live"))
        self.vod_url = str(params.vod_url) if params.vod_url else None
        self.is_sandbox = bool(self.scope.sandbox_id)
        self.loaded = loaded
        self.profile: VisionProfile = loaded.profile
        self.template_source = loaded.source
        self.pipeline = pipeline
        self.config = config
        self.repository = repository
        self.clock = clock
        self.created_at = float(clock())

        self.state = MatchStateMachine(
            game_id=self.profile.game_id,
            family=self.profile.family,
            gamertag=self.gamertag,
            is_br=self.profile.is_br,
            spectator_freeze_enabled=self.profile.spectator_freeze,
            team_size=self.team_size,
            max_rates=self.profile.max_rates,
            field_ranges=self.profile.field_ranges,
            summary_required=self.profile.summary_required,
            tiebreaker=self.profile.tiebreaker,
            offline_threshold_seconds=config.offline_threshold_seconds,
            rewind_allowance_seconds=config.rewind_seconds,
            voting_window_size=config.voting_window_size,
            voting_required=config.voting_required,
            now=self.created_at,
        )
        self.ring = FrameRingBuffer(
            fps=config.ring_fps,
            retain_seconds=config.ring_seconds,
            jpeg_quality=config.jpeg_quality,
            max_bytes=config.ring_max_bytes,
        )
        self.sampler = AdaptiveSampler(
            config.normal_fps,
            burst_fps=config.ring_fps,
            rewind_seconds=config.rewind_seconds,
        )

        self.frames_ingested = 0
        self.normal_samples = 0
        self.bursts = 0
        self.burst_frames = 0
        self.updates_emitted = 0
        self.summary_updates = 0
        self.signals_raised = 0
        self.offline_events = 0
        self.pipeline_errors = 0
        self.persist_errors = 0
        self.last_frame_at: float | None = None
        self.last_burst_at: float | None = None
        self.last_burst_kind: str | None = None
        self._burst_cooldown_until = 0.0
        self.closed = False
        self.capture_error: str | None = None
        self.capture_complete = False
        self.last_boxes: list[dict[str, Any]] = []
        self.last_frame_size: dict[str, int] = {}
        self.last_flags: dict[str, bool] = {}
        self.last_frame_timestamp: float | None = None
        self.signals: list[dict[str, Any]] = []
        self.recent_updates: deque[dict[str, Any]] = deque(maxlen=50)
        self._capture_thread: StreamlinkCaptureThread | None = None
        # Part 3: Module D/E settlement wiring + evidence locker.
        self.settlement_id: str | None = None
        self.settlement: dict[str, Any] = {}
        self.settlement_profile: dict[str, Any] = settlement_profile_for(self.profile)
        self.round_no = 0
        self._final_result_handled = False
        self._end_screen_reported = False
        self._last_confidences: dict[str, float] = {}
        self._live_stats: dict[str, Any] = {}
        self._live_pushed: dict[str, Any] = {}
        self.last_frame: np.ndarray | None = None
        self.evidence_locker: Any = None
        # Part 5: smart match-start / no-show presence reporting.
        # BR / Kill Race formats use separate lobbies; Custom 1v1 / Sports use same lobby.
        self.format_kind = FORMAT_SEPARATE_LOBBY if bool(getattr(self.profile, "is_br", False)) else FORMAT_SAME_LOBBY
        self.presence = StartPresenceTracker(
            format_kind=self.format_kind,
            game_id=self.profile.game_id,
            now=self.created_at,
        )
        self.presence_reports = 0
        self.last_presence_response: Any = None
        self._presence_started_reported = False
        self._last_presence_state: str | None = None

    # -- capture -----------------------------------------------------------
    def start_capture(self) -> None:
        if self._capture_thread is not None or self.closed:
            return
        self._capture_thread = StreamlinkCaptureThread(
            self, quality=self.config.capture_quality, retry_seconds=self.config.capture_retry_seconds
        )
        self._capture_thread.start()

    def note_capture_error(self, error: str | None) -> None:
        self.capture_error = error

    def raise_signal(
        self,
        signal_type: str,
        detail: str,
        *,
        severity: str = "high",
        source: str = "ai_referee",
        evidence: dict[str, Any] | None = None,
        now: float | None = None,
    ) -> list[dict[str, Any]]:
        """Persist a live anti-cheat signal (never for ephemeral sandbox sessions)."""
        if self.is_sandbox:
            return []
        ts = float(self.clock() if now is None else now)
        event = {
            "type": "anti_cheat_signal",
            "signal_type": signal_type,
            "severity": severity,
            "source": source,
            "detail": detail,
            "evidence": evidence or {},
            "observed_at": ts,
            "observed_at_iso": iso_utc(ts),
        }
        self._flush_events([event], ts)
        return [event]

    def stop(self) -> None:
        if not self.closed and self._last_presence_state not in (None, PRESENCE_IDLE, PRESENCE_OFFLINE):
            try:
                self.report_presence(PRESENCE_OFFLINE)
            except Exception as exc:  # pragma: no cover - presence must never break stop
                logger.debug("Presence OFFLINE report on stop failed for %s: %s", self.session_id, exc)
        self.closed = True
        thread = self._capture_thread
        if thread is not None:
            thread.stop()

    # -- persistence -------------------------------------------------------
    def _repo_ready(self) -> bool:
        if self.is_sandbox:
            return False
        return self.repository is not None and bool(getattr(self.repository, "configured", True))

    def _safe_repo(self, method: str, row: dict[str, Any]) -> None:
        if not self._repo_ready():
            return
        try:
            getattr(self.repository, method)(row)
        except Exception as exc:
            self.persist_errors += 1
            if self.persist_errors <= 3:
                logger.warning("Vision persistence %s failed: %s", method, exc)

    def _safe_call(self, method: str, *args: Any, **kwargs: Any) -> Any:
        if not self._repo_ready():
            return None
        fn = getattr(self.repository, method, None)
        if not callable(fn):
            # Older/fake repositories may not implement newer optional methods.
            return None
        try:
            return fn(*args, **kwargs)
        except Exception as exc:
            self.persist_errors += 1
            if self.persist_errors <= 3:
                logger.warning("Vision persistence %s failed: %s", method, exc)
            return None

    def open_settlement(self) -> dict[str, Any] | None:
        """Register this session with the Part 3 settlement RPC (idempotent).

        Sandbox sessions are ephemeral: no settlement, no escrow, no wallets."""
        if self.is_sandbox or not self._repo_ready():
            return None
        if self.settlement_id:
            return self.settlement
        payload: dict[str, Any] = {
            "match_type": "TOURNAMENT" if self.scope.is_tournament else "H2H",
            **{k: v for k, v in self.scope.columns().items() if v is not None},
            "game_id": self.profile.game_id,
            **self.settlement_profile,
            "player_slot": self.player_slot,
        }
        # Only advertise this session's own player; the other slot is filled from
        # profiles (H2H) or the bracket (TOURNAMENT) by vision_open_settlement.
        suffix = "1" if self.player_slot == "player1" else "2"
        payload[f"player_{suffix}_gamertag"] = self.gamertag or None
        payload[f"twitch_login_{suffix}"] = self.twitch_login or None
        metadata: dict[str, Any] = {
            "session_id": self.session_id,
            "template_source": self.template_source,
            "team_size": self.team_size,
        }
        if self.is_team_session:
            metadata.update(
                {
                    "team_role": self.team_role,
                    "team_gamertags": list(self.team_gamertags),
                    "team_payment_mode": self.team_payment_mode,
                    "team_split": self.team_split,
                    "combine_streams": self.combine_streams,
                    "team_roster": self.team_roster_payload(),
                }
            )
        payload["metadata"] = metadata
        result = self._safe_call("open_settlement", payload)
        if isinstance(result, dict) and result.get("settlement_id"):
            self.settlement = dict(result)
            self.settlement_id = str(result["settlement_id"])
            self.round_no = int(result.get("round_no") or 0)
            for key in ("primary_metric", "primary_label", "tie_breaker_kind"):
                if result.get(key):
                    self.settlement_profile[key] = result[key]
        return self.settlement or None

    def team_roster_payload(self) -> dict[str, Any]:
        """Roster rows for this side, or the full roster when explicitly provided."""
        if self.team_roster and any(str(m.get("team_side") or "").lower() in {"a", "player1", "b", "player2"} for m in self.team_roster):
            grouped: dict[str, list[dict[str, Any]]] = {}
            for member in self.team_roster:
                raw_side = str(member.get("team_side") or self.player_slot).lower()
                side = self.player_slot if raw_side in {"a", "1", "player1"} else "player2" if raw_side in {"b", "2", "player2"} else self.player_slot
                grouped.setdefault(side, []).append(dict(member))
            return grouped
        members: list[dict[str, Any]] = []
        if self.team_roster:
            for index, member in enumerate(self.team_roster):
                entry = dict(member)
                entry.setdefault("role", "captain" if index == 0 else "teammate")
                raw_uid = str(entry.get("user_id") or "").strip()
                valid_uid = False
                if raw_uid:
                    try:
                        valid_uid = bool(_normalize_uuid(raw_uid))
                    except (ValueError, AttributeError):
                        valid_uid = False
                if not valid_uid:
                    # Never store a Twitch numeric user id as the profile UUID.
                    entry["user_id"] = self.player_user_id if index == 0 else None
                entry.setdefault("gamertag", self.team_gamertags[index] if index < len(self.team_gamertags) else self.gamertag)
                entry.setdefault("twitch_login", self.twitch_login if index == 0 else None)
                members.append(entry)
        else:
            for index, tag in enumerate(self.team_gamertags):
                members.append(
                    {
                        "role": "captain" if index == 0 else "teammate",
                        "gamertag": tag,
                        "twitch_login": self.twitch_login if index == 0 else None,
                        "username": None,
                        "user_id": None,
                    }
                )
        return {self.player_slot: members}

    # -- Part 5: match-start presence (no-show timer / host stall) ---------
    def presence_scope(self) -> dict[str, Any]:
        """Scope columns for vision_report_match_presence (no sandbox writes)."""
        scope: dict[str, Any] = {}
        if self.scope.h2h_match_id:
            scope["h2h_match_id"] = str(self.scope.h2h_match_id)
        elif self.scope.tournament_id and self.scope.tournament_match_id:
            scope["tournament_id"] = str(self.scope.tournament_id)
            scope["tournament_match_id"] = str(self.scope.tournament_match_id)
        return scope

    def report_presence(
        self,
        state: str,
        *,
        live_correct_game: bool | None = None,
        now: float | None = None,
        format_kind: str | None = None,
    ) -> dict[str, Any]:
        """Report this player's start presence to the SQL no-show/host-stall timer."""
        normalized = str(state or "").strip().upper()
        if normalized not in PRESENCE_STATES:
            raise ValueError(f"invalid presence state: {state!r}")
        ts = float(self.clock() if now is None else now)
        kind = format_kind or self.format_kind
        if kind in (FORMAT_SEPARATE_LOBBY, FORMAT_SAME_LOBBY):
            self.format_kind = kind
            self.presence.format_kind = kind
        scope = self.presence_scope()
        if not scope:
            return {"sandbox": True, "ignored": True, "state": normalized}
        payload: dict[str, Any] = {
            **scope,
            "player_slot": self.player_slot,
            "state": normalized,
            "game_id": self.profile.game_id,
            "format_kind": self.format_kind,
            "now": iso_utc(ts),
        }
        if live_correct_game is not None:
            payload["live_correct_game"] = bool(live_correct_game)
        elif normalized == PRESENCE_LIVE_WRONG_GAME:
            payload["live_correct_game"] = False
        try:
            local = self.presence.report(
                self.player_slot,
                normalized,
                now=ts,
                live_correct_game=live_correct_game,
            )
        except ValueError:
            local = self.presence.snapshot(ts)
        self._last_presence_state = normalized
        self.presence_reports += 1
        result = self._safe_call("report_match_presence", payload)
        self.last_presence_response = result
        return {
            "session_id": self.session_id,
            "reported": normalized,
            "format_kind": self.format_kind,
            "player_slot": self.player_slot,
            "payload": payload,
            "response": result,
            "local": local,
        }

    def report_initial_presence(self) -> dict[str, Any] | None:
        """Create the start watch as IDLE; real frame/offline signals move it.

        A watcher session alone does not prove the player reached the game lobby
        or entered LIVE_MATCH.  Using IDLE avoids cancelling the no-show timer
        when two sessions exist and one player is still idle in the main menu.
        """
        if self.is_sandbox or not self._repo_ready():
            return None
        try:
            return self.report_presence(PRESENCE_IDLE)
        except Exception as exc:  # pragma: no cover - presence must never break a session
            logger.warning("Initial presence report failed for %s: %s", self.session_id, exc)
            return None

    def _push_live_watch(self, event: Mapping[str, Any], now: float) -> None:
        """Forward live OCR stat changes to the public /watch projection."""
        if not self.settlement_id or not self._repo_ready():
            return
        scope_name = str(event.get("scope") or "live")
        field = str(event.get("field") or "")
        value = event.get("value")
        is_number = isinstance(value, (int, float)) and not isinstance(value, bool)
        if scope_name == "live" and is_number:
            self._live_stats[field] = value
        metric = str(self.settlement_profile.get("primary_metric") or "kills")
        if scope_name not in {"live", "scoreboard"}:
            return
        primary_value = value if (field == metric and is_number) else self._live_stats.get(metric)
        if primary_value is None:
            return
        secondary = {
            k: v for k, v in self._live_stats.items()
            if k not in {metric, field} and isinstance(v, (int, float)) and not isinstance(v, bool)
        }
        if field != metric and is_number:
            secondary[field] = value
        push_key = (primary_value, tuple(sorted(secondary.items())))
        if self._live_pushed.get(metric) == push_key:
            return
        self._live_pushed[metric] = push_key
        confidence = self._last_confidences.get(metric)
        event_at = event.get("at")
        latency = max(0.0, float(now) - float(event_at)) if isinstance(event_at, (int, float)) else 0.0
        result = self._safe_call(
            "sync_watch_live",
            self.settlement_id,
            self.player_slot,
            primary=float(primary_value),
            secondary=secondary,
            confidence=confidence,
            latency=round(latency, 2),
            is_live=True,
        )
        if isinstance(result, dict) and result.get("status"):
            self.settlement["status"] = result["status"]

    def _report_end_screen(self, reason: str, now: float) -> None:
        """Tell the backend the end-of-match screen was detected (starts Timer #2)."""
        if self._end_screen_reported or not self.settlement_id or not self._repo_ready():
            return
        opener = getattr(self.repository, "open_blind_submission", None)
        if not callable(opener):
            return
        try:
            response = opener(self.settlement_id, self.player_slot, reason)
        except Exception as exc:
            logger.warning("Open blind submission failed: %s", exc)
            return
        self._end_screen_reported = True
        if isinstance(response, dict):
            self.settlement.update(response)

    def _handle_final_result(self, event: Mapping[str, Any], now: float) -> dict[str, Any] | None:
        """Finalize this player's AI reading and capture the Evidence Locker bundle."""
        if self._final_result_handled:
            return None
        self._final_result_handled = True
        final = event.get("final_result") if isinstance(event.get("final_result"), Mapping) else {}
        stats = dict(final.get("stats") or {})
        live_stats = final.get("live_stats") if isinstance(final.get("live_stats"), Mapping) else {}

        def _num(key: str) -> float | None:
            raw = stats.get(key)
            if raw is None:
                raw = live_stats.get(key)
            if raw is None or isinstance(raw, bool):
                return None
            try:
                return float(raw)
            except (TypeError, ValueError):
                return None

        response: Any = None
        if self.settlement_id and self._repo_ready():
            metric = str(self.settlement_profile.get("primary_metric") or "kills")
            primary = _num(metric)
            if primary is None:
                for fallback in ("kills", "score", "points"):
                    primary = _num(fallback)
                    if primary is not None:
                        break
            damage = _num("damage")
            if damage is None:
                damage = _num("total_damage")
            if damage is None:
                damage = _num("total_damage_dealt")
            confidence = self._last_confidences.get(metric)
            if confidence is None:
                for key in (metric, "kills", "points", "score"):
                    if key in self._last_confidences:
                        confidence = self._last_confidences[key]
                        break
            damage_confidence = self._last_confidences.get("damage")
            if damage_confidence is None and damage is not None:
                for key in ("damage", "total_damage", "total_damage_dealt"):
                    if key in self._last_confidences:
                        damage_confidence = self._last_confidences[key]
                        break
                if damage_confidence is None:
                    damage_confidence = confidence
            final_stats = dict(stats)
            if self.is_team_session:
                final_stats["team"] = {
                    "size": self.team_size,
                    "gamertags": list(self.team_gamertags),
                    "role": self.team_role,
                    "combine_streams": self.combine_streams,
                    "members": [dict(m) for m in self.team_roster],
                }
            if self.is_team_session and self.combine_streams and self.team_aggregator is not None:
                combined = self.team_aggregator(
                    self,
                    {
                        "primary": primary,
                        "damage": damage,
                        "confidence": confidence,
                        "damage_confidence": damage_confidence,
                        "stats": dict(stats),
                        "gamertag": self.gamertag,
                        "twitch_login": self.twitch_login,
                    },
                )
                if combined and combined.get("waiting"):
                    # Separate-lobby squad: wait for every registered teammate stream
                    # before finalizing this side with the summed team total.
                    logger.info(
                        "Team side %s waiting for squad streams: %s",
                        self.player_slot, combined.get("missing_gamertags"),
                    )
                    return None
                if combined:
                    primary = combined.get("primary", primary)
                    damage = combined.get("damage", damage)
                    if combined.get("confidence") is not None:
                        confidence = combined.get("confidence")
                    if combined.get("damage_confidence") is not None:
                        damage_confidence = combined.get("damage_confidence")
                    final_stats = dict(combined.get("stats") or final_stats)
                    final_stats["team"] = {
                        "size": self.team_size,
                        "gamertags": list(self.team_gamertags),
                        "role": self.team_role,
                        "combine_streams": True,
                        "members": [dict(m) for m in self.team_roster],
                        "combined_streams": combined.get("members", []),
                    }
            response = self._safe_call(
                "finalize_player",
                self.settlement_id,
                self.player_slot,
                primary=primary,
                damage=damage,
                confidence=confidence,
                damage_confidence=damage_confidence,
                stats=final_stats,
            )
            if isinstance(response, dict):
                self.settlement.update(response)
        if self.evidence_locker is not None:
            try:
                self.evidence_locker.capture_end_of_match(self, now, self.repository, final_result=dict(final))
            except Exception as exc:  # evidence must never break settlement
                logger.warning("Evidence locker capture failed: %s", exc)
        return response

    def rearm_for_replay(self, now: float) -> dict[str, Any] | None:
        """Re-arm this session for a sports OVERTIME_REPLAY game."""
        self._final_result_handled = False
        self._end_screen_reported = False
        if callable(self.team_reset_callback):
            self.team_reset_callback(self)
        self._last_confidences = {}
        self._live_stats = {}
        self._live_pushed = {}
        self.last_burst_at = None
        self.last_burst_kind = None
        self._burst_cooldown_until = 0.0
        if self.settlement.get("round_no") is not None:
            self.round_no = int(self.settlement.get("round_no") or 0)
        self.state = MatchStateMachine(
            game_id=self.profile.game_id,
            family=self.profile.family,
            gamertag=self.gamertag,
            is_br=self.profile.is_br,
            spectator_freeze_enabled=self.profile.spectator_freeze,
            team_size=self.team_size,
            max_rates=self.profile.max_rates,
            field_ranges=self.profile.field_ranges,
            summary_required=self.profile.summary_required,
            tiebreaker=self.profile.tiebreaker,
            offline_threshold_seconds=self.config.offline_threshold_seconds,
            rewind_allowance_seconds=self.config.rewind_seconds,
            voting_window_size=self.config.voting_window_size,
            voting_required=self.config.voting_required,
            now=float(now),
        )
        response = None
        if self.settlement_id:
            response = self._safe_call(
                "mark_replay_armed", self.settlement_id, "Replay game armed: AI Twitch Watcher + Stream Markers re-armed"
            )
            if isinstance(response, dict):
                self.settlement.update(response)
        return response

    def _telemetry_row(self, event: Mapping[str, Any], now: float) -> dict[str, Any]:
        scope_name = str(event.get("scope") or "live")
        field_name = str(event.get("field") or "")
        value = event.get("value")
        started = self.state.active_started_at if self.state.active_started_at is not None else self.created_at
        return {
            **self.scope.columns(),
            "player_slot": self.player_slot,
            "kind": "ocr" if scope_name == "live" else "scoreboard",
            "source": "hud_ocr" if scope_name == "live" else "ai_referee",
            "twitch_login": self.twitch_login,
            "clock_seconds": round(max(0.0, float(now) - float(started)), 2),
            "recorded_at": event.get("at_iso") or iso_utc(now),
            "passed": True,
            "detail": f"{field_name}={value}",
            "payload": {
                "game_id": self.profile.game_id,
                "gamertag": self.gamertag,
                "scope": scope_name,
                "field": field_name,
                "value": value,
                "previous": event.get("previous"),
                "template_source": self.template_source,
            },
        }

    def _signal_row(self, event: Mapping[str, Any]) -> dict[str, Any]:
        return {
            **self.scope.columns(),
            "player_slot": self.player_slot,
            "signal_type": event.get("signal_type"),
            "severity": event.get("severity") or "medium",
            "status": "open",
            "source": event.get("source") or "ai_referee",
            "detail": event.get("detail") or "",
            "evidence": event.get("evidence") or {},
            "observed_at": event.get("observed_at_iso") or iso_utc(event.get("observed_at")),
        }

    def _state_row(self, now: float) -> dict[str, Any]:
        snap = self.state.snapshot()
        return {
            **self.scope.columns(),
            "scope_key": self.scope_key,
            "player_slot": self.player_slot,
            "game_id": self.profile.game_id,
            "twitch_login": self.twitch_login,
            "game_state": snap["game_state"],
            "review_state": snap["review_state"],
            "early_forfeit": snap["early_forfeit"],
            "spectator_frozen": snap["spectator_frozen"],
            "stats": snap["stats"],
            "final_result": snap["final_result"],
            "stream_offline_since": snap["offline_since"],
            "offline_seconds": snap["offline_seconds"],
            "last_frame_at": iso_utc(self.last_frame_at if self.last_frame_at is not None else now),
            "metadata": {
                "session_id": self.session_id,
                "twitch_user_id": self.twitch_user_id,
                "template_source": self.template_source,
                "team_size": self.team_size,
                "player_side": self.player_side,
            },
        }

    def _persist_state(self, now: float) -> None:
        self._safe_repo("upsert_integrity_state", self._state_row(now))

    def _flush_events(self, events: Sequence[dict[str, Any]], now: float, *, persist_state: bool = False) -> None:
        dirty = bool(persist_state)
        for event in events:
            kind = event.get("type")
            if kind == "score_update":
                self.updates_emitted += 1
                if event.get("scope") == "summary":
                    self.summary_updates += 1
                compact = {k: v for k, v in event.items()}
                self.recent_updates.append(compact)
                self._safe_repo("insert_telemetry", self._telemetry_row(event, now))
                self._push_live_watch(event, now)
                dirty = True
            elif kind == "anti_cheat_signal":
                self.signals_raised += 1
                self.signals.append(dict(event))
                self._safe_repo("insert_signal", self._signal_row(event))
                dirty = True
            elif kind == "final_result":
                self._handle_final_result(event, now)
                dirty = True
            elif kind == "state_change":
                if event.get("to") == "END_SCREEN":
                    # Exact second the Victory / Defeat / Squad Summary screen is
                    # detected: stop gameplay tracking and open the 10:00 blind
                    # submission window without waiting for summary confirmation.
                    self._report_end_screen(str(event.get("reason") or "end_of_match_screen"), now)
                dirty = True
            elif kind in {"spectator_freeze", "review_state_change", "warmup_reset"}:
                dirty = True
        if dirty:
            self._persist_state(now)

    # -- frame processing --------------------------------------------------
    def _process_analysis(self, analysis: FrameAnalysis, now: float) -> list[dict[str, Any]]:
        events: list[dict[str, Any]] = []
        events.extend(self.state.apply_signals(analysis.flags or {}, now, outcome=analysis.outcome))
        for field_name, value in (analysis.live or {}).items():
            events.extend(self.state.observe_live(field_name, value, now))
        for field_name, value in (analysis.scoreboard or {}).items():
            events.extend(self.state.observe_live(field_name, value, now))
        for field_name, value in (analysis.summary or {}).items():
            events.extend(self.state.observe_summary(field_name, value, now))
        for field_name, conf in (getattr(analysis, "confidences", None) or {}).items():
            if isinstance(conf, (int, float)) and not isinstance(conf, bool):
                self._last_confidences[str(field_name)] = float(conf)
        boxes = getattr(analysis, "boxes", None)
        if boxes:
            self.last_boxes = [dict(box) for box in boxes]
        size = getattr(analysis, "frame_size", None)
        if isinstance(size, Mapping) and size:
            self.last_frame_size = {"width": int(size.get("width") or 0), "height": int(size.get("height") or 0)}
        flags = analysis.flags or {}
        self.last_flags = dict(flags)
        # Part 5: report ACTIVE once on the first gameplay / plane-infil / spectating frame.
        if not self._presence_started_reported and self.state.game_state in ("PLANE_INFIL", "ACTIVE", "SPECTATING"):
            self._presence_started_reported = True
            try:
                self.report_presence(PRESENCE_ACTIVE, live_correct_game=True, now=now)
            except Exception as exc:  # pragma: no cover - presence must never break analysis
                logger.debug("Presence ACTIVE report failed for %s: %s", self.session_id, exc)
        elif not self._presence_started_reported:
            # Same-lobby formats: lobby/warmup screens mean IN_LOBBY; main menu is IDLE.
            # Separate-lobby Kill Races stay IDLE until real match gameplay (ACTIVE).
            desired: str | None = None
            if flags.get("main_menu"):
                desired = PRESENCE_IDLE
            elif flags.get("lobby") or flags.get("warmup"):
                desired = PRESENCE_IN_LOBBY if self.format_kind == FORMAT_SAME_LOBBY else PRESENCE_IDLE
            if desired is not None and desired != self._last_presence_state:
                try:
                    self.report_presence(desired, now=now)
                except Exception as exc:  # pragma: no cover - presence must never break analysis
                    logger.debug("Presence %s report failed for %s: %s", desired, self.session_id, exc)
        return events

    def _run_burst(
        self, now: float, kind: str, *, preset_flags: dict[str, bool] | None = None
    ) -> list[dict[str, Any]]:
        self.bursts += 1
        self.last_burst_at = now
        self.last_burst_kind = kind
        start, end = self.sampler.rewind_window(now)
        frames = self.ring.frames_between(start, end, fps=self.sampler.burst_fps)
        self.burst_frames += len(frames)
        events: list[dict[str, Any]] = []
        for ts, frame in frames:
            try:
                # Archived frames only need the scoreboard / summary table OCR.
                # Banner OCR is skipped and the trigger frame's flags are reused.
                analysis = self.pipeline.analyze(
                    frame,
                    mode="burst",
                    burst_kind=kind,
                    timestamp=ts,
                    read_banners=False,
                    preset_flags=preset_flags,
                )
            except Exception as exc:
                self.pipeline_errors += 1
                if self.pipeline_errors <= 3:
                    logger.warning("Burst pipeline error (%s): %s", kind, exc)
                continue
            events.extend(self._process_analysis(analysis, ts))
        if kind == "end" and self.state.game_state == "END_SCREEN":
            events.extend(self.state.finalize(now))
        self._burst_cooldown_until = now + max(0.0, float(self.config.burst_cooldown_seconds))
        return events

    def ingest_frame(self, frame: np.ndarray, timestamp: float | None = None) -> list[dict[str, Any]]:
        """Feed one captured frame.  Runs the sampler and (when triggered) a 60 FPS burst."""
        if self.closed:
            raise SessionClosedError("Session is closed")
        now = float(self.clock() if timestamp is None else timestamp)
        self.frames_ingested += 1
        self.last_frame_at = now
        self.last_frame_timestamp = now
        self.last_frame = frame
        self.ring.append(frame, now)
        events: list[dict[str, Any]] = []
        if self.sampler.should_sample(now):
            self.normal_samples += 1
            try:
                analysis = self.pipeline.analyze(frame, mode="normal", timestamp=now)
            except Exception as exc:
                self.pipeline_errors += 1
                if self.pipeline_errors <= 3:
                    logger.warning("Normal pipeline error: %s", exc)
                analysis = None
            if analysis is not None:
                events.extend(self._process_analysis(analysis, now))
                can_burst = (
                    analysis.trigger_burst
                    and analysis.trigger_kind is not None
                    and now >= self._burst_cooldown_until
                    and self.state.game_state not in {"FINAL", "EARLY_FORFEIT"}
                )
                if can_burst:
                    events.extend(self._run_burst(now, analysis.trigger_kind, preset_flags=dict(analysis.flags)))
        self._flush_events(events, now)
        return events

    # -- Twitch EventSub ---------------------------------------------------
    def handle_stream_offline(self, now: float, *, occurred_at: float | None = None) -> list[dict[str, Any]]:
        self.offline_events += 1
        self.state.handle_stream_offline(now, occurred_at=occurred_at)
        self._persist_state(now)
        if self._last_presence_state != PRESENCE_OFFLINE:
            try:
                self.report_presence(PRESENCE_OFFLINE, now=now)
            except Exception as exc:  # pragma: no cover - presence must never break EventSub
                logger.debug("Presence OFFLINE report failed for %s: %s", self.session_id, exc)
        return []

    def handle_stream_online(self, now: float, *, occurred_at: float | None = None) -> list[dict[str, Any]]:
        events = self.state.handle_stream_online(now, occurred_at=occurred_at)
        self._flush_events(events, now, persist_state=True)
        if self._last_presence_state == PRESENCE_OFFLINE:
            try:
                self.report_presence(PRESENCE_IDLE, now=now)
            except Exception as exc:  # pragma: no cover - presence must never break EventSub
                logger.debug("Presence IDLE report failed for %s: %s", self.session_id, exc)
        return events

    def check_disconnect(self, now: float) -> list[dict[str, Any]]:
        events = self.state.check_disconnect(now)
        if events:
            self._flush_events(events, now, persist_state=True)
        return events

    # -- snapshot ----------------------------------------------------------
    def snapshot(self) -> dict[str, Any]:
        state = self.state.snapshot()
        thread = self._capture_thread
        return {
            "session_id": self.session_id,
            "game_id": self.profile.game_id,
            "game_label": self.profile.game_label,
            "family": self.profile.family,
            "template_source": self.template_source,
            "scope": self.scope.as_dict(),
            "scope_key": self.scope_key,
            "player_slot": self.player_slot,
            "gamertag": self.gamertag,
            "twitch_login": self.twitch_login,
            "team_size": self.team_size,
            "team_role": self.team_role,
            "team_gamertags": list(self.team_gamertags),
            "team_payment_mode": self.team_payment_mode,
            "team_split": dict(self.team_split) if self.team_split else None,
            "combine_streams": self.combine_streams,
            "player_side": self.player_side,
            "game_state": state["game_state"],
            "review_state": state["review_state"],
            "stats": state["stats"],
            "final_result": state["final_result"],
            "tiebreaker": state["tiebreaker"],
            "settlement_id": self.settlement_id,
            "settlement_status": self.settlement.get("status"),
            "round_no": self.round_no,
            "offline_since": state["offline_since"],
            "state": state,
            "counters": {
                "frames_ingested": self.frames_ingested,
                "normal_samples": self.normal_samples,
                "bursts": self.bursts,
                "burst_frames": self.burst_frames,
                "updates_emitted": self.updates_emitted,
                "summary_updates": self.summary_updates,
                "signals_raised": self.signals_raised,
                "offline_events": self.offline_events,
                "pipeline_errors": self.pipeline_errors,
                "persist_errors": self.persist_errors,
            },
            "signals": [dict(signal) for signal in self.signals],
            "recent_updates": [dict(update) for update in self.recent_updates],
            "capture": {
                "auto": self.auto_capture,
                "running": bool(thread is not None and thread.is_alive()),
                "error": self.capture_error,
                "complete": self.capture_complete,
                "mode": "vod" if self.vod_url else "live",
                "sandbox": self.is_sandbox,
                "vod_url": self.vod_url,
            },
            "sandbox": self.is_sandbox,
            "sandbox_id": self.scope.sandbox_id,
            "last_boxes": [dict(box) for box in self.last_boxes],
            "last_confidences": {str(k): float(v) for k, v in self._last_confidences.items()},
            "last_frame_size": dict(self.last_frame_size),
            "integrity": {
                "game_state": state["game_state"],
                "review_state": state["review_state"],
                "offline_since": state["offline_since"],
                "offline_seconds": state.get("offline_seconds", 0.0),
                "early_forfeit": state.get("early_forfeit", False),
                "spectator_frozen": state.get("spectator_frozen", False),
                "flags": dict(self.last_flags),
                "frames_ingested": self.frames_ingested,
                "pipeline_errors": self.pipeline_errors,
                "stream_connected": bool(self.last_frame_at is not None and self.capture_error is None),
            },
            "closed": self.closed,
            "created_at": self.created_at,
            "format_kind": self.format_kind,
            "presence": self.presence.snapshot(),
            "presence_reports": self.presence_reports,
        }

    def frame_snapshot(self) -> dict[str, Any]:
        """Latest frame as a JPEG data URL plus OCR boxes and live integrity data."""
        snap = self.snapshot()
        payload: dict[str, Any] = {
            "session_id": self.session_id,
            "has_frame": False,
            "image_data_url": None,
            "frame_at": self.last_frame_at,
            "width": self.last_frame_size.get("width") or 0,
            "height": self.last_frame_size.get("height") or 0,
            "boxes": snap["last_boxes"],
            "confidences": snap["last_confidences"],
            "stats": snap["stats"],
            "final_result": snap["final_result"],
            "game_state": snap["game_state"],
            "review_state": snap["review_state"],
            "integrity": snap["integrity"],
            "capture": snap["capture"],
            "sandbox": snap["sandbox"],
        }
        frame = self.last_frame
        if frame is not None and getattr(frame, "size", 0) > 0:
            try:
                height, width = frame.shape[:2]
                ok, encoded = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), 82])
                if ok:
                    data = base64.b64encode(encoded.tobytes()).decode("ascii")
                    payload["has_frame"] = True
                    payload["image_data_url"] = f"data:image/jpeg;base64,{data}"
                    payload["width"] = int(width)
                    payload["height"] = int(height)
            except Exception as exc:  # pragma: no cover - image encoding guard
                logger.debug("Frame JPEG encode failed for %s: %s", self.session_id, exc)
        return payload


# ---------------------------------------------------------------------------
# Hub: sessions, EventSub routing, watchdog tasks
# ---------------------------------------------------------------------------
class VisionWorkerHub:
    """Owns vision sessions and routes Twitch EventSub + frame events."""

    def __init__(
        self,
        *,
        config: VisionConfig | None = None,
        template_loader: TemplateLoader | None = None,
        repository: VisionRepository | None = None,
        detector: Any = None,
        ocr_factory: Callable[[], VisionOcrEngine] | None = None,
        clock: Callable[[], float] = time.time,
        evidence_locker: Any = None,
    ) -> None:
        self.config = config or VisionConfig.from_env()
        self.repository: VisionRepository = repository if repository is not None else self._default_repository()
        self.evidence_locker = evidence_locker if evidence_locker is not None else self._default_evidence_locker()
        repo_for_loader = self.repository if getattr(self.repository, "configured", False) else None
        self.template_loader = template_loader or TemplateLoader(repository=repo_for_loader)
        if detector is None and self.config.yolo_model:
            try:
                detector = YoloV8Detector(
                    str(self.config.yolo_model),
                    confidence=float(self.config.yolo_confidence),
                    gpu=self.config.yolo_gpu,
                )
            except Exception as exc:  # pragma: no cover - bad configuration
                logger.warning("YOLOv8 detector not created (%s); using template boxes.", exc)
                detector = None
        self.detector = detector
        self.ocr_factory = ocr_factory or (
            lambda: PaddleVisionOcr(languages=self.config.ocr_languages, gpu=self.config.ocr_gpu)
        )
        self.clock = clock
        self.sessions: dict[str, VisionSession] = {}
        self._lock = threading.Lock()
        self._ocr: VisionOcrEngine | None = None
        self._watchdog_tasks: set[asyncio.Task[Any]] = set()
        self._event_ids: deque[str] = deque(maxlen=512)
        self._event_id_set: set[str] = set()
        # Separate-lobby squad streams: per (scope, side) totals keyed by gamertag.
        self._team_stream_results: dict[tuple[str, str], dict[str, dict[str, Any]]] = {}

    def _reset_team_stream_results(self, session: VisionSession) -> None:
        """Clear separate-lobby stream totals for a new overtime/replay round."""
        key = (self.scope_base_key(session), session.player_slot)
        with self._lock:
            self._team_stream_results.pop(key, None)

    def _combine_team_stream_result(self, session: VisionSession, local: dict[str, Any]) -> dict[str, Any]:
        """Sum individual teammate stream readings for one team side (separate lobbies)."""
        base_key = self.scope_base_key(session)
        key = (base_key, session.player_slot)
        tag_key = str(local.get("gamertag") or session.gamertag).strip().lower()
        with self._lock:
            bucket = self._team_stream_results.setdefault(key, {})
            bucket[tag_key] = dict(local)
            entries = list(bucket.values())
        expected = [str(tag).strip().lower() for tag in session.team_gamertags if str(tag).strip()]
        missing = [tag for tag in expected if tag not in bucket]
        if expected and missing:
            return {
                "waiting": True,
                "missing_gamertags": missing,
                "members": [
                    {"gamertag": entry.get("gamertag"), "twitch_login": entry.get("twitch_login")}
                    for entry in entries
                ],
            }
        def _num(value: Any) -> float | None:
            if value is None or isinstance(value, bool):
                return None
            try:
                return float(value)
            except (TypeError, ValueError):
                return None
        primary_total = 0.0
        primary_found = False
        damage_total = 0.0
        damage_found = False
        sum_fields = ("kills", "damage", "total_damage", "total_damage_dealt", "assists", "score", "points")
        stats: dict[str, Any] = {}
        confidences: list[float] = []
        damage_confidences: list[float] = []
        for entry in entries:
            p = _num(entry.get("primary"))
            if p is not None:
                primary_total += p
                primary_found = True
            d = _num(entry.get("damage"))
            if d is not None:
                damage_total += d
                damage_found = True
            for field_name in sum_fields:
                v = _num((entry.get("stats") or {}).get(field_name))
                if v is not None:
                    stats[field_name] = stats.get(field_name, 0) + v
            c = _num(entry.get("confidence"))
            if c is not None:
                confidences.append(c)
            dc = _num(entry.get("damage_confidence"))
            if dc is not None:
                damage_confidences.append(dc)
        for field_name in ("primary", "damage"):
            if field_name in stats:
                stats[field_name] = int(stats[field_name]) if float(stats[field_name]).is_integer() else stats[field_name]
        return {
            "primary": (int(primary_total) if primary_found and primary_total.is_integer() else primary_total) if primary_found else None,
            "damage": (int(damage_total) if damage_found and damage_total.is_integer() else damage_total) if damage_found else None,
            "confidence": min(confidences) if confidences else session._last_confidences.get("kills"),
            "damage_confidence": min(damage_confidences) if damage_confidences else (min(confidences) if confidences else None),
            "stats": stats,
            "members": [
                {"gamertag": entry.get("gamertag"), "twitch_login": entry.get("twitch_login"), "primary": entry.get("primary"), "damage": entry.get("damage")}
                for entry in entries
            ],
        }

    @staticmethod
    def scope_base_key(session: VisionSession) -> str:
        scope = session.scope
        if scope.sandbox_id:
            return f"sandbox:{scope.sandbox_id}"
        if scope.h2h_match_id:
            return f"h2h:{scope.h2h_match_id}"
        return f"tour:{scope.tournament_id}:{scope.tournament_match_id}"

    def _default_repository(self) -> VisionRepository:
        if self.config.supabase_url and self.config.supabase_service_role_key:
            try:
                return SupabaseVisionRepository(
                    self.config.supabase_url,
                    self.config.supabase_service_role_key,
                    timeout=self.config.http_timeout_seconds,
                )
            except Exception as exc:  # pragma: no cover - misconfiguration
                logger.warning("Supabase vision repository not configured: %s", exc)
        return NullVisionRepository()

    def _default_evidence_locker(self) -> Any:
        if self.config.supabase_url and self.config.supabase_service_role_key:
            try:
                return EvidenceLocker(
                    supabase_url=self.config.supabase_url,
                    service_role_key=self.config.supabase_service_role_key,
                    config=EvidenceConfig.from_env(
                        bucket=self.config.evidence_bucket,
                        purge_days=self.config.evidence_purge_days,
                        clip_seconds=self.config.evidence_clip_seconds,
                    ),
                )
            except Exception as exc:  # pragma: no cover - misconfiguration
                logger.warning("Evidence locker not configured: %s", exc)
        return None

    def _get_ocr(self) -> VisionOcrEngine:
        with self._lock:
            if self._ocr is None:
                self._ocr = self.ocr_factory()
            return self._ocr

    # -- sessions ----------------------------------------------------------
    def create_session(self, params: SessionParams) -> VisionSession:
        params.scope.validate()
        params.game_id = canonical_game_id(params.game_id)
        params.twitch_login = str(params.twitch_login or "").strip().lstrip("@").lower()
        loaded = self.template_loader.load(params.game_id)
        ocr = self._get_ocr()
        pipeline = VisionPipeline(
            loaded.profile,
            ocr,
            self.detector,
            gamertag=params.gamertag,
            team_gamertags=params.team_gamertags,
            player_side=params.player_side,
        )
        session_id = f"vs_{uuid.uuid4().hex[:12]}"
        session = VisionSession(
            session_id=session_id,
            params=params,
            loaded=loaded,
            pipeline=pipeline,
            config=self.config,
            repository=self.repository,
            clock=self.clock,
        )
        session.evidence_locker = self.evidence_locker
        session.team_aggregator = self._combine_team_stream_result
        session.team_reset_callback = self._reset_team_stream_results
        session.open_settlement()
        # Part 5: create the start watch as IDLE until real frame/offline signals arrive.
        session.report_initial_presence()
        with self._lock:
            self.sessions[session_id] = session
        if params.auto_capture:
            try:
                session.start_capture()
            except Exception as exc:  # pragma: no cover - depends on Streamlink
                session.note_capture_error(f"Could not start Streamlink capture: {exc}")
        return session

    def get_session(self, session_id: str) -> VisionSession | None:
        with self._lock:
            return self.sessions.get(session_id)

    def list_sessions(self) -> list[dict[str, Any]]:
        with self._lock:
            sessions = list(self.sessions.values())
        return [session.snapshot() for session in sessions]

    def stop_session(self, session_id: str, *, force_finalize: bool = False) -> dict[str, Any] | None:
        session = self.get_session(session_id)
        if session is None:
            return None
        events: list[dict[str, Any]] = []
        if force_finalize and session.state.game_state == "END_SCREEN":
            events = session.state.finalize(float(self.clock()), force=True)
            session._flush_events(events, float(self.clock()), persist_state=True)
        snapshot = session.snapshot()
        session.stop()
        snapshot = session.snapshot()
        with self._lock:
            self.sessions.pop(session_id, None)
        return {"session": snapshot, "events": events}

    def ingest_frame(self, session_id: str, frame: np.ndarray, timestamp: float | None = None) -> dict[str, Any]:
        session = self.get_session(session_id)
        if session is None:
            raise KeyError(session_id)
        events = session.ingest_frame(frame, timestamp)
        return {"session": session.snapshot(), "events": events}

    # -- Part 5: match-start presence reporting + timer sweep --------------
    def report_start_presence(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Forward a raw presence report (no session_id) to vision_report_match_presence."""
        clean = {k: v for k, v in payload.items() if k != "session_id" and v is not None}
        if not getattr(self.repository, "configured", False):
            return {"configured": False, "ignored": True, "payload": clean}
        reporter = getattr(self.repository, "report_match_presence", None)
        if not callable(reporter):
            return {"configured": False, "ignored": True, "payload": clean}
        try:
            result = reporter(clean)
        except Exception as exc:
            logger.warning("report_match_presence failed: %s", exc)
            return {"configured": True, "error": str(exc), "payload": clean}
        return {"configured": True, "payload": clean, "response": result}

    def evaluate_start_watches(self, now_iso: str | None = None) -> dict[str, Any]:
        """Sweep due no-show / host-stall watches (also runs in the 30 s loop)."""
        if not getattr(self.repository, "configured", False):
            return {"processed": 0, "configured": False}
        evaluator = getattr(self.repository, "evaluate_start_watches", None)
        if not callable(evaluator):
            return {"processed": 0, "configured": False}
        try:
            result = evaluator(now_iso)
        except Exception as exc:
            logger.warning("evaluate_start_watches failed: %s", exc)
            return {"processed": 0, "error": str(exc)}
        return result if isinstance(result, dict) else {"result": result}

    # -- Part 3 maintenance: timeout sweep, replay re-arm, evidence purge ---
    def expire_settlements(self) -> dict[str, Any]:
        """Rule 3: auto-settle blind windows whose 10-minute deadline passed."""
        if not getattr(self.repository, "configured", False):
            return {"processed": 0, "configured": False}
        try:
            result = self.repository.expire_blind_settlements()
        except Exception as exc:
            logger.warning("expire_blind_settlements failed: %s", exc)
            return {"processed": 0, "error": str(exc)}
        return result if isinstance(result, dict) else {"result": result}

    def _arm_replay_markers(self, row: dict[str, Any], scope: MatchScope) -> list[dict[str, Any]]:
        """Best-effort Twitch stream markers for the replay start (needs Helix + user token)."""
        if not (
            os.environ.get("TWITCH_CLIENT_ID")
            and os.environ.get("TWITCH_CLIENT_SECRET")
            and (os.environ.get("TWITCH_USER_ACCESS_TOKEN") or os.environ.get("TWITCH_USER_ACCESS_TOKENS"))
        ):
            return []
        try:
            from gatekeeper import MarkerRequest, get_gatekeeper_service
        except Exception as exc:  # pragma: no cover - optional import
            logger.warning("Replay markers unavailable: %s", exc)
            return []
        try:
            service = get_gatekeeper_service()
        except Exception as exc:  # pragma: no cover - misconfiguration
            logger.warning("Replay marker service not configured: %s", exc)
            return []
        results: list[dict[str, Any]] = []
        for slot in ("player1", "player2"):
            login = str(row.get("twitch_login_1" if slot == "player1" else "twitch_login_2") or "").lower()
            if not login:
                continue
            try:
                response = service.markers(
                    MarkerRequest(
                        channel=login,
                        stage="start",
                        description=f"VANTA overtime replay start — {scope.scope_key(slot)}"[:140],
                    )
                )
                marker = response.get("marker") if isinstance(response, dict) else None
                results.append(
                    {
                        "slot": slot,
                        "login": login,
                        "passed": bool(response.get("passed")) if isinstance(response, dict) else False,
                        "marker_id": (marker or {}).get("id") if isinstance(marker, dict) else None,
                        "code": response.get("code") if isinstance(response, dict) else None,
                    }
                )
            except Exception as exc:
                results.append({"slot": slot, "login": login, "passed": False, "error": str(exc)})
        return results

    def rearm_overtime_settlements(self) -> dict[str, Any]:
        """Re-arm AI Twitch Watcher sessions + Stream Markers for sports OVERTIME_REPLAY games."""
        if not getattr(self.repository, "configured", False):
            return {"rearmed": [], "configured": False}
        try:
            rows = self.repository.fetch_replay_settlements()
        except Exception as exc:
            logger.warning("fetch_replay_settlements failed: %s", exc)
            return {"rearmed": [], "error": str(exc)}
        now = float(self.clock())
        with self._lock:
            sessions = list(self.sessions.values())
        rearmed: list[dict[str, Any]] = []
        for row in rows or []:
            if not isinstance(row, dict) or not row.get("id"):
                continue
            scope = MatchScope(
                h2h_match_id=row.get("h2h_match_id"),
                tournament_id=row.get("tournament_id"),
                tournament_match_id=row.get("tournament_match_id"),
            )
            try:
                scope.validate()
            except ValueError:
                continue
            session_ids: list[str] = []
            touched = False
            for slot in ("player1", "player2"):
                suffix = "1" if slot == "player1" else "2"
                gamertag = str(row.get(f"player_{suffix}_gamertag") or "")
                login = str(row.get(f"twitch_login_{suffix}") or "").lower()
                target_key = scope.scope_key(slot)
                existing = next((s for s in sessions if s.scope_key == target_key and not s.closed), None)
                if existing is not None:
                    existing.settlement = {**existing.settlement, **{k: row.get(k) for k in ("status", "round_no", "overtime_round")}}
                    existing.round_no = int(row.get("round_no") or existing.round_no)
                    existing.rearm_for_replay(now)
                    session_ids.append(existing.session_id)
                    touched = True
                    continue
                if not login and not gamertag:
                    continue
                try:
                    params = SessionParams(
                        game_id=str(row.get("game_id") or ""),
                        scope=scope,
                        player_slot=slot,
                        gamertag=gamertag or slot,
                        twitch_login=login or f"{slot}_replay",
                        auto_capture=bool(login),
                    )
                    session = self.create_session(params)
                    session.settlement = {**session.settlement, **{k: row.get(k) for k in ("status", "round_no", "overtime_round")}}
                    session.round_no = int(row.get("round_no") or session.round_no)
                    session.rearm_for_replay(now)
                    session_ids.append(session.session_id)
                    touched = True
                except Exception as exc:
                    logger.warning("Could not arm replay session for %s %s: %s", row.get("id"), slot, exc)
            if touched:
                markers = self._arm_replay_markers(row, scope)
                try:
                    self.repository.mark_replay_armed(
                        str(row["id"]),
                        "Replay game armed: AI Twitch Watcher + Stream Markers re-armed",
                    )
                except Exception as exc:
                    logger.warning("mark_replay_armed failed: %s", exc)
                rearmed.append(
                    {
                        "settlement_id": str(row["id"]),
                        "session_ids": session_ids,
                        "round_no": int(row.get("round_no") or 0),
                        "markers": markers,
                    }
                )
        return {"rearmed": rearmed}

    def purge_evidence(self) -> dict[str, Any]:
        """Auto-purge undisputed evidence artifacts past their 7-day deadline."""
        if self.evidence_locker is None:
            return {"checked": 0, "purged": 0, "failed": 0}
        try:
            return self.evidence_locker.purge_expired(self.repository)
        except Exception as exc:
            logger.warning("Evidence purge failed: %s", exc)
            return {"checked": 0, "purged": 0, "failed": 1, "error": str(exc)}

    def health(self) -> dict[str, Any]:
        with self._lock:
            active = len(self.sessions)
            sandbox_active = sum(1 for s in self.sessions.values() if getattr(s, "is_sandbox", False))
        detector_info: dict[str, Any] = {
            "enabled": False,
            "model": None,
            "device": device_label(resolve_use_gpu(self.config.yolo_gpu)),
        }
        if self.detector is not None:
            detector_info = {
                "enabled": bool(getattr(self.detector, "enabled", True)),
                "model": getattr(self.detector, "model_path", None),
                "available": getattr(self.detector, "available", None),
                "error": getattr(self.detector, "error", None),
                "device": getattr(self.detector, "device_label", device_label(resolve_use_gpu(self.config.yolo_gpu))),
            }
        return {
            "status": "ok",
            "service": "ai-vision-worker",
            "active_sessions": active,
            "sandbox_sessions": sandbox_active,
            "persistence": {
                "configured": bool(getattr(self.repository, "configured", False)),
                "repository": type(self.repository).__name__,
            },
            "ocr_backend": "paddleocr",
            "ocr_device": device_label(resolve_use_gpu(self.config.ocr_gpu)),
            "detector": detector_info,
            "config": {
                "normal_fps": self.config.normal_fps,
                "ring_fps": self.config.ring_fps,
                "ring_seconds": self.config.ring_seconds,
                "rewind_seconds": self.config.rewind_seconds,
                "burst_cooldown_seconds": self.config.burst_cooldown_seconds,
                "offline_threshold_seconds": self.config.offline_threshold_seconds,
                "voting": f"{self.config.voting_required}/{self.config.voting_window_size}",
                "eventsub_secret_configured": bool(self.config.eventsub_secret),
            },
        }

    # -- EventSub ----------------------------------------------------------
    def is_duplicate_event(self, message_id: str | None) -> bool:
        if not message_id:
            return False
        with self._lock:
            if message_id in self._event_id_set:
                return True
            if len(self._event_ids) >= self._event_ids.maxlen:
                dropped = self._event_ids[0]
                self._event_id_set.discard(dropped)
            self._event_ids.append(message_id)
            self._event_id_set.add(message_id)
            return False

    def _matching_sessions(self, login: str | None, user_id: str | None) -> list[VisionSession]:
        login_key = str(login or "").strip().lstrip("@").lower()
        user_key = str(user_id or "").strip()
        with self._lock:
            sessions = list(self.sessions.values())
        matched: list[VisionSession] = []
        for session in sessions:
            if session.closed:
                continue
            if login_key and session.twitch_login == login_key:
                matched.append(session)
                continue
            if user_key and session.twitch_user_id and session.twitch_user_id == user_key:
                matched.append(session)
        return matched

    def handle_eventsub_notification(
        self,
        subscription_type: str,
        event: Mapping[str, Any],
        *,
        now: float | None = None,
        broadcast_now: float | None = None,
    ) -> dict[str, Any]:
        """Apply a verified ``stream.offline`` / ``stream.online`` notification."""
        moment = float(self.clock() if now is None else now)
        login = str(event.get("broadcaster_user_login") or "").strip().lower()
        user_id = str(event.get("broadcaster_user_id") or "").strip()
        sessions = self._matching_sessions(login or None, user_id or None)
        handled: list[dict[str, Any]] = []
        sub_type = str(subscription_type or "").strip()
        for session in sessions:
            if sub_type == "stream.offline":
                session.handle_stream_offline(moment, occurred_at=moment)
            elif sub_type == "stream.online":
                events = session.handle_stream_online(moment, occurred_at=moment)
                handled.append({"session_id": session.session_id, "events": events})
            else:
                continue
            if sub_type == "stream.offline":
                handled.append({"session_id": session.session_id, "events": []})
        return {
            "subscription_type": sub_type,
            "broadcaster_user_login": login or None,
            "handled": handled,
            "session_ids": [item["session_id"] for item in handled],
        }

    def schedule_disconnect_watch(self, session_id: str, delay: float | None = None) -> bool:
        """Schedule a one-shot >15 s offline check on the running event loop."""
        wait_seconds = self.config.offline_threshold_seconds + 0.05 if delay is None else max(0.0, float(delay))

        async def _watch() -> None:
            try:
                await asyncio.sleep(wait_seconds)
                # Persistence uses a sync HTTP client; keep it off the event loop.
                await run_in_threadpool(self.check_session_disconnect, session_id)
            except asyncio.CancelledError:  # pragma: no cover - shutdown
                raise

        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return False
        task = loop.create_task(_watch())
        self._watchdog_tasks.add(task)
        task.add_done_callback(self._watchdog_tasks.discard)
        return True

    def check_session_disconnect(self, session_id: str, now: float | None = None) -> list[dict[str, Any]]:
        session = self.get_session(session_id)
        if session is None or session.closed:
            return []
        moment = float(self.clock() if now is None else now)
        return session.check_disconnect(moment)

    def check_disconnects(self, now: float | None = None) -> list[dict[str, Any]]:
        with self._lock:
            sessions = list(self.sessions.values())
        all_events: list[dict[str, Any]] = []
        for session in sessions:
            all_events.extend(session.check_disconnect(float(self.clock() if now is None else now)))
        return all_events


# ---------------------------------------------------------------------------
# EventSub signature helpers
# ---------------------------------------------------------------------------
def verify_eventsub_signature(
    secret: str | None, message_id: str, timestamp: str, signature: str, raw_body: bytes
) -> bool:
    """Twitch EventSub HMAC-SHA256 check: sha256=HMAC(secret, id + timestamp + body)."""
    if not secret or not signature or not message_id or not timestamp:
        return False
    expected = "sha256=" + hmac.new(
        str(secret).encode("utf-8"),
        (str(message_id) + str(timestamp)).encode("utf-8") + bytes(raw_body or b""),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(expected, str(signature).strip())


def parse_twitch_timestamp(value: str | None) -> float | None:
    if not value:
        return None
    cleaned = str(value).strip()
    cleaned = re.sub(r"(\.\d{6})\d+", r"\1", cleaned)
    if cleaned.endswith("Z"):
        cleaned = cleaned[:-1] + "+00:00"
    try:
        return datetime.fromisoformat(cleaned).timestamp()
    except ValueError:
        return None


# ---------------------------------------------------------------------------
# FastAPI router
# ---------------------------------------------------------------------------
router = APIRouter(prefix="/vision", tags=["vision"])
_hub_lock = threading.Lock()
_hub_singleton: VisionWorkerHub | None = None


def get_vision_hub() -> VisionWorkerHub:
    """Lazy singleton configured from the environment (tests override this)."""
    global _hub_singleton
    with _hub_lock:
        if _hub_singleton is None:
            _hub_singleton = VisionWorkerHub()
        return _hub_singleton


def reset_vision_hub() -> None:
    """Drop the cached hub so the next call re-reads the environment (tests)."""
    global _hub_singleton
    with _hub_lock:
        if _hub_singleton is not None:
            for session in list(_hub_singleton.sessions.values()):
                session.stop()
        _hub_singleton = None


@router.get("/health")
def vision_health(hub: VisionWorkerHub = Depends(get_vision_hub)) -> dict[str, Any]:
    """Report worker configuration and active sessions (no secrets)."""
    return hub.health()


@router.get("/templates")
def vision_templates_list(hub: VisionWorkerHub = Depends(get_vision_hub)) -> dict[str, Any]:
    return {"games": hub.template_loader.available_game_ids()}


@router.get("/templates/{game_id}")
def vision_template_detail(game_id: str, hub: VisionWorkerHub = Depends(get_vision_hub)) -> dict[str, Any]:
    try:
        loaded = hub.template_loader.load(game_id)
    except TemplateNotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    profile = loaded.profile
    return {
        "game_id": profile.game_id,
        "source": loaded.source,
        "family": profile.family,
        "game_label": profile.game_label,
        "is_br": profile.is_br,
        "spectator_freeze": profile.spectator_freeze,
        "tiebreaker": profile.tiebreaker,
        "summary_required": profile.summary_required,
        "live_regions": [r.get("id") for r in profile.live_regions],
        "scoreboard_regions": [r.get("id") for r in profile.scoreboard_regions],
        "summary_regions": [r.get("id") for r in profile.summary_regions],
        "has_scorebug": profile.scorebug is not None,
        "banner_rois": [r.get("id") for r in profile.banner_rois],
        "banner_patterns": profile.banner_patterns,
        "template_rows": len(loaded.rows),
    }


@router.post("/sessions", status_code=201)
def vision_create_session(
    payload: CreateSessionRequest,
    hub: VisionWorkerHub = Depends(get_vision_hub),
) -> dict[str, Any]:
    """Start a vision session bound to a H2H match or a bracket tournament match."""
    try:
        params = payload.to_params()
        session = hub.create_session(params)
    except TemplateNotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return session.snapshot()


@router.get("/sessions")
def vision_list_sessions(hub: VisionWorkerHub = Depends(get_vision_hub)) -> dict[str, Any]:
    return {"sessions": hub.list_sessions()}


@router.get("/sessions/{session_id}")
def vision_get_session(session_id: str, hub: VisionWorkerHub = Depends(get_vision_hub)) -> dict[str, Any]:
    session = hub.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail=f"Unknown vision session {session_id!r}")
    return session.snapshot()


@router.get("/sessions/{session_id}/frame")
def vision_session_frame(session_id: str, hub: VisionWorkerHub = Depends(get_vision_hub)) -> dict[str, Any]:
    """Latest captured frame (JPEG data URL) + OCR boxes/confidences + integrity.

    Used by the Staff Console AI Stream Sandbox inspector and the Owner
    AI Game Mapper "Grab Frame from Live Sandbox" action."""
    session = hub.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail=f"Unknown vision session {session_id!r}")
    return session.frame_snapshot()


@router.post("/sessions/{session_id}/frames")
def vision_ingest_frame(
    session_id: str,
    payload: IngestFrameRequest,
    hub: VisionWorkerHub = Depends(get_vision_hub),
) -> dict[str, Any]:
    """Ingest one base64 JPEG/PNG frame (manual capture / tooling / tests)."""
    session = hub.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail=f"Unknown vision session {session_id!r}")
    try:
        frame = decode_base64_image(payload.image_base64)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if session.closed:
        raise HTTPException(status_code=409, detail="Vision session is closed")
    return hub.ingest_frame(session_id, frame, payload.timestamp)


@router.delete("/sessions/{session_id}")
def vision_stop_session(
    session_id: str,
    force_finalize: bool = False,
    hub: VisionWorkerHub = Depends(get_vision_hub),
) -> dict[str, Any]:
    result = hub.stop_session(session_id, force_finalize=force_finalize)
    if result is None:
        raise HTTPException(status_code=404, detail=f"Unknown vision session {session_id!r}")
    return result


@router.post("/settlements/expire")
def vision_expire_settlements(hub: VisionWorkerHub = Depends(get_vision_hub)) -> dict[str, Any]:
    """Rule 3: settle every blind window whose 10-minute deadline has passed."""
    return hub.expire_settlements()


@router.post("/settlements/rearm")
def vision_rearm_settlements(hub: VisionWorkerHub = Depends(get_vision_hub)) -> dict[str, Any]:
    """Re-arm AI Twitch Watcher + Stream Markers for OVERTIME_REPLAY settlements."""
    return hub.rearm_overtime_settlements()


@router.post("/evidence/purge")
def vision_purge_evidence(hub: VisionWorkerHub = Depends(get_vision_hub)) -> dict[str, Any]:
    """Auto-purge undisputed evidence artifacts older than the retention window."""
    return hub.purge_evidence()


@router.post("/start-watches/presence")
def vision_start_watch_presence(
    payload: StartWatchPresenceRequest,
    hub: VisionWorkerHub = Depends(get_vision_hub),
) -> dict[str, Any]:
    """Part 5: report player start presence (IN_LOBBY / LIVE_MATCH / ACTIVE / ...).

    The SQL timer evaluates the 10-minute no-show and 5-minute host-stall rules.
    """
    if payload.session_id:
        session = hub.get_session(payload.session_id)
        if session is None:
            raise HTTPException(status_code=404, detail=f"Unknown vision session {payload.session_id!r}")
        try:
            return session.report_presence(
                payload.state,
                live_correct_game=payload.live_correct_game,
                format_kind=payload.format_kind,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    return hub.report_start_presence(payload.to_payload())


@router.post("/start-watches/evaluate")
def vision_start_watch_evaluate(
    payload: StartWatchEvaluateRequest | None = None,
    hub: VisionWorkerHub = Depends(get_vision_hub),
) -> dict[str, Any]:
    """Part 5: evaluate all due no-show / host-stall watches (optional synthetic now)."""
    return hub.evaluate_start_watches(payload.now if payload is not None else None)


@router.post("/eventsub")
async def vision_eventsub(request: Request, hub: VisionWorkerHub = Depends(get_vision_hub)) -> Response:
    """Twitch EventSub webhook for ``stream.offline`` / ``stream.online``.

    Handles the HMAC signature, the ``webhook_callback_verification`` challenge,
    notification dedupe, and schedules the >15 s offline review watchdog.
    """
    raw_body = await request.body()
    secret = hub.config.eventsub_secret
    if not secret:
        raise HTTPException(status_code=503, detail="TWITCH_EVENTSUB_SECRET is not configured")
    message_type = request.headers.get("Twitch-Eventsub-Message-Type", "")
    message_id = request.headers.get("Twitch-Eventsub-Message-Id", "")
    timestamp = request.headers.get("Twitch-Eventsub-Message-Timestamp", "")
    signature = request.headers.get("Twitch-Eventsub-Message-Signature", "")
    if not verify_eventsub_signature(secret, message_id, timestamp, signature, raw_body):
        raise HTTPException(status_code=403, detail="Invalid Twitch EventSub signature")

    sent_at = parse_twitch_timestamp(timestamp)
    if sent_at is not None and hub.config.eventsub_max_age_seconds > 0:
        if abs(float(hub.clock()) - sent_at) > hub.config.eventsub_max_age_seconds:
            raise HTTPException(status_code=403, detail="Stale Twitch EventSub message")

    if message_type == "webhook_callback_verification":
        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON body") from exc
        challenge = payload.get("challenge")
        if not challenge:
            raise HTTPException(status_code=400, detail="Missing challenge")
        return PlainTextResponse(str(challenge), status_code=200)

    if message_type == "revocation":
        return Response(status_code=204)
    if message_type != "notification":
        return Response(status_code=204)

    if hub.is_duplicate_event(message_id):
        return Response(status_code=204)
    try:
        payload = json.loads(raw_body.decode("utf-8"))
    except Exception:
        return Response(status_code=204)
    subscription = payload.get("subscription") or {}
    sub_type = str(subscription.get("type") or "")
    event = payload.get("event") or {}
    if sub_type in {"stream.offline", "stream.online"}:
        # The hub persists through a sync HTTP client; run it in the threadpool.
        result = await run_in_threadpool(hub.handle_eventsub_notification, sub_type, event)
        if sub_type == "stream.offline":
            for session_id in result.get("session_ids", []):
                hub.schedule_disconnect_watch(session_id)
    return Response(status_code=204)
