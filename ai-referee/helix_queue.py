"""Lightweight process-wide Twitch Helix rate-limit queue.

Twitch clips and stream-marker creation are throttled through one token-bucket
queue so simultaneous Bracket Tournament starts (many players, one start
minute) never burst ``POST /helix/clips`` or ``POST /helix/streams/markers``
past the Twitch API limits.  Every call runs synchronously in the caller's
thread after it reserves a token; no background worker is required.

Configuration (environment):
  * ``TWITCH_RATE_LIMIT_CAPACITY``       burst size (default 8)
  * ``TWITCH_RATE_LIMIT_REFILL_PER_SEC`` sustained rate (default 4 per second)

The defaults are deliberately conservative for a single referee process while
still fast enough for a full bracket start.  Unit tests can inject a clock and
sleep function to run without real waiting.
"""

from __future__ import annotations

import os
import threading
import time
from typing import Any, Callable


def _env_float(name: str, default: float, *, minimum: float = 0.0) -> float:
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        value = float(str(raw).strip())
    except ValueError:
        return default
    return value if value >= minimum else default


class HelixRateQueue:
    """Thread-safe token bucket + FIFO-friendly scheduler for Helix writes."""

    def __init__(
        self,
        *,
        capacity: int | None = None,
        refill_per_sec: float | None = None,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        cap = int(capacity if capacity is not None else _env_float("TWITCH_RATE_LIMIT_CAPACITY", 8.0, minimum=1.0))
        rate = float(
            refill_per_sec
            if refill_per_sec is not None
            else _env_float("TWITCH_RATE_LIMIT_REFILL_PER_SEC", 4.0, minimum=0.01)
        )
        self.capacity = max(1, cap)
        self.refill_per_sec = max(0.01, rate)
        self._clock = clock
        self._sleep = sleep
        self._lock = threading.Lock()
        self._tokens = float(self.capacity)
        self._last_refill = float(self._clock())
        self.calls = 0
        self.wait_seconds = 0.0
        self.peak_waiters = 0
        self._waiters = 0

    def _refill_locked(self, now: float) -> None:
        elapsed = max(0.0, now - self._last_refill)
        if elapsed > 0:
            self._tokens = min(float(self.capacity), self._tokens + elapsed * self.refill_per_sec)
            self._last_refill = now

    def acquire(self, tokens: float = 1.0) -> float:
        """Reserve ``tokens`` (default 1) and return the seconds spent waiting."""
        need = max(0.0, float(tokens))
        waited = 0.0
        with self._lock:
            self._waiters += 1
            self.peak_waiters = max(self.peak_waiters, self._waiters)
        try:
            while True:
                with self._lock:
                    now = float(self._clock())
                    self._refill_locked(now)
                    if self._tokens >= need:
                        self._tokens -= need
                        self.calls += 1
                        self.wait_seconds += waited
                        return waited
                    missing = need - self._tokens
                    delay = missing / self.refill_per_sec
                # Sleep outside the lock; another caller may refill first, so
                # loops re-check under the lock instead of trusting one sleep.
                self._sleep(max(0.001, min(delay, 1.0)))
                waited += max(0.001, min(delay, 1.0))
        finally:
            with self._lock:
                self._waiters -= 1

    def run(self, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        """Wait for one queue slot, then run ``fn(*args, **kwargs)``."""
        self.acquire(1.0)
        return fn(*args, **kwargs)

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "capacity": self.capacity,
                "refill_per_sec": self.refill_per_sec,
                "tokens": round(self._tokens, 3),
                "calls": self.calls,
                "wait_seconds": round(self.wait_seconds, 3),
                "peak_waiters": self.peak_waiters,
                "queued": max(0, self._waiters),
            }


_queue_lock = threading.Lock()
_queue_singleton: HelixRateQueue | None = None


def get_helix_rate_queue() -> HelixRateQueue:
    """Return the process-wide Helix write queue (created on first use)."""
    global _queue_singleton
    with _queue_lock:
        if _queue_singleton is None:
            _queue_singleton = HelixRateQueue()
        return _queue_singleton


def reset_helix_rate_queue(queue: HelixRateQueue | None = None) -> HelixRateQueue | None:
    """Replace the process-wide queue (tests) and return the previous one."""
    global _queue_singleton
    with _queue_lock:
        previous = _queue_singleton
        _queue_singleton = queue
        return previous
