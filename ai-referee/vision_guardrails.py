"""Module C — mathematical guardrails and the anti-cheat state machine.

* Temporal voting: 7 of 10 consecutive sampled frames must agree before a stat
  update is emitted.
* Monotonicity + sanity checks: cumulative stats cannot drop mid-match or jump
  faster than a per-field rate limit.  Battle Royale lobbies get one authorized
  ``WARMUP -> PLANE_INFIL`` reset.
* Spectator freeze: while a "Spectating" banner is on screen, live stats are
  ignored so teammate kills / damage never count.
* Early quit: ``ACTIVE`` -> main menu / lobby without an end screen flags
  ``EARLY_FORFEIT`` and raises an ``early_forfeit`` signal.
* Twitch EventSub disconnects: a ``stream.offline`` drop longer than 15 seconds
  mid-match raises a ``stream_interrupted`` alert and marks the match
  ``INTERRUPTED_REVIEW``.

This module is pure Python (no OpenCV / network) so every rule is deterministic
and unit-testable with explicit timestamps.
"""

from __future__ import annotations

import copy
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Iterable, Mapping

from vision_templates import (
    CUMULATIVE_FIELDS,
    DEFAULT_FIELD_RANGES,
    DEFAULT_MAX_RATES,
    TIEBREAKER_DAMAGE,
    canonical_game_id,
)

# Match-start presence states shared with match_start_watches (Part 5).
PRESENCE_IDLE = "IDLE"
PRESENCE_OFFLINE = "OFFLINE"
PRESENCE_IN_LOBBY = "IN_LOBBY"
PRESENCE_LIVE_MATCH = "LIVE_MATCH"
PRESENCE_LIVE_WRONG_GAME = "LIVE_WRONG_GAME"
PRESENCE_ACTIVE = "ACTIVE"
PRESENCE_STATES = (
    PRESENCE_IDLE,
    PRESENCE_OFFLINE,
    PRESENCE_IN_LOBBY,
    PRESENCE_LIVE_MATCH,
    PRESENCE_LIVE_WRONG_GAME,
    PRESENCE_ACTIVE,
)
FORMAT_SEPARATE_LOBBY = "separate_lobby"
FORMAT_SAME_LOBBY = "same_lobby"
NO_SHOW_SECONDS = 600.0
HOST_STALL_SECONDS = 300.0

# Game states
WAITING = "WAITING"
WARMUP = "WARMUP"
PLANE_INFIL = "PLANE_INFIL"
ACTIVE = "ACTIVE"
SPECTATING = "SPECTATING"
END_SCREEN = "END_SCREEN"
FINAL = "FINAL"
EARLY_FORFEIT = "EARLY_FORFEIT"
GAME_STATES = (WAITING, WARMUP, PLANE_INFIL, ACTIVE, SPECTATING, END_SCREEN, FINAL, EARLY_FORFEIT)

# Review states (written to match_integrity_states.review_state)
REVIEW_NONE = "NONE"
REVIEW_INTERRUPTED = "INTERRUPTED_REVIEW"
REVIEW_EARLY_FORFEIT = "EARLY_FORFEIT_REVIEW"
REVIEW_STATES = (REVIEW_NONE, REVIEW_INTERRUPTED, REVIEW_EARLY_FORFEIT)

# Signal types added for Module C (Part 2 migration extends the check constraint).
SIGNAL_EARLY_FORFEIT = "early_forfeit"
SIGNAL_STREAM_INTERRUPTED = "stream_interrupted"
SIGNAL_IMPOSSIBLE_SCORE = "impossible_score"

# States in which a Twitch stream drop counts as "mid-match".
MID_MATCH_STATES = frozenset({PLANE_INFIL, ACTIVE, SPECTATING})

# PUBG is the configured game whose kill-race ties use TIEBREAKER_DAMAGE.
_PUBG_GAME_IDS = frozenset({"pubg"})


def iso_utc(timestamp: float | None) -> str | None:
    """ISO-8601 UTC string for an epoch timestamp."""
    if timestamp is None:
        return None
    return datetime.fromtimestamp(float(timestamp), tz=timezone.utc).isoformat()


def route_tiebreaker(game_id: str, kills_a: int | None, kills_b: int | None) -> dict[str, Any]:
    """Route a PUBG kill-race tie through the standard damage tie-breaker.

    Part 3 calls this after both players' final kill scores are known.  When the
    kills are equal, the result tells Part 3 to use ``TIEBREAKER_DAMAGE`` and to
    verify both blind damage submissions against each player's AI-extracted
    ``ai_total_damage_dealt`` (stored on the player's final result).
    """
    game_key = canonical_game_id(str(game_id or "").strip().lower())
    base: dict[str, Any] = {
        "game_id": game_key,
        "rule": TIEBREAKER_DAMAGE,
        "metric": "damage",
        "trigger": "equal_kills",
        "verify_against": "ai_total_damage_dealt",
        "blind_submission_required": True,
    }
    if game_key not in _PUBG_GAME_IDS:
        return {**base, "required": False, "reason": "not_a_pubg_kill_race"}
    if kills_a is None or kills_b is None:
        return {**base, "required": False, "reason": "missing_kills"}
    if int(kills_a) == int(kills_b):
        return {**base, "required": True, "reason": "equal_kills"}
    return {**base, "required": False, "reason": "kills_not_equal"}


