"""Unit tests for proof screenshots, dispute locks and 7-day cleanup."""

from __future__ import annotations

import asyncio
import os
import time

import cv2
import numpy as np
import pytest

from cleanup_worker import (
    ProofRecorder,
    cleanup_loop,
    match_proof_dir,
    run_cleanup_once,
    validate_match_id,
)


def _image(value: int = 128) -> np.ndarray:
    img = np.full((480, 640, 3), value, dtype=np.uint8)
    cv2.putText(img, "PROOF", (40, 240), cv2.FONT_HERSHEY_SIMPLEX, 2.0, (255, 255, 255), 4)
    return img


@pytest.mark.parametrize("bad", ["../evil", "a/b", "..", "", "x" * 81, ".hidden", "a..b", "bad id"])
def test_validate_match_id_rejects_unsafe_values(bad):
    with pytest.raises(ValueError):
        validate_match_id(bad)


def test_validate_match_id_accepts_safe_values():
    assert validate_match_id("match_123-abc.v2") == "match_123-abc.v2"


def test_proof_recorder_saves_compressed_jpg_and_tracks_paths(tmp_path):
    recorder = ProofRecorder("match_1", tmp_path / "proofs", jpeg_quality=70, max_width=320)
    path = recorder.save_frame(_image(), "final scoreboard!", timestamp=1_700_000_000.0)
    assert path is not None
    file_path = recorder.folder / os.path.basename(path)
    assert file_path.is_file() and file_path.suffix == ".jpg"
    assert os.path.isabs(path)
    data = file_path.stat().st_size
    assert 0 < data < 500_000  # compressed JPEG
    decoded = cv2.imread(str(file_path))
    assert decoded is not None and max(decoded.shape[:2]) <= 320
    assert recorder.proof_paths() == [path]
    # save_once is idempotent per key.
    path2 = recorder.save_once("gt", _image(50), "gamertag_check", timestamp=1.0)
    path3 = recorder.save_once("gt", _image(200), "gamertag_check", timestamp=2.0)
    assert path2 == path3
    assert recorder.get_once_path("gt") == path2
    assert recorder.get_once_path("missing") is None
    assert len(recorder.proof_paths()) == 2


def test_proof_recorder_rejects_empty_frame(tmp_path):
    recorder = ProofRecorder("match_1", tmp_path)
    assert recorder.save_frame(np.zeros((0, 0, 3), dtype=np.uint8), "empty") is None


def test_proof_recorder_roi_crop(tmp_path):
    recorder = ProofRecorder("match_roi", tmp_path, max_width=2000)
    frame = np.zeros((100, 200, 3), dtype=np.uint8)
    frame[0:50, 0:100] = (0, 0, 255)
    path = recorder.save_frame(frame, "roi", roi={"x": 0.0, "y": 0.0, "w": 0.5, "h": 0.5})
    decoded = cv2.imread(path)
    assert decoded.shape[:2] == (50, 100)
    assert decoded[..., 2].mean() > 200  # red channel preserved


def test_lock_dispute_creates_lock_file(tmp_path):
    recorder = ProofRecorder("disputed_match", tmp_path)
    lock_path = recorder.lock_dispute("Player 2 disputes the final round")
    assert recorder.is_disputed_locked()
    assert lock_path.endswith("disputed.lock")
    text = recorder.disputed_lock_path.read_text(encoding="utf-8")
    assert "disputed_match" in text and "Player 2 disputes" in text


def test_cleanup_deletes_old_folders_keeps_fresh_and_disputed(tmp_path):
    root = tmp_path / "proofs"
    old_time = time.time() - 8 * 86400
    fresh_time = time.time() - 1 * 86400
    for name, ts in [("old_match", old_time), ("fresh_match", fresh_time), ("disputed_match", old_time)]:
        folder = root / name
        folder.mkdir(parents=True)
        proof = folder / "final.jpg"
        proof.write_bytes(b"jpeg")
        os.utime(proof, (ts, ts))
        os.utime(folder, (ts, ts))
    (root / "disputed_match" / "disputed.lock").write_text("{}", encoding="utf-8")
    # A symlink to a directory outside proofs must be ignored, never followed/deleted.
    outside = tmp_path / "outside_dir"
    outside.mkdir()
    (outside / "keep.txt").write_text("keep", encoding="utf-8")
    os.symlink(outside, root / "link_match")

    summary = run_cleanup_once(root, retention_days=7)
    assert summary["removed"] == ["old_match"]
    assert set(summary["kept_fresh"]) == {"fresh_match"}
    assert summary["kept_disputed"] == ["disputed_match"]
    assert not (root / "old_match").exists()
    assert (root / "fresh_match").exists()
    assert (root / "disputed_match" / "disputed.lock").exists()
    assert (outside / "keep.txt").exists()


def test_cleanup_uses_newest_mtime_in_folder(tmp_path):
    root = tmp_path / "proofs"
    folder = root / "partly_old"
    folder.mkdir(parents=True)
    old = time.time() - 10 * 86400
    for name in ("a.jpg", "b.jpg"):
        path = folder / name
        path.write_bytes(b"x")
        os.utime(path, (old, old))
    os.utime(folder, (old, old))
    newest = folder / "b.jpg"
    os.utime(newest, None)  # now fresh -> folder kept
    summary = run_cleanup_once(root, retention_days=7)
    assert summary["removed"] == []
    assert "partly_old" in summary["kept_fresh"]


def test_cleanup_missing_root_is_safe(tmp_path):
    summary = run_cleanup_once(tmp_path / "does_not_exist")
    assert summary["removed"] == [] and summary["errors"] == []


def test_cleanup_loop_runs_and_stops(tmp_path):
    root = tmp_path / "proofs"
    folder = root / "expired"
    folder.mkdir(parents=True)
    old = time.time() - 9 * 86400
    os.utime(folder, (old, old))

    async def scenario():
        stop_event = asyncio.Event()
        task = asyncio.create_task(
            cleanup_loop(root, retention_days=7, interval_hours=0.001, stop_event=stop_event)
        )
        await asyncio.sleep(0.15)
        assert not folder.exists()
        stop_event.set()
        await asyncio.wait_for(task, timeout=1.0)

    asyncio.run(scenario())


def test_match_proof_dir_blocks_traversal(tmp_path):
    with pytest.raises(ValueError):
        match_proof_dir(tmp_path, "../escape")
