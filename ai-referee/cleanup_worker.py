"""Proof screenshot storage, dispute locks, and 7-day retention cleanup.

Proof screenshots live in ``<PROOFS_DIR>/<match_id>/`` as compressed ``.jpg``
files.  A ``disputed.lock`` file inside a match folder protects that folder
from automatic deletion.  A background task runs every ``CLEANUP_INTERVAL_HOURS``
(default 6h) and permanently removes folders whose newest entry is older than
``RETENTION_DAYS`` (default 7 days).
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import os
import re
import shutil
import threading
import time
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from ocr_readers import ROI, crop_normalized

logger = logging.getLogger("ai_referee.cleanup")

MATCH_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$")
LABEL_PATTERN = re.compile(r"[^A-Za-z0-9_-]+")


def validate_match_id(match_id: str) -> str:
    """Allow safe folder names only (prevents path traversal)."""
    if not isinstance(match_id, str) or not MATCH_ID_PATTERN.match(match_id) or ".." in match_id:
        raise ValueError(
            "match_id must be 1-80 characters of letters, digits, '.', '_' or '-' and cannot contain '..'"
        )
    return match_id


def match_proof_dir(proofs_dir: str | Path, match_id: str) -> Path:
    validate_match_id(match_id)
    root = Path(proofs_dir).expanduser().resolve()
    target = (root / match_id).resolve()
    if root not in target.parents:
        raise ValueError("match_id resolves outside the proofs directory")
    return target


def _iso_now(timestamp: float | None = None) -> str:
    from datetime import datetime, timezone

    value = time.time() if timestamp is None else timestamp
    return datetime.fromtimestamp(value, tz=timezone.utc).isoformat().replace("+00:00", "Z")


class ProofRecorder:
    """Thread-safe JPEG proof writer shared by both player analyzers of a match."""

    def __init__(
        self,
        match_id: str,
        proofs_dir: str | Path,
        *,
        jpeg_quality: int = 80,
        max_width: int = 1280,
    ) -> None:
        validate_match_id(match_id)
        self.match_id = match_id
        self.proofs_root = Path(proofs_dir).expanduser().resolve()
        self.folder = match_proof_dir(proofs_dir, match_id)
        self.jpeg_quality = int(max(1, min(100, jpeg_quality)))
        self.max_width = int(max(64, max_width))
        self._lock = threading.RLock()
        self._paths: list[str] = []
        self._once_keys: dict[str, str] = {}
        self._sequence = 0

    def ensure_folder(self) -> Path:
        self.folder.mkdir(parents=True, exist_ok=True)
        return self.folder

    @property
    def disputed_lock_path(self) -> Path:
        return self.folder / "disputed.lock"

    def is_disputed_locked(self) -> bool:
        return self.disputed_lock_path.is_file()

    def proof_paths(self) -> list[str]:
        with self._lock:
            return list(self._paths)

    def _record_path(self, path: Path) -> str:
        text = str(path.resolve())
        with self._lock:
            if text not in self._paths:
                self._paths.append(text)
        return text

    def get_once_path(self, key: str) -> str | None:
        """Return the path already saved for a logical proof key, if any."""
        with self._lock:
            return self._once_keys.get(key)

    def save_frame(
        self,
        frame: np.ndarray,
        label: str,
        *,
        timestamp: float | None = None,
        roi: ROI | dict[str, Any] | None = None,
    ) -> str | None:
        """Save a compressed JPEG proof screenshot and return its absolute path."""
        if frame is None or not isinstance(frame, np.ndarray) or frame.size == 0:
            return None
        try:
            image = crop_normalized(frame, roi) if roi is not None else frame.copy()
        except Exception:
            image = frame.copy()
        if image.ndim == 3 and image.shape[2] == 4:
            image = cv2.cvtColor(image, cv2.COLOR_BGRA2BGR)
        height, width = image.shape[:2]
        if width > self.max_width:
            scale = self.max_width / float(width)
            image = cv2.resize(
                image,
                (self.max_width, max(1, int(round(height * scale)))),
                interpolation=cv2.INTER_AREA,
            )
        ok, encoded = cv2.imencode(
            ".jpg", image, [int(cv2.IMWRITE_JPEG_QUALITY), self.jpeg_quality]
        )
        if not ok:
            return None
        safe_label = LABEL_PATTERN.sub("_", label).strip("_") or "proof"
        ts_ms = int(round((time.time() if timestamp is None else timestamp) * 1000))
        with self._lock:
            self.ensure_folder()
            self._sequence += 1
            filename = f"{safe_label}_{ts_ms}_{self._sequence}.jpg"
            path = self.folder / filename
            path.write_bytes(encoded.tobytes())
            text = str(path.resolve())
            self._paths.append(text)
            return text

    def save_once(
        self,
        key: str,
        frame: np.ndarray,
        label: str,
        *,
        timestamp: float | None = None,
        roi: ROI | dict[str, Any] | None = None,
    ) -> str | None:
        """Save a proof at most once per logical key (e.g. gamertag_lobby_player1)."""
        with self._lock:
            existing = self._once_keys.get(key)
            if existing:
                return existing
            saved = self.save_frame(frame, label, timestamp=timestamp, roi=roi)
            if saved is not None:
                self._once_keys.setdefault(key, saved)
            return saved

    def lock_dispute(self, reason: str = "", timestamp: float | None = None) -> str:
        """Create disputed.lock so cleanup never deletes this proof folder."""
        with self._lock:
            self.ensure_folder()
            payload = {
                "match_id": self.match_id,
                "locked": True,
                "reason": (reason or "").strip()[:500],
                "locked_at": _iso_now(timestamp),
            }
            import json

            self.disputed_lock_path.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            return str(self.disputed_lock_path.resolve())


def _newest_mtime(folder: Path) -> float:
    """Return the newest modification time in a folder tree without following symlinks."""
    newest = folder.lstat().st_mtime
    for current_root, dirnames, filenames in os.walk(folder, followlinks=False):
        # Do not descend into symlinked directories.
        dirnames[:] = [name for name in dirnames if not (Path(current_root) / name).is_symlink()]
        for name in dirnames + filenames:
            path = Path(current_root) / name
            try:
                newest = max(newest, path.lstat().st_mtime)
            except OSError:
                continue
    return newest


def run_cleanup_once(
    proofs_dir: str | Path,
    retention_days: float = 7.0,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Delete proof folders older than retention_days unless disputed.lock exists.

    Returns a summary dict with removed / kept_disputed / kept_fresh / errors.
    """
    root = Path(proofs_dir).expanduser()
    summary: dict[str, Any] = {
        "proofs_dir": str(root),
        "checked_at": _iso_now(now),
        "retention_days": retention_days,
        "removed": [],
        "kept_disputed": [],
        "kept_fresh": [],
        "errors": [],
    }
    if not root.exists():
        return summary
    if not root.is_dir():
        summary["errors"].append(f"{root} is not a directory")
        return summary

    current_time = time.time() if now is None else float(now)
    retention_seconds = float(retention_days) * 86400.0
    for child in sorted(root.iterdir(), key=lambda item: item.name):
        if child.is_symlink() or not child.is_dir():
            continue
        try:
            if (child / "disputed.lock").exists():
                summary["kept_disputed"].append(child.name)
                continue
            newest = _newest_mtime(child)
            if current_time - newest > retention_seconds:
                shutil.rmtree(child)
                summary["removed"].append(child.name)
            else:
                summary["kept_fresh"].append(child.name)
        except Exception as exc:
            summary["errors"].append(f"{child.name}: {exc}")
    return summary