# ---------------------------------------------------------------------------
# Temporal voting — 7 of 10 consecutive sampled frames must agree
# ---------------------------------------------------------------------------
class TemporalVoter:
    """Per-key sliding vote window (default 10 frames, 7 must agree)."""

    def __init__(self, *, window_size: int = 10, required: int = 7) -> None:
        window_size = max(1, int(window_size))
        required = max(1, min(int(required), window_size))
        self.window_size = window_size
        self.required = required
        self._windows: dict[str, deque[Any]] = {}
        self._emitted: dict[str, Any] = {}

    def observe(self, key: str, value: Any) -> Any | None:
        """Record one sampled value; return it when the window confirms a change."""
        window = self._windows.setdefault(key, deque(maxlen=self.window_size))
        window.append(value)
        if len(window) < self.window_size:
            return None
        newest = window[-1]
        if sum(1 for item in window if item == newest) < self.required:
            return None
        if key in self._emitted and self._emitted[key] == newest:
            return None
        self._emitted[key] = newest
        return newest

    def last_emitted(self, key: str, default: Any = None) -> Any:
        return self._emitted.get(key, default)

    def window_values(self, key: str) -> list[Any]:
        return list(self._windows.get(key, ()))

    def reset_window(self, key: str | None = None) -> None:
        if key is None:
            self._windows.clear()
        else:
            self._windows.pop(key, None)

    def reset(self, key: str | None = None, *, forget_emitted: bool = False) -> None:
        if key is None:
            self._windows.clear()
            if forget_emitted:
                self._emitted.clear()
        else:
            self._windows.pop(key, None)
            if forget_emitted:
                self._emitted.pop(key, None)

    def snapshot(self) -> dict[str, Any]:
        return {
            "window_size": self.window_size,
            "required": self.required,
            "windows": {key: list(values) for key, values in self._windows.items()},
            "emitted": dict(self._emitted),
        }


# ---------------------------------------------------------------------------
# Monotonicity + sanity guard
# ---------------------------------------------------------------------------
@dataclass
class SanityResult:
    accepted: bool
    value: Any
    previous: Any = None
    reason: str | None = None
    detail: str | None = None


class StatSanityGuard:
    """Cumulative monotonicity, per-second jump limits and value ranges."""

    def __init__(
        self,
        *,
        max_rates: Mapping[str, float] | None = None,
        field_ranges: Mapping[str, Iterable[float]] | None = None,
        cumulative: Iterable[str] = CUMULATIVE_FIELDS,
    ) -> None:
        self.max_rates: dict[str, float] = {**DEFAULT_MAX_RATES}
        if max_rates:
            self.max_rates.update({str(k): float(v) for k, v in max_rates.items()})
        self.field_ranges: dict[str, tuple[float, float]] = {
            key: (float(bounds[0]), float(bounds[1])) for key, bounds in DEFAULT_FIELD_RANGES.items()
        }
        if field_ranges:
            for key, bounds in field_ranges.items():
                if len(list(bounds)) == 2:
                    low, high = list(bounds)
                    self.field_ranges[str(key)] = (float(low), float(high))
        self.cumulative = frozenset(cumulative)
        self._last: dict[str, Any] = {}
        self._last_time: dict[str, float] = {}
        self._active_started_at: float | None = None

    def activate(self, now: float) -> None:
        self._active_started_at = float(now)

    def reset(self, *, now: float | None = None) -> None:
        """Authorized reset (only called for a BR WARMUP -> PLANE_INFIL transition)."""
        self._last.clear()
        self._last_time.clear()
        self._active_started_at = float(now) if now is not None else None

    def last_accepted(self, field_name: str) -> Any:
        return self._last.get(field_name)

    def check(
        self, field_name: str, value: Any, now: float, *, min_elapsed_seconds: float = 1.0
    ) -> SanityResult:
        now = float(now)
        previous = self._last.get(field_name)
        bounds = self.field_ranges.get(field_name)
        if bounds is not None and isinstance(value, (int, float)) and not isinstance(value, bool):
            low, high = bounds
            if value < low or value > high:
                return SanityResult(
                    False, value, previous, "out_of_range",
                    f"{field_name}={value} is outside the allowed range {low:g}..{high:g}",
                )
        if field_name not in self.cumulative:
            # Placement, alive count, clock and weapon tier are not cumulative.
            self._last[field_name] = value
            self._last_time[field_name] = now
            return SanityResult(True, value, previous)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return SanityResult(False, value, previous, "invalid_value", f"{field_name} must be numeric (got {value!r})")
        numeric = value
        baseline = previous if isinstance(previous, (int, float)) and not isinstance(previous, bool) else 0
        if numeric < baseline:
            return SanityResult(
                False, numeric, baseline, "stat_regression",
                f"{field_name} decreased from {baseline} to {numeric} mid-match",
            )
        last_time = self._last_time.get(field_name)
        floor = max(1.0, float(min_elapsed_seconds))
        if last_time is None:
            start = self._active_started_at if self._active_started_at is not None else now
            elapsed = max(floor, now - float(start))
        else:
            elapsed = max(floor, now - float(last_time))
        rate = float(self.max_rates.get(field_name, 60.0))
        delta = numeric - baseline
        max_jump = rate * elapsed
        if delta > max_jump + 1e-9:
            return SanityResult(
                False, numeric, baseline, "impossible_delta",
                f"{field_name} jumped by {delta:g} in {elapsed:.1f}s (max {max_jump:.1f} at {rate:g}/s)",
            )
        self._last[field_name] = numeric
        self._last_time[field_name] = now
        return SanityResult(True, numeric, baseline)

    def snapshot(self) -> dict[str, Any]:
        return {
            "last": dict(self._last),
            "last_time": dict(self._last_time),
            "active_started_at": self._active_started_at,
            "max_rates": dict(self.max_rates),
        }


