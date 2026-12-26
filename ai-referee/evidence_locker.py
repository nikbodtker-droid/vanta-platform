"""Module E — Evidence Locker for AI Vision end-of-match artifacts.

At the end-of-match screen this module:
  * crops a high-resolution PNG of the gamertag + scoreboard from the final frame,
  * exports the final 10 seconds of the 60 FPS ring buffer as an MP4 clip,
  * uploads both to Supabase Storage (``VISION_EVIDENCE_BUCKET``),
  * requests a backup Twitch Clip through Helix ``POST /helix/clips`` (app token),
  * records every artifact in ``ai_evidence_artifacts`` with ``purge_after`` set
    to now + ``VISION_EVIDENCE_PURGE_DAYS`` (default 7 days),
  * auto-purges undisputed artifacts after that deadline: the Storage objects are
    deleted and the row is stamped ``purged_at``.  Twitch clips cannot be deleted
    through Helix, so only the locker's link is marked purged.

Everything is best-effort: an evidence failure must never break OCR, settlement
or the live /watch projection.
"""

from __future__ import annotations

import hashlib
import logging
import os
import tempfile
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Callable
from urllib.parse import quote

import cv2
import httpx
import numpy as np

try:  # works both as a top-level module and inside a package
    from helix_queue import HelixRateQueue, get_helix_rate_queue
except ImportError:  # pragma: no cover - package-style import
    from .helix_queue import HelixRateQueue, get_helix_rate_queue

logger = logging.getLogger("vanta.evidence_locker")

TWITCH_TOKEN_URL = "https://id.twitch.tv/oauth2/token"
TWITCH_USERS_URL = "https://api.twitch.tv/helix/users"
TWITCH_CLIPS_URL = "https://api.twitch.tv/helix/clips"


class EvidenceLockerError(RuntimeError):
    pass


def _iso_at(ts: float) -> str:
    return datetime.fromtimestamp(float(ts), tz=timezone.utc).isoformat()


@dataclass
class EvidenceConfig:
    bucket: str = "vision-evidence"
    purge_days: int = 7
    clip_seconds: float = 10.0
    twitch_client_id: str | None = None
    twitch_client_secret: str | None = None
    timeout_seconds: float = 20.0

    @classmethod
    def from_env(
        cls,
        *,
        bucket: str | None = None,
        purge_days: int | None = None,
        clip_seconds: float | None = None,
    ) -> "EvidenceConfig":
        def _int(name: str, default: int) -> int:
            try:
                return int(str(os.environ.get(name, "") or default).strip())
            except ValueError:
                return default

        def _float(name: str, default: float) -> float:
            try:
                return float(str(os.environ.get(name, "") or default).strip())
            except ValueError:
                return default

        return cls(
            bucket=(bucket or os.environ.get("VISION_EVIDENCE_BUCKET") or "vision-evidence").strip(),
            purge_days=max(1, _int("VISION_EVIDENCE_PURGE_DAYS", 7 if purge_days is None else int(purge_days))),
            clip_seconds=max(1.0, _float("VISION_EVIDENCE_CLIP_SECONDS", 10.0 if clip_seconds is None else float(clip_seconds))),
            twitch_client_id=(os.environ.get("TWITCH_CLIENT_ID") or "").strip() or None,
            twitch_client_secret=(os.environ.get("TWITCH_CLIENT_SECRET") or "").strip() or None,
            timeout_seconds=_float("VISION_EVIDENCE_TIMEOUT_SECONDS", 20.0),
        )


