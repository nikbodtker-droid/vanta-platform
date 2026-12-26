"""Automatic CUDA / CPU device detection for the AI worker.

The worker runs on a $0 Windows laptop (CPU only) and on a RunPod CUDA GPU pod
with the same code.  ``resolve_use_gpu`` checks ``torch.cuda.is_available()``
once (unless ``AI_DEVICE=cpu`` forces CPU mode) and falls back cleanly to CPU
when PyTorch or CUDA is not available.  Startup logs print ``CUDA GPU`` or
``CPU Fallback`` for both PaddleOCR and YOLOv8.
"""

from __future__ import annotations

import functools
import logging
import os
import threading
from dataclasses import dataclass
from typing import Any

logger = logging.getLogger("ai_referee.hardware")
_CACHE_LOCK = threading.Lock()


@dataclass(frozen=True)
class HardwareInfo:
    cuda_available: bool
    device_name: str | None = None
    torch_version: str | None = None
    reason: str = ""

    @property
    def label(self) -> str:
        return "CUDA GPU" if self.cuda_available else "CPU Fallback"


@functools.lru_cache(maxsize=1)
def _detect_cuda_cached() -> HardwareInfo:
    forced = (os.environ.get("AI_DEVICE") or "auto").strip().lower()
    if forced in {"cpu", "false", "0", "no", "off"}:
        return HardwareInfo(False, None, None, "AI_DEVICE forces CPU")
    try:
        import torch  # type: ignore
    except Exception as exc:  # pragma: no cover - depends on host packages
        return HardwareInfo(False, None, None, f"PyTorch unavailable: {exc}")
    try:
        available = bool(torch.cuda.is_available())
        name = torch.cuda.get_device_name(0) if available else None
        version = str(getattr(torch, "__version__", "") or "") or None
    except Exception as exc:  # pragma: no cover - broken driver
        return HardwareInfo(False, None, getattr(torch, "__version__", None), f"CUDA check failed: {exc}")
    if not available:
        return HardwareInfo(False, None, version, "torch.cuda.is_available() is False")
    return HardwareInfo(True, name, version, "torch.cuda.is_available() is True")


def reset_hardware_cache() -> None:
    """Clear cached detection (tests / driver changes)."""
    with _CACHE_LOCK:
        _detect_cuda_cached.cache_clear()


def detect_hardware(*, refresh: bool = False) -> HardwareInfo:
    if refresh:
        reset_hardware_cache()
    return _detect_cuda_cached()


def resolve_use_gpu(preference: bool | None = None) -> bool:
    """Return True when CUDA should be used.

    ``preference``:
      * ``None`` -> automatic: CUDA when ``torch.cuda.is_available()`` else CPU.
      * ``True`` -> request CUDA, but still fall back to CPU when unavailable.
      * ``False`` -> explicit CPU mode.

    ``AI_DEVICE=cpu`` always forces CPU mode.
    """
    forced = (os.environ.get("AI_DEVICE") or "auto").strip().lower()
    if forced in {"cpu", "false", "0", "no", "off"}:
        return False
    if preference is False:
        return False
    return detect_hardware().cuda_available


def device_label(use_gpu: bool) -> str:
    return "CUDA GPU" if use_gpu else "CPU Fallback"


def resolve_yolo_device(preference: bool | None = None) -> str:
    return "cuda" if resolve_use_gpu(preference) else "cpu"


def env_gpu_preference(name: str) -> bool | None:
    """Parse a tri-state GPU env var (auto/unset -> None, cuda/true -> True, cpu/false -> False)."""
    raw = (os.environ.get(name) or "").strip().lower()
    if not raw or raw in {"auto", "detect"}:
        return None
    if raw in {"cuda", "gpu", "1", "true", "yes", "on"}:
        return True
    if raw in {"cpu", "0", "false", "no", "off"}:
        return False
    return None


def hardware_summary(ocr_preference: bool | None = None, yolo_preference: bool | None = None) -> dict[str, Any]:
    info = detect_hardware()
    ocr_gpu = resolve_use_gpu(ocr_preference)
    if yolo_preference is None:
        yolo_preference = env_gpu_preference("VISION_YOLO_GPU")
    yolo_gpu = resolve_use_gpu(yolo_preference)
    return {
        "cuda_available": info.cuda_available,
        "device_name": info.device_name,
        "torch_version": info.torch_version,
        "detection": info.reason,
        "ocr_device": device_label(ocr_gpu),
        "yolo_device": device_label(yolo_gpu),
        "ocr_use_gpu": ocr_gpu,
        "yolo_use_gpu": yolo_gpu,
    }


def log_startup_hardware(
    ocr_preference: bool | None = None,
    *,
    yolo_preference: bool | None = None,
    logger_override: logging.Logger | None = None,
) -> dict[str, Any]:
    """Log the active OCR and YOLOv8 devices on startup."""
    out = logger_override or logger
    summary = hardware_summary(ocr_preference, yolo_preference)
    detail = f" ({summary['device_name']})" if summary.get("device_name") else ""
    out.info(
        "VANTA AI worker hardware: PaddleOCR/OCR=%s%s | YOLOv8=%s | torch CUDA available=%s",
        summary["ocr_device"],
        detail,
        summary["yolo_device"],
        summary["cuda_available"],
    )
    if not summary["cuda_available"]:
        out.info("No CUDA GPU detected; using CPU Fallback (%s).", summary.get("detection") or "CPU mode")
    return summary