# ---------------------------------------------------------------------------
# Anti-cheat state machine
# ---------------------------------------------------------------------------
class MatchStateMachine:
    """Per-player match state, voting, sanity checks and anti-cheat flags."""

    def __init__(
        self,
        *,
        game_id: str,
        family: str = "default",
        gamertag: str = "",
        is_br: bool = False,
        spectator_freeze_enabled: bool = True,
        team_size: int = 1,
        max_rates: Mapping[str, float] | None = None,
        field_ranges: Mapping[str, Iterable[float]] | None = None,
        summary_required: Iterable[str] | None = None,
        tiebreaker: Mapping[str, Any] | None = None,
        offline_threshold_seconds: float = 15.0,
        rewind_allowance_seconds: float = 2.0,
        voting_window_size: int = 10,
        voting_required: int = 7,
        now: float = 0.0,
    ) -> None:
        self.game_id = canonical_game_id(game_id)
        self.family = str(family or "default")
        self.gamertag = str(gamertag or "")
        self.is_br = bool(is_br)
        self.team_size = max(1, int(team_size or 1))
        self.spectator_freeze_enabled = bool(spectator_freeze_enabled)
        self.offline_threshold_seconds = max(0.0, float(offline_threshold_seconds))
        # The end-of-match summary comes from frames rewound up to this many
        # seconds before the trigger, so summary checks allow that much delta time.
        self.rewind_allowance_seconds = max(1.0, float(rewind_allowance_seconds))
        self.summary_required = [str(f) for f in (summary_required or [])]
        self.tiebreaker = copy.deepcopy(dict(tiebreaker)) if tiebreaker else None

        self.voter = TemporalVoter(window_size=voting_window_size, required=voting_required)
        self.guard = StatSanityGuard(max_rates=max_rates, field_ranges=field_ranges)

        self.game_state: str = WAITING
        self.review_state: str = REVIEW_NONE
        self.spectator_frozen: bool = False
        self.early_forfeit: bool = False
        self.outcome: str | None = None
        self.stats: dict[str, Any] = {}
        self.summary_stats: dict[str, Any] = {}
        self.final_result: dict[str, Any] | None = None
        self.end_screen_seen: bool = False
        self.reset_used: bool = False
        self.authorized_resets: list[dict[str, Any]] = []
        self.offline_since: float | None = None
        self._offline_started_mid_match: bool = False
        self.offline_seconds: float | None = None
        self.interrupted_at: float | None = None
        self.started_at = float(now)
        self.active_started_at: float | None = None
        self.last_frame_at: float | None = None
        self._raised_signals: set[tuple[Any, ...]] = set()

    # -- event helpers -----------------------------------------------------
    def _state_change(self, old: str, new: str, now: float, reason: str) -> dict[str, Any]:
        return {
            "type": "state_change",
            "from": old,
            "to": new,
            "game_state": new,
            "review_state": self.review_state,
            "reason": reason,
            "at": float(now),
            "at_iso": iso_utc(now),
        }

    def _raise_signal(
        self,
        signal_type: str,
        *,
        severity: str,
        detail: str,
        evidence: Mapping[str, Any],
        now: float,
        source: str = "ai_referee",
        dedupe_key: tuple[Any, ...] | None = None,
    ) -> dict[str, Any] | None:
        key = (signal_type, *(dedupe_key if dedupe_key is not None else (detail,)))
        if key in self._raised_signals:
            return None
        self._raised_signals.add(key)
        return {
            "type": "anti_cheat_signal",
            "signal_type": signal_type,
            "severity": severity,
            "source": source,
            "status": "open",
            "detail": detail,
            "evidence": dict(evidence),
            "observed_at": float(now),
            "observed_at_iso": iso_utc(now),
        }

    def _set_spectator_frozen(self, frozen: bool, now: float, events: list[dict[str, Any]], reason: str) -> None:
        if self.spectator_frozen == frozen:
            return
        self.spectator_frozen = frozen
        events.append(
            {
                "type": "spectator_freeze",
                "frozen": frozen,
                "reason": reason,
                "at": float(now),
                "at_iso": iso_utc(now),
            }
        )

    def _authorized_br_reset(self, now: float, from_state: str, to_state: str, reason: str, events: list[dict[str, Any]]) -> None:
        """One-time authorized reset of warmup stats at the BR plane-in phase."""
        self.reset_used = True
        cleared_stats = dict(self.stats)
        self.voter.reset(forget_emitted=True)
        self.guard.reset(now=None)
        self.stats.clear()
        self.summary_stats.clear()
        self.spectator_frozen = False
        reset_event = {
            "type": "warmup_reset",
            "from": from_state,
            "to": to_state,
            "reason": reason,
            "authorized": True,
            "cleared_stats": cleared_stats,
            "at": float(now),
            "at_iso": iso_utc(now),
        }
        self.authorized_resets.append(copy.deepcopy(reset_event))
        events.append(reset_event)

    # -- screen / phase transitions ---------------------------------------
    def apply_signals(
        self,
        flags: Mapping[str, bool],
        now: float,
        *,
        outcome: str | None = None,
    ) -> list[dict[str, Any]]:
        """Apply OCR/YOLO screen flags for one sampled frame.

        ``flags`` keys: victory, defeat, final_banner, end_screen, spectating,
        main_menu, lobby, warmup, plane_infil, scoreboard_trigger.
        """
        now = float(now)
        self.last_frame_at = now
        events: list[dict[str, Any]] = []

        victory = bool(flags.get("victory"))
        defeat = bool(flags.get("defeat"))
        final_banner = bool(flags.get("final_banner"))
        generic_end = bool(flags.get("end_screen"))
        end_flag = bool(victory or defeat or final_banner or generic_end)
        spectating = bool(flags.get("spectating"))
        main_menu = bool(flags.get("main_menu"))
        lobby = bool(flags.get("lobby"))
        warmup = bool(flags.get("warmup"))
        plane_infil = bool(flags.get("plane_infil"))

        if outcome in {"victory", "defeat"} and self.outcome is None:
            self.outcome = outcome
        elif victory and not defeat and self.outcome is None:
            self.outcome = "victory"
        elif defeat and not victory and self.outcome is None:
            self.outcome = "defeat"

        # 1) End-of-match screen (victory / defeat / FINAL / summary headline)
        if end_flag:
            self.end_screen_seen = True
            if self.game_state != FINAL:
                if self.game_state != END_SCREEN:
                    old = self.game_state
                    self.game_state = END_SCREEN
                    events.append(self._state_change(old, END_SCREEN, now, "end_of_match_screen"))
                    # Clear pending live votes once; summary votes accumulate in their own keys.
                    self.voter.reset_window()
                if self.spectator_frozen:
                    self._set_spectator_frozen(False, now, events, "end_screen")
            return events

        # 2) Spectating banner (after death in BR / tactical shooters)
        if spectating:
            if self.game_state in {WAITING, WARMUP, PLANE_INFIL, ACTIVE}:
                old = self.game_state
                self.game_state = SPECTATING
                events.append(self._state_change(old, SPECTATING, now, "spectating_banner"))
                self.voter.reset_window()
                if self.spectator_freeze_enabled and not self.spectator_frozen:
                    self._set_spectator_frozen(True, now, events, "spectating_banner")
            # END_SCREEN / FINAL / EARLY_FORFEIT / already SPECTATING: ignore
            return events

        # 3) Main menu / lobby (early forfeit only from ACTIVE, no end screen)
        if main_menu or lobby:
            if self.game_state == ACTIVE and not self.end_screen_seen:
                old = self.game_state
                self.game_state = EARLY_FORFEIT
                self.early_forfeit = True
                if self.review_state == REVIEW_NONE:
                    self.review_state = REVIEW_EARLY_FORFEIT
                events.append(self._state_change(old, EARLY_FORFEIT, now, "main_menu_or_lobby_without_end_screen"))
                active_seconds = now - (self.active_started_at if self.active_started_at is not None else now)
                signal = self._raise_signal(
                    SIGNAL_EARLY_FORFEIT,
                    severity="high",
                    detail=(
                        "Player left Active Gameplay for the "
                        f"{'main menu' if main_menu else 'lobby'} without a Victory/Defeat "
                        "or end-of-match screen. Flagged as an Early Forfeit."
                    ),
                    evidence={
                        "from_state": old,
                        "to_screen": "main_menu" if main_menu else "lobby",
                        "end_screen_seen": False,
                        "active_seconds": round(max(0.0, active_seconds), 3),
                        "stats": dict(self.stats),
                        "review_state": self.review_state,
                    },
                    now=now,
                    dedupe_key=("early_forfeit",),
                )
                if signal is not None:
                    events.append(signal)
            # WARMUP / WAITING lobby is normal.  Leaving after spectating or an
            # end screen is not an Early Forfeit, so no other state changes.
            return events

        # 4) Spectating banner gone (respawn / new round) -> back to ACTIVE
        if self.game_state == SPECTATING:
            old = self.game_state
            self.game_state = ACTIVE
            self.voter.reset_window()
            if self.spectator_frozen:
                self._set_spectator_frozen(False, now, events, "spectating_ended")
            events.append(self._state_change(old, ACTIVE, now, "spectating_ended"))
            return events

        # 5) Battle Royale lobby phases: WARMUP and the one-time PLANE_INFIL reset
        if self.is_br and warmup and self.game_state in {WAITING, WARMUP}:
            if self.game_state == WAITING:
                old = self.game_state
                self.game_state = WARMUP
                self.voter.reset_window()
                events.append(self._state_change(old, WARMUP, now, "warmup_lobby"))
            return events

        if self.is_br and plane_infil:
            if self.game_state in {WAITING, WARMUP}:
                old = self.game_state
                label = "WARMUP -> PLANE_INFIL" if old == WARMUP else f"{old} -> PLANE_INFIL"
                self._authorized_br_reset(now, old, PLANE_INFIL, label, events)
                self.game_state = PLANE_INFIL
                events.append(self._state_change(old, PLANE_INFIL, now, "authorized_warmup_reset"))
            elif self.game_state in {ACTIVE, SPECTATING} and not self.end_screen_seen:
                signal = self._raise_signal(
                    SIGNAL_IMPOSSIBLE_SCORE,
                    severity="high",
                    detail=(
                        "Plane-in phase appeared again after the one-time WARMUP -> PLANE_INFIL "
                        "reset was already used. The second reset was blocked."
                    ),
                    evidence={
                        "reason": "unauthorized_reset_blocked",
                        "reset_used": True,
                        "game_state": self.game_state,
                        "stats": dict(self.stats),
                    },
                    now=now,
                    dedupe_key=("unauthorized_reset_blocked",),
                )
                if signal is not None:
                    events.append(signal)
            return events

        # Unrecognized BR phase flags on a non-BR game are ignored, not gameplay.
        if not self.is_br and (warmup or plane_infil):
            return events

        # 6) Gameplay frame (no special banner)
        if self.game_state == WAITING:
            old = self.game_state
            self.game_state = ACTIVE
            self.active_started_at = now
            self.guard.activate(now)
            self.voter.reset_window()
            events.append(self._state_change(old, ACTIVE, now, "gameplay_detected"))
        elif self.game_state == WARMUP:
            old = self.game_state
            if self.is_br and not self.reset_used:
                # Plane-in banner was missed; discard warmup candidates once.
                self._authorized_br_reset(now, old, ACTIVE, "WARMUP -> ACTIVE (warmup discard)", events)
            self.game_state = ACTIVE
            self.active_started_at = now
            self.guard.activate(now)
            self.voter.reset_window()
            events.append(self._state_change(old, ACTIVE, now, "gameplay_detected"))
        elif self.game_state == PLANE_INFIL:
            old = self.game_state
            self.game_state = ACTIVE
            self.active_started_at = now
            self.guard.activate(now)
            events.append(self._state_change(old, ACTIVE, now, "gameplay_detected"))
        return events

    # -- stat observations -------------------------------------------------
    def observe_live(self, field_name: str, value: Any, now: float) -> list[dict[str, Any]]:
        """Vote + sanity-check a live HUD observation.  Only emits in ACTIVE."""
        now = float(now)
        if self.game_state != ACTIVE or not str(field_name or "").strip():
            return []
        key = f"live:{field_name}"
        voted = self.voter.observe(key, value)
        if voted is None:
            return []
        result = self.guard.check(field_name, voted, now)
        if not result.accepted:
            self.voter.reset_window(key)
            signal = self._raise_signal(
                SIGNAL_IMPOSSIBLE_SCORE,
                severity="high",
                detail=f"Live stat sanity check failed ({result.reason}): {result.detail}",
                evidence={
                    "scope": "live",
                    "field": field_name,
                    "previous": result.previous,
                    "proposed": result.value,
                    "reason": result.reason,
                },
                now=now,
                dedupe_key=(field_name, result.value, result.reason, "live"),
            )
            return [signal] if signal is not None else []
        previous = self.stats.get(field_name)
        self.stats[field_name] = voted
        return [
            {
                "type": "score_update",
                "scope": "live",
                "field": field_name,
                "value": voted,
                "previous": previous,
                "at": now,
                "at_iso": iso_utc(now),
            }
        ]

    def observe_summary(self, field_name: str, value: Any, now: float) -> list[dict[str, Any]]:
        """Vote + sanity-check an end-of-match summary observation."""
        now = float(now)
        if self.game_state != END_SCREEN or self.final_result is not None or not str(field_name or "").strip():
            return []
        key = f"summary:{field_name}"
        voted = self.voter.observe(key, value)
        if voted is None:
            return []
        result = self.guard.check(
            field_name, voted, now, min_elapsed_seconds=self.rewind_allowance_seconds
        )
        if not result.accepted:
            self.voter.reset_window(key)
            signal = self._raise_signal(
                SIGNAL_IMPOSSIBLE_SCORE,
                severity="high",
                detail=f"Summary stat sanity check failed ({result.reason}): {result.detail}",
                evidence={
                    "scope": "summary",
                    "field": field_name,
                    "previous": result.previous,
                    "proposed": result.value,
                    "reason": result.reason,
                },
                now=now,
                dedupe_key=(field_name, result.value, result.reason, "summary"),
            )
            return [signal] if signal is not None else []
        previous = self.summary_stats.get(field_name)
        self.summary_stats[field_name] = voted
        return [
            {
                "type": "score_update",
                "scope": "summary",
                "field": field_name,
                "value": voted,
                "previous": previous,
                "at": now,
                "at_iso": iso_utc(now),
            }
        ]

    def missing_summary_fields(self) -> list[str]:
        return [f for f in self.summary_required if f not in self.summary_stats]

    def _derive_outcome(self, final_stats: Mapping[str, Any]) -> str:
        points = final_stats.get("points")
        opponent = final_stats.get("opponent_points")
        if isinstance(points, (int, float)) and isinstance(opponent, (int, float)):
            if points > opponent:
                return "victory"
            if points < opponent:
                return "defeat"
            return "draw"
        placement = final_stats.get("placement")
        if isinstance(placement, (int, float)):
            return "victory" if int(placement) == 1 else "defeat"
        return "completed"

    def _tiebreaker_payload(self, final_stats: Mapping[str, Any]) -> dict[str, Any] | None:
        if not self.tiebreaker:
            return None
        payload = copy.deepcopy(self.tiebreaker)
        rule = str(payload.get("rule") or "")
        if rule == TIEBREAKER_DAMAGE:
            payload.update(
                {
                    "rule": TIEBREAKER_DAMAGE,
                    "metric": "damage",
                    "trigger": "equal_kills",
                    "verify_against": "ai_total_damage_dealt",
                    "ai_total_damage_dealt": final_stats.get("damage"),
                    "blind_submission_required": True,
                }
            )
        return payload

    def finalize(self, now: float, *, outcome: str | None = None, force: bool = False) -> list[dict[str, Any]]:
        """Close the match once the required summary fields are confirmed."""
        now = float(now)
        if self.game_state != END_SCREEN or self.final_result is not None:
            return []
        missing = self.missing_summary_fields()
        if missing and not force:
            return []
        final_stats = {**self.stats, **self.summary_stats}
        final_outcome = outcome or self.outcome or self._derive_outcome(final_stats)
        result: dict[str, Any] = {
            "game_id": self.game_id,
            "family": self.family,
            "gamertag": self.gamertag,
            "outcome": final_outcome,
            "stats": final_stats,
            "live_stats": dict(self.stats),
            "summary_stats": dict(self.summary_stats),
            "summary_complete": not missing,
            "missing_summary_fields": missing,
            "warmup_reset_used": self.reset_used,
            "finalized_at": now,
            "finalized_at_iso": iso_utc(now),
            "tiebreaker": self._tiebreaker_payload(final_stats),
        }
        self.final_result = result
        old = self.game_state
        self.game_state = FINAL
        events: list[dict[str, Any]] = [
            self._state_change(old, FINAL, now, "summary_confirmed" if not missing else "forced_finalize"),
            {"type": "final_result", "final_result": copy.deepcopy(result), "at": now, "at_iso": iso_utc(now)},
        ]
        return events

    # -- Twitch EventSub stream offline / online ---------------------------
    def _is_mid_match(self) -> bool:
        if self.game_state in MID_MATCH_STATES:
            return True
        return self.game_state == END_SCREEN and self.final_result is None

    def handle_stream_offline(self, now: float, *, occurred_at: float | None = None) -> None:
        """Record the start of a Twitch stream drop (no alert yet)."""
        if self.offline_since is None:
            self.offline_since = float(occurred_at if occurred_at is not None else now)
            self._offline_started_mid_match = self._is_mid_match()

    def handle_stream_online(self, now: float, *, occurred_at: float | None = None) -> list[dict[str, Any]]:
        """Clear a stream drop; flag it if the drop was mid-match and passed the limit."""
        events: list[dict[str, Any]] = []
        if self.offline_since is None:
            self._offline_started_mid_match = False
            return events
        start = self.offline_since
        end = float(occurred_at if occurred_at is not None else now)
        duration = max(0.0, end - start)
        started_mid_match = self._offline_started_mid_match
        self.offline_since = None
        self._offline_started_mid_match = False
        # A drop that began before gameplay, or a reconnect after FINAL, must
        # not mark the match INTERRUPTED_REVIEW.
        if (
            duration > self.offline_threshold_seconds + 1e-9
            and started_mid_match
            and self._is_mid_match()
            and self.review_state != REVIEW_INTERRUPTED
        ):
            events.extend(self._mark_interrupted(float(now), start, duration))
        return events

    def check_disconnect(self, now: float) -> list[dict[str, Any]]:
        """Fire the >15 s offline alert once the drop crosses the threshold."""
        now = float(now)
        if self.offline_since is None or self.review_state == REVIEW_INTERRUPTED:
            return []
        elapsed = now - self.offline_since
        if elapsed > self.offline_threshold_seconds + 1e-9 and self._is_mid_match():
            return self._mark_interrupted(now, self.offline_since, elapsed)
        return []

    def _mark_interrupted(self, now: float, offline_since: float, offline_seconds: float) -> list[dict[str, Any]]:
        old_review = self.review_state
        self.review_state = REVIEW_INTERRUPTED
        self.offline_seconds = float(offline_seconds)
        self.interrupted_at = float(now)
        self.offline_since = None
        self._offline_started_mid_match = False
        events: list[dict[str, Any]] = [
            {
                "type": "review_state_change",
                "from": old_review,
                "to": REVIEW_INTERRUPTED,
                "review_state": REVIEW_INTERRUPTED,
                "game_state": self.game_state,
                "reason": "stream_offline_over_threshold",
                "at": float(now),
                "at_iso": iso_utc(now),
            }
        ]
        detail = (
            f"Twitch stream offline for {offline_seconds:.1f}s during the match "
            f"(limit {self.offline_threshold_seconds:g}s). Match marked INTERRUPTED_REVIEW."
        )
        signal = self._raise_signal(
            SIGNAL_STREAM_INTERRUPTED,
            severity="critical",
            source="twitch_helix",
            detail=detail,
            evidence={
                "review_state": REVIEW_INTERRUPTED,
                "game_state": self.game_state,
                "offline_since": iso_utc(offline_since),
                "offline_seconds": round(float(offline_seconds), 3),
                "threshold_seconds": self.offline_threshold_seconds,
                "interrupted_at": iso_utc(now),
            },
            now=now,
            dedupe_key=("stream_interrupted",),
        )
        if signal is not None:
            events.append(signal)
        return events

    # -- snapshot ----------------------------------------------------------
    def snapshot(self) -> dict[str, Any]:
        return {
            "game_id": self.game_id,
            "family": self.family,
            "gamertag": self.gamertag,
            "team_size": self.team_size,
            "is_br": self.is_br,
            "game_state": self.game_state,
            "review_state": self.review_state,
            "spectator_frozen": self.spectator_frozen,
            "early_forfeit": self.early_forfeit,
            "outcome": self.outcome,
            "stats": {**self.stats, **self.summary_stats},
            "live_stats": dict(self.stats),
            "summary_stats": dict(self.summary_stats),
            "missing_summary_fields": self.missing_summary_fields(),
            "final_result": copy.deepcopy(self.final_result),
            "warmup_reset_used": self.reset_used,
            "authorized_resets": copy.deepcopy(self.authorized_resets),
            "end_screen_seen": self.end_screen_seen,
            "offline_since": iso_utc(self.offline_since),
            "offline_seconds": self.offline_seconds,
            "interrupted_at": iso_utc(self.interrupted_at),
            "active_started_at": self.active_started_at,
            "last_frame_at": self.last_frame_at,
            "tiebreaker": copy.deepcopy(self.tiebreaker),
            "voting": {"window_size": self.voter.window_size, "required": self.voter.required},
        }