async def cleanup_loop(
    proofs_dir: str | Path,
    retention_days: float = 7.0,
    interval_hours: float = 6.0,
    *,
    stop_event: asyncio.Event | None = None,
    run_immediately: bool = True,
) -> None:
    """Background loop: run cleanup once, then every interval_hours until stopped."""
    interval_seconds = max(1.0, float(interval_hours) * 3600.0)
    first = True
    while True:
        if not first or run_immediately:
            try:
                summary = run_cleanup_once(proofs_dir, retention_days)
                if summary["removed"]:
                    logger.info(
                        "Proof cleanup removed %d expired folder(s): %s",
                        len(summary["removed"]),
                        ", ".join(summary["removed"]),
                    )
                if summary["errors"]:
                    logger.warning("Proof cleanup errors: %s", summary["errors"])
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Proof cleanup pass failed")
        first = False
        if stop_event is None:
            await asyncio.sleep(interval_seconds)
            continue
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=interval_seconds)
            return
        except asyncio.TimeoutError:
            continue


def main() -> None:  # pragma: no cover - CLI helper
    parser = argparse.ArgumentParser(description="AI referee proof storage cleanup")
    parser.add_argument("--proofs-dir", default="./proofs")
    parser.add_argument("--retention-days", type=float, default=7.0)
    parser.add_argument("--once", action="store_true", help="Run one cleanup pass and exit")
    parser.add_argument("--interval-hours", type=float, default=6.0)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    if args.once:
        summary = run_cleanup_once(args.proofs_dir, args.retention_days)
        print(summary)
    else:
        asyncio.run(cleanup_loop(args.proofs_dir, args.retention_days, args.interval_hours))


if __name__ == "__main__":  # pragma: no cover
    main()