class EvidenceLocker:
    """Builds, uploads, records and purges AI Vision evidence artifacts."""

    def __init__(
        self,
        *,
        supabase_url: str,
        service_role_key: str,
        config: EvidenceConfig | None = None,
        storage_client: httpx.Client | None = None,
        helix_client: httpx.Client | None = None,
        clock: Callable[[], float] = time.time,
        rate_queue: HelixRateQueue | None = None,
    ) -> None:
        if not supabase_url or not service_role_key:
            raise ValueError("EvidenceLocker needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY")
        self.supabase_url = supabase_url.rstrip("/")
        self._service_role_key = service_role_key
        self.config = config or EvidenceConfig.from_env()
        self.clock = clock
        self._storage_client = storage_client or httpx.Client(timeout=self.config.timeout_seconds)
        self._helix_client = helix_client or httpx.Client(timeout=self.config.timeout_seconds)
        self.rate_queue = rate_queue or get_helix_rate_queue()
        self._twitch_token: str | None = None
        self._twitch_token_expires_at = 0.0
        self._twitch_token_lock = threading.RLock()

    # -- scope helpers -----------------------------------------------------
    @staticmethod
    def scope_prefix(scope: Any) -> str:
        h2h = getattr(scope, "h2h_match_id", None)
        if h2h:
            return f"h2h/{h2h}"
        return f"tour/{getattr(scope, 'tournament_id', 'unknown')}/{getattr(scope, 'tournament_match_id', 'unknown')}"

    # -- image / clip builders --------------------------------------------
    @staticmethod
    def _crop_rect(frame: np.ndarray, profile: Any) -> tuple[int, int, int, int]:
        """Pixel crop rectangle (x1, y1, x2, y2) used for the scoreboard PNG."""
        height, width = frame.shape[:2]
        x1, y1, x2, y2 = 0, 0, width, height
        regions = list(getattr(profile, "summary_regions", []) or []) + list(getattr(profile, "scoreboard_regions", []) or [])
        if regions:
            region = regions[0]
            try:
                rx = float(region.get("x", 0.0))
                ry = float(region.get("y", 0.0))
                rw = float(region.get("w", 1.0))
                rh = float(region.get("h", 1.0))
                # Expand upward/sideways so the gamertag row is always included.
                x1 = int(max(0.0, (rx - 0.06)) * width)
                y1 = int(max(0.0, (ry - 0.30)) * height)
                x2 = int(min(1.0, (rx + rw + 0.06)) * width)
                y2 = int(min(1.0, (ry + rh + 0.06)) * height)
            except (TypeError, ValueError):
                x1, y1, x2, y2 = 0, 0, width, height
        if x2 - x1 < 32 or y2 - y1 < 32:
            x1, y1, x2, y2 = 0, 0, width, height
        return x1, y1, x2, y2

    @staticmethod
    def gamertag_highlight_box(frame: np.ndarray, profile: Any, boxes: Any) -> dict[str, float] | None:
        """Gamertag row highlight as percentages relative to the cropped PNG."""
        if frame is None or getattr(frame, "size", 0) == 0 or not boxes:
            return None
        height, width = frame.shape[:2]
        x1, y1, x2, y2 = EvidenceLocker._crop_rect(frame, profile)
        crop_w, crop_h = x2 - x1, y2 - y1
        if width <= 0 or height <= 0 or crop_w <= 0 or crop_h <= 0:
            return None
        tagged: list[dict[str, Any]] = []
        for box in boxes:
            if not isinstance(box, dict):
                continue
            try:
                bw, bh = float(box.get("w") or 0.0), float(box.get("h") or 0.0)
            except (TypeError, ValueError):
                continue
            if bw > 0 and bh > 0:
                tagged.append(box)
        if not tagged:
            return None
        anchor = next((b for b in tagged if b.get("gamertag_match")), None)
        if anchor is None:
            return None
        anchor_cy = float(anchor.get("y") or 0.0) + float(anchor.get("h") or 0.0) / 2.0
        row = [
            b for b in tagged
            if abs((float(b.get("y") or 0.0) + float(b.get("h") or 0.0) / 2.0) - anchor_cy) <= 0.03
        ] or [anchor]
        bx1 = min(float(b.get("x") or 0.0) for b in row)
        by1 = min(float(b.get("y") or 0.0) for b in row)
        bx2 = max(float(b.get("x") or 0.0) + float(b.get("w") or 0.0) for b in row)
        by2 = max(float(b.get("y") or 0.0) + float(b.get("h") or 0.0) for b in row)
        crop_x, crop_y = x1 / width, y1 / height
        crop_wn, crop_hn = crop_w / width, crop_h / height
        left = max(0.0, min(100.0, (bx1 - crop_x) / crop_wn * 100.0))
        top = max(0.0, min(100.0, (by1 - crop_y) / crop_hn * 100.0))
        right = max(left, min(100.0, (bx2 - crop_x) / crop_wn * 100.0))
        bottom = max(top, min(100.0, (by2 - crop_y) / crop_hn * 100.0))
        if right - left <= 0 or bottom - top <= 0:
            return None
        return {
            "x_pct": round(left, 2), "y_pct": round(top, 2),
            "w_pct": round(right - left, 2), "h_pct": round(bottom - top, 2),
        }

    @staticmethod
    def crop_scoreboard_png(frame: np.ndarray, profile: Any) -> bytes:
        """Crop the gamertag + scoreboard region from the end-of-match frame as PNG."""
        if frame is None or getattr(frame, "size", 0) == 0:
            raise ValueError("frame must be a non-empty image array")
        height, width = frame.shape[:2]
        x1, y1, x2, y2 = EvidenceLocker._crop_rect(frame, profile)
        crop = frame[y1:y2, x1:x2]
        ok, encoded = cv2.imencode(".png", crop, [int(cv2.IMWRITE_PNG_COMPRESSION), 3])
        if not ok:
            raise EvidenceLockerError("Could not encode scoreboard PNG")
        return encoded.tobytes()

    @staticmethod
    def export_ring_clip(ring: Any, now: float, *, fps: float | None = None, seconds: float | None = None) -> bytes | None:
        """Encode the final ``seconds`` of the ring buffer into an MP4 (mp4v)."""
        clip_seconds = max(0.5, float(seconds if seconds is not None else 10.0))
        rate = max(1.0, float(fps if fps is not None else getattr(ring, "fps", 60.0) or 60.0))
        try:
            frames = ring.frames_between(float(now) - clip_seconds, float(now), fps=rate)
        except Exception as exc:
            logger.debug("Ring buffer export failed: %s", exc)
            return None
        if not frames:
            return None
        first = frames[0][1]
        if first is None or getattr(first, "size", 0) == 0:
            return None
        height, width = first.shape[:2]
        handle = tempfile.NamedTemporaryFile(suffix=".mp4", delete=False)
        temp_path = handle.name
        handle.close()
        try:
            writer = cv2.VideoWriter(temp_path, cv2.VideoWriter_fourcc(*"mp4v"), rate, (width, height))
            if not writer.isOpened():
                return None
            try:
                for _ts, frame in frames:
                    if frame is None or frame.shape[:2] != (height, width):
                        continue
                    writer.write(frame)
            finally:
                writer.release()
            with open(temp_path, "rb") as fh:
                data = fh.read()
            return data or None
        except Exception as exc:
            logger.debug("Ring MP4 encoding failed: %s", exc)
            return None
        finally:
            try:
                os.unlink(temp_path)
            except OSError:
                pass

    # -- Supabase Storage --------------------------------------------------
    def _object_url(self, bucket: str, path: str) -> str:
        return f"{self.supabase_url}/storage/v1/object/{quote(bucket)}/{quote(path)}"

    def upload_bytes(self, bucket: str, path: str, data: bytes, content_type: str) -> dict[str, Any]:
        url = self._object_url(bucket, path)
        headers = {
            "apikey": self._service_role_key,
            "Authorization": f"Bearer {self._service_role_key}",
            "Content-Type": content_type,
            "x-upsert": "true",
        }
        try:
            response = self._storage_client.post(url, content=data, headers=headers)
        except httpx.HTTPError as exc:
            raise EvidenceLockerError(f"storage upload {path} failed: {exc}") from exc
        if response.status_code >= 400:
            raise EvidenceLockerError(f"storage upload {path} returned HTTP {response.status_code}: {response.text[:200]}")
        return {"bucket": bucket, "path": path, "url": url}

    def delete_storage_object(self, bucket: str, path: str) -> bool:
        url = self._object_url(bucket, path)
        headers = {"apikey": self._service_role_key, "Authorization": f"Bearer {self._service_role_key}"}
        try:
            response = self._storage_client.delete(url, headers=headers)
        except httpx.HTTPError as exc:
            logger.debug("storage delete %s failed: %s", path, exc)
            return False
        return response.status_code < 400 or response.status_code == 404

    # -- Twitch Helix backup clip -----------------------------------------
    def _twitch_app_token(self, *, force_refresh: bool = False) -> str | None:
        """Return the cached Twitch App Access Token, refreshing on expiry/401."""
        if not self.config.twitch_client_id or not self.config.twitch_client_secret:
            return None
        with self._twitch_token_lock:
            now = float(self.clock())
            if not force_refresh and self._twitch_token and now < self._twitch_token_expires_at - 30:
                return self._twitch_token
            try:
                response = self._helix_client.post(
                    TWITCH_TOKEN_URL,
                    data={
                        "client_id": self.config.twitch_client_id,
                        "client_secret": self.config.twitch_client_secret,
                        "grant_type": "client_credentials",
                    },
                )
            except httpx.HTTPError as exc:
                raise EvidenceLockerError(f"Twitch token request failed: {exc}") from exc
            if response.status_code >= 400:
                raise EvidenceLockerError(f"Twitch token request returned HTTP {response.status_code}")
            payload = response.json() if response.content else {}
            token = payload.get("access_token")
            if not token:
                raise EvidenceLockerError("Twitch token response had no access_token")
            self._twitch_token = str(token)
            self._twitch_token_expires_at = now + float(payload.get("expires_in") or 3600)
            return self._twitch_token

    def _twitch_headers(self, token: str) -> dict[str, str]:
        return {
            "Client-Id": str(self.config.twitch_client_id),
            "Authorization": f"Bearer {token}",
        }

    def create_backup_clip(
        self,
        *,
        broadcaster_id: str | None = None,
        login: str | None = None,
        title: str | None = None,
    ) -> dict[str, Any] | None:
        """Request a backup Twitch Clip with ``POST /helix/clips`` (app token).

        Returns ``None`` when Twitch credentials are not configured or the
        channel has no broadcaster id.  Raises :class:`EvidenceLockerError` on
        a Helix error so the caller can log it without failing the capture.
        """
        token = self._twitch_app_token()
        if not token:
            return None
        target = str(broadcaster_id or "").strip()
        if not target and login:
            for attempt in range(2):
                current = token if attempt == 0 else self._twitch_app_token(force_refresh=True)
                if not current:
                    return None
                try:
                    lookup = self._helix_client.get(
                        TWITCH_USERS_URL,
                        params={"login": str(login).lstrip("@").lower()},
                        headers=self._twitch_headers(current),
                    )
                except httpx.HTTPError as exc:
                    raise EvidenceLockerError(f"Twitch user lookup failed: {exc}") from exc
                if lookup.status_code == 401 and attempt == 0:
                    token = current
                    continue
                if lookup.status_code >= 400:
                    raise EvidenceLockerError(f"Twitch user lookup returned HTTP {lookup.status_code}")
                rows = (lookup.json() or {}).get("data") or []
                if rows:
                    target = str(rows[0].get("id") or "")
                token = current
                break
        if not target:
            return None
        clip_title = (title or "VANTA AI Referee end-of-match backup")[:100]
        response = None
        for attempt in range(2):
            current = token if attempt == 0 else self._twitch_app_token(force_refresh=True)
            if not current:
                return None
            try:
                # Throttle backup clips through the shared Helix write queue so many
                # bracket matches ending at once stay inside Twitch's clip limits.
                response = self.rate_queue.run(
                    self._helix_client.post,
                    TWITCH_CLIPS_URL,
                    params={"broadcaster_id": target, "title": clip_title},
                    headers=self._twitch_headers(current),
                )
            except httpx.HTTPError as exc:
                raise EvidenceLockerError(f"Twitch clip request failed: {exc}") from exc
            if response.status_code == 401 and attempt == 0:
                token = current
                continue
            break
        if response is None or response.status_code not in (200, 202):
            status_code = response.status_code if response is not None else "?"
            text = response.text[:200] if response is not None else ""
            raise EvidenceLockerError(f"Twitch clip request returned HTTP {status_code}: {text}")
        payload = response.json() if response.content else {}
        rows = payload.get("data") or []
        if not rows:
            return None
        clip = rows[0] if isinstance(rows[0], dict) else {}
        clip_id = clip.get("id")
        if not clip_id:
            return None
        return {
            "id": str(clip_id),
            "edit_url": clip.get("edit_url"),
            "url": f"https://clips.twitch.tv/{clip_id}",
            "broadcaster_id": target,
        }

    # -- end-of-match capture ---------------------------------------------
    def capture_end_of_match(
        self,
        session: Any,
        now: float,
        repo: Any,
        *,
        final_result: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        """Capture + upload + record PNG, ring MP4 and backup Twitch Clip."""
        stored: list[dict[str, Any]] = []
        scope_cols = {k: v for k, v in session.scope.columns().items() if v is not None}
        prefix = f"{self.scope_prefix(session.scope)}/{session.player_slot}"
        stamp = int(float(now))
        purge_after = _iso_at(float(now) + timedelta(days=self.config.purge_days).total_seconds())
        base_meta = {
            "session_id": getattr(session, "session_id", None),
            "gamertag": getattr(session, "gamertag", None),
            "twitch_login": getattr(session, "twitch_login", None),
            "game_id": getattr(getattr(session, "profile", None), "game_id", None),
            "round_no": getattr(session, "round_no", 0),
            "purge_days": self.config.purge_days,
            "final_outcome": (final_result or {}).get("outcome"),
        }

        def _record(row: dict[str, Any]) -> None:
            row = {**row, **scope_cols, "player_slot": session.player_slot, "source": row.get("source", "ai_referee"),
                   "purge_after": purge_after, "metadata": {**base_meta, **row.get("metadata", {})}}
            if repo is None or not getattr(repo, "configured", False):
                stored.append(row)
                return
            try:
                inserted = repo.insert_evidence(row)
            except Exception as exc:
                logger.warning("Evidence insert failed (%s): %s", row.get("label"), exc)
                return
            if isinstance(inserted, list) and inserted and isinstance(inserted[0], dict):
                row = {**row, **inserted[0]}
            elif isinstance(inserted, dict):
                row = {**row, **inserted}
            stored.append(row)

        # 1) Cropped high-res PNG of gamertag + scoreboard.
        frame = getattr(session, "last_frame", None)
        if frame is not None:
            try:
                png = self.crop_scoreboard_png(frame, session.profile)
                path = f"{prefix}/scoreboard-{stamp}.png"
                uploaded = self.upload_bytes(self.config.bucket, path, png, "image/png")
                highlight = self.gamertag_highlight_box(
                    frame, session.profile, getattr(session, "last_boxes", None) or []
                )
                png_meta: dict[str, Any] = {"width": int(frame.shape[1]), "height": int(frame.shape[0])}
                if highlight:
                    # Percentages relative to the cropped PNG; staff console overlays the gamertag row.
                    png_meta["highlight_box"] = highlight
                    png_meta["gamertag_row_pct"] = highlight["y_pct"]
                _record({
                    "artifact_type": "screenshot",
                    "source": "ai_referee",
                    "storage_bucket": uploaded["bucket"],
                    "storage_path": uploaded["path"],
                    "url": uploaded["url"],
                    "mime_type": "image/png",
                    "byte_size": len(png),
                    "sha256": hashlib.sha256(png).hexdigest(),
                    "label": "gamertag_scoreboard",
                    "metadata": png_meta,
                })
            except Exception as exc:
                logger.warning("Scoreboard PNG capture failed: %s", exc)

        # 2) Final 10 seconds of the 60 FPS ring buffer -> MP4.
        try:
            clip = self.export_ring_clip(
                session.ring, now, fps=getattr(getattr(session, "config", None), "ring_fps", 60.0),
                seconds=self.config.clip_seconds,
            )
        except Exception as exc:
            logger.warning("Ring clip export failed: %s", exc)
            clip = None
        if clip:
            try:
                path = f"{prefix}/ring-{int(self.config.clip_seconds)}s-{stamp}.mp4"
                uploaded = self.upload_bytes(self.config.bucket, path, clip, "video/mp4")
                _record({
                    "artifact_type": "clip",
                    "source": "ai_referee",
                    "storage_bucket": uploaded["bucket"],
                    "storage_path": uploaded["path"],
                    "url": uploaded["url"],
                    "mime_type": "video/mp4",
                    "byte_size": len(clip),
                    "sha256": hashlib.sha256(clip).hexdigest(),
                    "video_seconds": float(self.config.clip_seconds),
                    "label": "ring_buffer_10s",
                    "metadata": {"ring_fps": getattr(getattr(session, "config", None), "ring_fps", 60.0)},
                })
            except Exception as exc:
                logger.warning("Ring clip upload failed: %s", exc)

        # 3) Backup Twitch Clip.
        try:
            clip_info = self.create_backup_clip(
                broadcaster_id=getattr(session, "twitch_user_id", None),
                login=getattr(session, "twitch_login", None),
                title=f"VANTA AI Referee {getattr(session, 'scope_key', '')}"[:100],
            )
        except Exception as exc:
            logger.warning("Backup Twitch clip failed: %s", exc)
            clip_info = None
        if clip_info:
            _record({
                "artifact_type": "clip",
                "source": "twitch_helix",
                "url": clip_info["url"],
                "twitch_clip_id": clip_info["id"],
                "video_seconds": float(self.config.clip_seconds),
                "label": "backup_twitch_clip",
                "metadata": {
                    "edit_url": clip_info.get("edit_url"),
                    "broadcaster_id": clip_info.get("broadcaster_id"),
                },
            })

        return stored

    # -- 7-day auto-purge --------------------------------------------------
    def purge_expired(self, repo: Any, now: float | None = None) -> dict[str, Any]:
        """Purge undisputed evidence artifacts past ``purge_after``."""
        moment = float(self.clock() if now is None else now)
        if repo is None or not getattr(repo, "configured", False):
            return {"checked": 0, "purged": 0, "failed": 0}
        try:
            rows = repo.fetch_purgeable_evidence(_iso_at(moment))
        except Exception as exc:
            logger.warning("Evidence purge query failed: %s", exc)
            return {"checked": 0, "purged": 0, "failed": 1}
        purged = 0
        failed = 0
        for row in rows or []:
            if not isinstance(row, dict) or not row.get("id"):
                continue
            if row.get("dispute_case_id"):
                continue  # contested evidence stays locked until staff close the case
            bucket = row.get("storage_bucket")
            path = row.get("storage_path")
            deleted = True
            if bucket and path:
                deleted = self.delete_storage_object(str(bucket), str(path))
            if not deleted:
                failed += 1
                continue
            note = "purged_after_7d"
            if row.get("source") == "twitch_helix" or row.get("twitch_clip_id"):
                note = "twitch_clip_link_purged_locally"
            try:
                repo.mark_evidence_purged(str(row["id"]), _iso_at(moment), note)
                purged += 1
            except Exception as exc:
                failed += 1
                logger.warning("Evidence purge mark failed for %s: %s", row.get("id"), exc)
        return {"checked": len(rows or []), "purged": purged, "failed": failed}