# ---------------------------------------------------------------------------
# Part 5 — smart 10-minute match start / no-show timer (same vs separate lobby)
# ---------------------------------------------------------------------------
class StartPresenceTracker:
    """Deterministic match-start timer for one H2H or tournament match.

    * Separate-lobby formats (Kill Races): once one player is ``LIVE_MATCH`` (or
      ``ACTIVE``) and the opponent stays idle/offline/wrong-game for 10 minutes,
      ``NO_SHOW_FORFEIT`` is awarded to the ready player.
    * Same-lobby formats (Custom 1v1 / Sports): once one player waits in the
      correct game lobby (``IN_LOBBY``) and the opponent fails to go live in the
      correct game and join the lobby for 10 minutes, ``NO_SHOW_FORFEIT`` is
      awarded. If both gamertags are in the same lobby for more than 5 minutes
      without the match starting, ``HOST_STALL_REVIEW`` is flagged.
    * As soon as the match starts (same lobby: either player in ``LIVE_MATCH`` /
      ``ACTIVE``; separate lobby: both), the timer is cancelled.

    The SQL function ``vision_evaluate_start_watches`` is authoritative in
    production; this tracker mirrors the same rules in pure Python for live
    session state and tests.
    """

    def __init__(
        self,
        *,
        format_kind: str = FORMAT_SEPARATE_LOBBY,
        game_id: str | None = None,
        no_show_seconds: float = NO_SHOW_SECONDS,
        host_stall_seconds: float = HOST_STALL_SECONDS,
        now: float = 0.0,
    ) -> None:
        if format_kind not in (FORMAT_SEPARATE_LOBBY, FORMAT_SAME_LOBBY):
            raise ValueError(f"invalid format_kind: {format_kind!r}")
        self.format_kind = format_kind
        self.game_id = canonical_game_id(game_id) if game_id else None
        self.no_show_seconds = max(0.0, float(no_show_seconds))
        self.host_stall_seconds = max(0.0, float(host_stall_seconds))
        self.states: dict[str, str] = {"player1": PRESENCE_IDLE, "player2": PRESENCE_IDLE}
        self.live_correct_game: dict[str, bool] = {"player1": True, "player2": True}
        self.state_since: dict[str, float] = {"player1": float(now), "player2": float(now)}
        self.first_ready_at: float | None = None
        self.first_ready_slot: str | None = None
        self.both_in_lobby_since: float | None = None
        self.host_stall_flagged_at: float | None = None
        self.status = "MONITORING"
        self.winner_slot: str | None = None
        self.resolution_rule: str | None = None
        self.started_at: float | None = None
        self.awarded_at: float | None = None
        self.last_now = float(now)

    # -- helpers -----------------------------------------------------------
    @staticmethod
    def _slot(player_slot: str) -> str:
        slot = str(player_slot or "").strip().lower()
        if slot in ("player1", "player_1", "p1", "1", "a"):
            return "player1"
        if slot in ("player2", "player_2", "p2", "2", "b"):
            return "player2"
        raise ValueError(f"invalid player_slot: {player_slot!r}")

    @staticmethod
    def _other(slot: str) -> str:
        return "player2" if slot == "player1" else "player1"

    def _is_ready(self, slot: str) -> bool:
        if not self.live_correct_game.get(slot, True):
            return False
        state = self.states.get(slot, PRESENCE_IDLE)
        if self.format_kind == FORMAT_SAME_LOBBY:
            return state == PRESENCE_IN_LOBBY
        return state in (PRESENCE_LIVE_MATCH, PRESENCE_ACTIVE)

    def _started(self) -> bool:
        p1 = self.states["player1"] in (PRESENCE_LIVE_MATCH, PRESENCE_ACTIVE) and self.live_correct_game["player1"]
        p2 = self.states["player2"] in (PRESENCE_LIVE_MATCH, PRESENCE_ACTIVE) and self.live_correct_game["player2"]
        if self.format_kind == FORMAT_SAME_LOBBY:
            return p1 or p2
        return p1 and p2

    def _clear_timers(self) -> None:
        self.first_ready_at = None
        self.first_ready_slot = None
        self.both_in_lobby_since = None

    def deadline(self) -> float | None:
        if self.status in ("NO_SHOW_AWARDED", "CANCELLED"):
            return None
        if self.first_ready_at is not None:
            return self.first_ready_at + self.no_show_seconds
        return None

    # -- public API --------------------------------------------------------
    def report(
        self,
        player_slot: str,
        state: str,
        *,
        now: float,
        live_correct_game: bool | None = None,
        game_id: str | None = None,
    ) -> dict[str, Any]:
        """Record one player's presence state and re-evaluate the timers."""
        slot = self._slot(player_slot)
        normalized = str(state or "").strip().upper()
        if normalized not in PRESENCE_STATES:
            raise ValueError(f"invalid presence state: {state!r}")
        ts = float(now)
        self.last_now = ts
        if game_id:
            self.game_id = canonical_game_id(game_id)
        if self.status in ("NO_SHOW_AWARDED", "CANCELLED"):
            return {**self.snapshot(ts), "ignored": True}
        if self.states[slot] != normalized:
            self.states[slot] = normalized
            self.state_since[slot] = ts
        if live_correct_game is not None:
            self.live_correct_game[slot] = bool(live_correct_game)
        if normalized == PRESENCE_LIVE_WRONG_GAME:
            self.live_correct_game[slot] = False
        elif normalized == PRESENCE_LIVE_MATCH and live_correct_game is None and not self.live_correct_game[slot]:
            # A later correct-game LIVE_MATCH clears an earlier wrong-game flag
            # unless the caller explicitly says it is still wrong.
            self.live_correct_game[slot] = self.live_correct_game[slot] if self.states[slot] == PRESENCE_LIVE_WRONG_GAME else True
        return self.evaluate(ts)

    def evaluate(self, now: float) -> dict[str, Any]:
        ts = float(now)
        self.last_now = ts
        if self.status in ("NO_SHOW_AWARDED", "CANCELLED"):
            return self.snapshot(ts)
        if self._started():
            self.status = "CANCELLED"
            self.started_at = ts
            self._clear_timers()
            return self.snapshot(ts)

        ready = {slot: self._is_ready(slot) for slot in ("player1", "player2")}
        if self.format_kind == FORMAT_SAME_LOBBY:
            if ready["player1"] and ready["player2"]:
                self.first_ready_at = None
                self.first_ready_slot = None
                if self.both_in_lobby_since is None:
                    self.both_in_lobby_since = ts
                if (
                    self.host_stall_flagged_at is None
                    and ts - self.both_in_lobby_since >= self.host_stall_seconds
                ):
                    self.host_stall_flagged_at = ts
                    self.status = "HOST_STALL_REVIEW"
                return self.snapshot(ts)
            self.both_in_lobby_since = None
            if ready["player1"] or ready["player2"]:
                winner = "player1" if ready["player1"] else "player2"
                if self.first_ready_at is None:
                    self.first_ready_at = ts
                    self.first_ready_slot = winner
                elif self.first_ready_slot is None:
                    self.first_ready_slot = winner
                if ts - self.first_ready_at >= self.no_show_seconds:
                    self._award(winner, ts)
            else:
                self.first_ready_at = None
                self.first_ready_slot = None
            return self.snapshot(ts)

        # Separate lobby (Kill Races).
        self.both_in_lobby_since = None
        winner = None
        if ready["player1"] and not ready["player2"]:
            winner = "player1"
        elif ready["player2"] and not ready["player1"]:
            winner = "player2"
        if winner is not None:
            if self.first_ready_at is None:
                self.first_ready_at = ts
                self.first_ready_slot = winner
            elif self.first_ready_slot is None:
                self.first_ready_slot = winner
            if ts - self.first_ready_at >= self.no_show_seconds:
                self._award(winner, ts)
        else:
            self.first_ready_at = None
            self.first_ready_slot = None
        return self.snapshot(ts)

    def _award(self, winner: str, now: float) -> None:
        self.status = "NO_SHOW_AWARDED"
        self.winner_slot = winner
        self.resolution_rule = "NO_SHOW_FORFEIT"
        self.awarded_at = now
        self._clear_timers()

    def snapshot(self, now: float | None = None) -> dict[str, Any]:
        ts = float(self.last_now if now is None else now)
        deadline = self.deadline()
        return {
            "format_kind": self.format_kind,
            "game_id": self.game_id,
            "player_1_state": self.states["player1"],
            "player_2_state": self.states["player2"],
            "player_1_live_correct_game": self.live_correct_game["player1"],
            "player_2_live_correct_game": self.live_correct_game["player2"],
            "status": self.status,
            "winner_slot": self.winner_slot,
            "resolution_rule": self.resolution_rule,
            "no_show_forfeit": self.status == "NO_SHOW_AWARDED",
            "host_stall_review": self.status == "HOST_STALL_REVIEW",
            "first_ready_slot": self.first_ready_slot,
            "first_ready_at": iso_utc(self.first_ready_at),
            "no_show_deadline": iso_utc(deadline),
            "no_show_seconds_remaining": round(max(0.0, deadline - ts), 3) if deadline is not None else None,
            "both_in_lobby_since": iso_utc(self.both_in_lobby_since),
            "host_stall_flagged_at": iso_utc(self.host_stall_flagged_at),
            "started_at": iso_utc(self.started_at),
            "awarded_at": iso_utc(self.awarded_at),
            "now": iso_utc(ts),
        }
