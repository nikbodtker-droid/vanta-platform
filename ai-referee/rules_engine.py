"""Dynamic match rules engine.

The website sends a generic ``wager_config`` object at match start.  Supported
match types:

  first_to_target  : {"type": "first_to_target", "metric": "kills", "target": 15}
  highest_total    : {"type": "highest_total", "metric": "kills",
                      "tie_breakers": [{"metric": "damage", "direction": "higher"}]}
  lowest_total     : {"type": "lowest_total", "metrics": ["deaths", "placement"],
                      "tie_breakers": [{"metric": "damage", "direction": "higher"}]}
  weighted_points  : {"type": "weighted_points",
                      "weights": {"pts": 1, "reb": 1.2, "ast": 1.5},
                      "tie_breakers": [{"metric": "pts", "direction": "higher"}]}
  team_round_match : {"type": "team_round_match", "rounds_to_win": 4,
                      "win_by_two": true, "round_metric": "round_score"}

All metrics arrive already confidence-gated, temporally smoothed and locked
by the stream worker.  This module is pure logic and does no I/O.
"""

from __future__ import annotations

import math
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Literal

Slot = Literal["player1", "player2"]
SLOTS: tuple[str, str] = ("player1", "player2")
SUPPORTED_TYPES = {
    "first_to_target",
    "highest_total",
    "lowest_total",
    "weighted_points",
    "team_round_match",
}


class WagerConfigError(ValueError):
    """Raised when wager_config is invalid; reported as HTTP 422 by the API."""


def iso_time(timestamp: float | None) -> str | None:
    if timestamp is None:
        return None
    return datetime.fromtimestamp(float(timestamp), tz=timezone.utc).isoformat().replace("+00:00", "Z")


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def _as_number(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if _is_number(value):
        return float(value)
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return None
    return parsed if math.isfinite(parsed) else None


@dataclass
class RuleEvaluation:
    wager_type: str
    final: bool
    winner_slot: str | None
    reason: str
    confidence: float
    progress_fraction: float
    scores: dict[str, dict[str, float]]
    tie_breakers_applied: list[str] = field(default_factory=list)
    verified_at: float | None = None
    first_reached_at: dict[str, float | None] = field(default_factory=dict)
    details: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "wager_type": self.wager_type,
            "final": self.final,
            "winner_slot": self.winner_slot,
            "reason": self.reason,
            "confidence": round(float(self.confidence), 4),
            "progress_fraction": round(float(self.progress_fraction), 4),
            "scores": self.scores,
            "tie_breakers_applied": list(self.tie_breakers_applied),
            "verified_at": iso_time(self.verified_at),
            "first_reached_at": {
                slot: iso_time(value) for slot, value in self.first_reached_at.items()
            },
            "details": self.details,
        }


class RulesEngine:
    """Stateful per-match evaluator.  Create one instance for each active match."""

    def __init__(self, config: dict[str, Any]) -> None:
        if not isinstance(config, dict):
            raise WagerConfigError("wager_config must be a JSON object")
        self.raw: dict[str, Any] = dict(config)
        wager_type = config.get("type")
        if wager_type not in SUPPORTED_TYPES:
            raise WagerConfigError(
                f"wager_config.type must be one of {sorted(SUPPORTED_TYPES)}; got {wager_type!r}"
            )
        self.wager_type: str = str(wager_type)
        self.tie_breakers: list[dict[str, str]] = []
        self.metric: str | None = None
        self.metrics: list[str] = []
        self.target: float | None = None
        self.weights: dict[str, float] = {}
        self.rounds_to_win: int | None = None
        self.win_by_two: bool = True
        self.round_metric: str = "round_score"
        self.contract_type: str | None = None
        self.target_points: float | None = None

        self._validate()
        self._reached_at: dict[str, float | None] = {slot: None for slot in SLOTS}
        self._reached_conf: dict[str, float] = {slot: 0.0 for slot in SLOTS}
        self._reached_value: dict[str, float | None] = {slot: None for slot in SLOTS}
        self._simultaneous_tie: bool = False
        self._locked: RuleEvaluation | None = None

    # ------------------------------------------------------------------
    # Validation
    # ------------------------------------------------------------------
    def _normalize_tie_breakers(
        self, raw: Any, default_direction: str
    ) -> list[dict[str, str]]:
        if raw is None:
            return []
        if not isinstance(raw, list):
            raise WagerConfigError("tie_breakers must be a list")
        result: list[dict[str, str]] = []
        for index, entry in enumerate(raw):
            if isinstance(entry, str):
                metric = entry.strip()
                direction = default_direction
            elif isinstance(entry, dict):
                metric = str(entry.get("metric", "")).strip()
                direction = str(entry.get("direction", default_direction)).strip().lower()
            else:
                raise WagerConfigError(f"tie_breakers[{index}] must be a metric name or object")
            if not metric:
                raise WagerConfigError(f"tie_breakers[{index}] is missing metric")
            if direction not in {"higher", "lower"}:
                raise WagerConfigError(f"tie_breakers[{index}].direction must be 'higher' or 'lower'")
            result.append({"metric": metric, "direction": direction})
        return result

    def _validate(self) -> None:
        if self.wager_type == "first_to_target":
            metric = str(self.raw.get("metric", "")).strip()
            if not metric:
                raise WagerConfigError("first_to_target requires metric")
            target = _as_number(self.raw.get("target"))
            if target is None or target <= 0:
                raise WagerConfigError("first_to_target requires a positive numeric target")
            self.metric = metric
            self.metrics = [metric]
            self.target = target
            self.tie_breakers = self._normalize_tie_breakers(self.raw.get("tie_breakers"), "higher")
            self.contract_type = self._normalize_contract_type(self.raw.get("contract_type"))
            return

        if self.wager_type in {"highest_total", "lowest_total"}:
            metric = self.raw.get("metric")
            metrics = self.raw.get("metrics")
            selected: list[str] = []
            if isinstance(metric, str) and metric.strip():
                selected = [metric.strip()]
            elif isinstance(metrics, list) and metrics:
                selected = [str(item).strip() for item in metrics if str(item).strip()]
            if not selected:
                raise WagerConfigError(f"{self.wager_type} requires metric or a non-empty metrics list")
            self.metrics = list(dict.fromkeys(selected))
            self.metric = self.metrics[0] if len(self.metrics) == 1 else None
            default_direction = "higher" if self.wager_type == "highest_total" else "lower"
            self.tie_breakers = self._normalize_tie_breakers(
                self.raw.get("tie_breakers"), default_direction
            )
            target = _as_number(self.raw.get("target"))
            if self.raw.get("target") is not None and (target is None or target <= 0):
                raise WagerConfigError("target must be a positive number when provided")
            self.target = target
            self.contract_type = self._normalize_contract_type(self.raw.get("contract_type"))
            return

        if self.wager_type == "weighted_points":
            weights = self.raw.get("weights")
            if not isinstance(weights, dict) or not weights:
                raise WagerConfigError("weighted_points requires a non-empty weights object")
            parsed_weights: dict[str, float] = {}
            for key, value in weights.items():
                metric = str(key).strip()
                weight = _as_number(value)
                if not metric or weight is None:
                    raise WagerConfigError(f"weights[{key!r}] must be a finite number")
                parsed_weights[metric] = weight
            self.weights = parsed_weights
            self.metrics = list(parsed_weights.keys())
            self.tie_breakers = self._normalize_tie_breakers(self.raw.get("tie_breakers"), "higher")
            target_points = _as_number(self.raw.get("target_points"))
            if self.raw.get("target_points") is not None and (
                target_points is None or target_points <= 0
            ):
                raise WagerConfigError("target_points must be a positive number when provided")
            self.target_points = target_points
            self.contract_type = self._normalize_contract_type(self.raw.get("contract_type"))
            return

        if self.wager_type == "team_round_match":
            rounds = self.raw.get("rounds_to_win")
            if isinstance(rounds, bool) or not isinstance(rounds, (int, float)) or int(rounds) != rounds:
                raise WagerConfigError("team_round_match requires integer rounds_to_win")
            if not 1 <= int(rounds) <= 50:
                raise WagerConfigError("rounds_to_win must be between 1 and 50")
            self.rounds_to_win = int(rounds)
            win_by_two = self.raw.get("win_by_two", True)
            if not isinstance(win_by_two, bool):
                raise WagerConfigError("win_by_two must be true or false")
            self.win_by_two = win_by_two
            round_metric = str(self.raw.get("round_metric", "round_score")).strip()
            if not round_metric:
                raise WagerConfigError("round_metric cannot be empty")
            self.round_metric = round_metric
            self.metric = round_metric
            self.metrics = [round_metric]
            return

    def _normalize_contract_type(self, value: Any) -> str | None:
        if value is None:
            return None
        text = str(value).strip().lower().replace("-", "_").replace(" ", "_")
        return text or None

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------
    @property
    def required_metrics(self) -> list[str]:
        return list(self.metrics)

    @staticmethod
    def _slot_metrics(metrics: dict[str, dict[str, Any]] | None, slot: str) -> dict[str, float]:
        raw = (metrics or {}).get(slot) or {}
        result: dict[str, float] = {}
        for key, value in raw.items():
            number = _as_number(value)
            if number is not None:
                result[str(key)] = number
        return result

    @staticmethod
    def _slot_conf(confidences: dict[str, Any] | None, slot: str) -> float:
        value = _as_number((confidences or {}).get(slot))
        if value is None:
            return 0.0
        return max(0.0, min(1.0, value))

    @staticmethod
    def _pick(a: float, b: float, direction: str) -> str | None:
        if abs(a - b) <= 1e-9:
            return None
        if direction == "higher":
            return "player1" if a > b else "player2"
        return "player1" if a < b else "player2"

    def _apply_tie_breakers(
        self,
        slot_metrics: dict[str, dict[str, float]],
        applied: list[str],
        missing: list[str],
    ) -> str | None:
        for breaker in self.tie_breakers:
            metric = breaker["metric"]
            direction = breaker["direction"]
            a = slot_metrics["player1"].get(metric)
            b = slot_metrics["player2"].get(metric)
            if a is None or b is None:
                missing.append(metric)
                continue
            winner = self._pick(a, b, direction)
            if winner is not None:
                applied.append(f"{metric}:{direction}")
                return winner
        return None

    def _evaluate_first_to_target(
        self,
        metrics: dict[str, dict[str, Any]],
        confidences: dict[str, Any] | None,
        match_ended: bool,
        timestamp: float,
    ) -> RuleEvaluation:
        assert self.metric is not None and self.target is not None
        metric = self.metric
        target = self.target
        slot_metrics = {slot: self._slot_metrics(metrics, slot) for slot in SLOTS}
        for slot in SLOTS:
            value = slot_metrics[slot].get(metric)
            if value is not None and value >= target:
                if self._reached_at[slot] is None:
                    self._reached_at[slot] = timestamp
                    self._reached_conf[slot] = self._slot_conf(confidences, slot)
                    self._reached_value[slot] = value

        values = {slot: slot_metrics[slot].get(metric) for slot in SLOTS}
        progress = max(
            [min(1.0, max(0.0, (value or 0.0) / target)) for value in values.values()] or [0.0]
        )
        scores = {
            slot: ({metric: values[slot]} if values[slot] is not None else {}) for slot in SLOTS
        }
        first_reached = {slot: self._reached_at[slot] for slot in SLOTS}

        def make(
            final: bool,
            winner: str | None,
            reason: str,
            confidence: float,
            verified_at: float | None = None,
            applied: list[str] | None = None,
            details: dict[str, Any] | None = None,
        ) -> RuleEvaluation:
            return RuleEvaluation(
                wager_type=self.wager_type,
                final=final,
                winner_slot=winner,
                reason=reason,
                confidence=confidence,
                progress_fraction=progress,
                scores=scores,
                tie_breakers_applied=applied or [],
                verified_at=verified_at,
                first_reached_at=first_reached,
                details=details or {},
            )

        p1_at, p2_at = self._reached_at["player1"], self._reached_at["player2"]
        if p1_at is None and p2_at is None:
            if match_ended:
                return make(True, None, "target_not_reached", 0.0)
            return make(False, None, "monitoring", 0.0)

        if p1_at is not None and p2_at is None:
            return make(
                True,
                "player1",
                "target_reached",
                self._reached_conf["player1"],
                verified_at=p1_at,
                details={metric: values["player1"]},
            )
        if p2_at is not None and p1_at is None:
            return make(
                True,
                "player2",
                "target_reached",
                self._reached_conf["player2"],
                verified_at=p2_at,
                details={metric: values["player2"]},
            )

        # Both players reached the target. Earlier verified timestamp wins.
        assert p1_at is not None and p2_at is not None
        if p1_at < p2_at - 1e-9:
            return make(
                True,
                "player1",
                "target_reached",
                self._reached_conf["player1"],
                verified_at=p1_at,
                details={metric: values["player1"]},
            )
        if p2_at < p1_at - 1e-9:
            return make(
                True,
                "player2",
                "target_reached",
                self._reached_conf["player2"],
                verified_at=p2_at,
                details={metric: values["player2"]},
            )

        # Same sample timestamp: higher value, then configurable tie-breakers.
        applied: list[str] = []
        missing: list[str] = []
        v1 = self._reached_value["player1"] or 0.0
        v2 = self._reached_value["player2"] or 0.0
        winner = self._pick(v1, v2, "higher")
        if winner is None:
            winner = self._apply_tie_breakers(slot_metrics, applied, missing)
        if winner is not None:
            return make(
                True,
                winner,
                "target_reached_same_sample_tiebreak",
                min(self._reached_conf["player1"], self._reached_conf["player2"]),
                verified_at=max(p1_at, p2_at),
                applied=applied,
                details={
                    "values": values,
                    "tie_breaker_missing": missing,
                },
            )
        if match_ended:
            return make(
                True,
                None,
                "simultaneous_tie",
                min(self._reached_conf["player1"], self._reached_conf["player2"]),
                applied=applied,
                details={"values": values, "tie_breaker_missing": missing},
            )
        return make(
            False,
            None,
            "simultaneous_reach_pending",
            min(self._reached_conf["player1"], self._reached_conf["player2"]),
            applied=applied,
            details={"values": values, "tie_breaker_missing": missing},
        )

    def _evaluate_total_game(
        self,
        metrics: dict[str, dict[str, Any]],
        confidences: dict[str, Any] | None,
        match_ended: bool,
    ) -> RuleEvaluation:
        slot_metrics = {slot: self._slot_metrics(metrics, slot) for slot in SLOTS}
        missing: dict[str, list[str]] = {}
        totals: dict[str, float] = {}
        scores: dict[str, dict[str, float]] = {slot: {} for slot in SLOTS}

        required = list(self.weights.keys()) if self.wager_type == "weighted_points" else list(self.metrics)
        if self.wager_type == "weighted_points":
            primary_metrics = list(self.weights.keys())
        else:
            primary_metrics = list(self.metrics)

        for slot in SLOTS:
            missing[slot] = [metric for metric in primary_metrics if metric not in slot_metrics[slot]]
            if missing[slot]:
                continue
            if self.wager_type == "weighted_points":
                total = sum(slot_metrics[slot][m] * self.weights[m] for m in primary_metrics)
                total = round(total, 6)
            else:
                total = round(sum(slot_metrics[slot][m] for m in primary_metrics), 6)
            totals[slot] = total
            scores[slot] = {metric: slot_metrics[slot][metric] for metric in primary_metrics}
            scores[slot]["total"] = total

        both_present = all(slot in totals for slot in SLOTS)
        progress = 0.0
        target = self.target_points if self.wager_type == "weighted_points" else self.target
        if target and totals:
            progress = max(min(1.0, max(0.0, total / target)) for total in totals.values())
        elif self.wager_type == "team_round_match":
            progress = 0.0

        applied: list[str] = []
        missing_breakers: list[str] = []
        leader: str | None = None
        winner: str | None = None
        if both_present:
            default_direction = "lower" if self.wager_type == "lowest_total" else "higher"
            primary_direction = default_direction
            winner = self._pick(totals["player1"], totals["player2"], primary_direction)
            leader = winner
            if winner is None:
                winner = self._apply_tie_breakers(slot_metrics, applied, missing_breakers)
                leader = winner

        if not match_ended:
            reason = "monitoring" if both_present else "waiting_for_stats"
            return RuleEvaluation(
                wager_type=self.wager_type,
                final=False,
                winner_slot=leader,
                reason=reason,
                confidence=0.0,
                progress_fraction=progress,
                scores=scores,
                tie_breakers_applied=applied,
                verified_at=None,
                details={
                    "leader": leader,
                    "totals": totals,
                    "missing_metrics": missing,
                    "tie_breaker_missing": missing_breakers,
                },
            )

        # Match has ended: the verdict is final (or inconclusive for admin review).
        if not both_present:
            return RuleEvaluation(
                wager_type=self.wager_type,
                final=True,
                winner_slot=None,
                reason="missing_verified_stats",
                confidence=0.0,
                progress_fraction=progress,
                scores=scores,
                details={"totals": totals, "missing_metrics": missing},
            )

        confidence = min(self._slot_conf(confidences, slot) for slot in SLOTS)
        if winner is None:
            return RuleEvaluation(
                wager_type=self.wager_type,
                final=True,
                winner_slot=None,
                reason="tie_unresolved",
                confidence=confidence,
                progress_fraction=progress,
                scores=scores,
                tie_breakers_applied=applied,
                verified_at=None,
                details={
                    "totals": totals,
                    "missing_metrics": missing,
                    "tie_breaker_missing": missing_breakers,
                },
            )

        if self.wager_type == "lowest_total":
            reason = "lower_total_wins"
        elif self.wager_type == "highest_total":
            reason = "higher_total_wins"
        else:
            reason = "weighted_points_highest"
        if self.tie_breakers and applied:
            reason += "_tiebreak"
        return RuleEvaluation(
            wager_type=self.wager_type,
            final=True,
            winner_slot=winner,
            reason=reason,
            confidence=confidence,
            progress_fraction=progress,
            scores=scores,
            tie_breakers_applied=applied,
            verified_at=None,
            details={
                "totals": totals,
                "missing_metrics": missing,
                "tie_breaker_missing": missing_breakers,
            },
        )

    def _round_score_winner(self, a: int, b: int) -> str | None:
        assert self.rounds_to_win is not None
        target = self.rounds_to_win
        if self.win_by_two:
            # Win-by-two: a player must reach the target AND lead by two rounds
            # (e.g. target 4: 4-2 wins, 4-3 continues, 5-3 wins, 6-4 wins after 4-4).
            if a >= target and a - b >= 2:
                return "player1"
            if b >= target and b - a >= 2:
                return "player2"
            return None
        if a >= target and b < target:
            return "player1"
        if b >= target and a < target:
            return "player2"
        if a >= target and b >= target:
            return "player1" if a > b else "player2" if b > a else None
        return None

    @staticmethod
    def _normalize_stream_result(value: Any) -> str | None:
        if value is None:
            return None
        text = str(value).strip().lower()
        if text in {"victory", "win", "won"}:
            return "victory"
        if text in {"defeat", "loss", "lost", "lose"}:
            return "defeat"
        return None

    def _banner_outcome(
        self, player_stream_results: dict[str, Any] | None
    ) -> tuple[str | None, str]:
        """Return (banner_winner_slot, state) where state is confirmed/conflict/waiting."""
        results = player_stream_results or {}
        p1 = self._normalize_stream_result(results.get("player1"))
        p2 = self._normalize_stream_result(results.get("player2"))
        if p1 == "victory" and p2 == "victory":
            return None, "conflict"
        if p1 == "defeat" and p2 == "defeat":
            return None, "conflict"
        if p1 == "victory":
            return "player1", "confirmed"
        if p2 == "victory":
            return "player2", "confirmed"
        # If only a defeat banner is visible, the opponent is the winner.
        if p1 == "defeat":
            return "player2", "confirmed"
        if p2 == "defeat":
            return "player1", "confirmed"
        return None, "waiting"

    def _evaluate_team_round_match(
        self,
        metrics: dict[str, dict[str, Any]],
        confidences: dict[str, Any] | None,
        match_ended: bool,
        timestamp: float,
        player_stream_results: dict[str, Any] | None,
        banner_confidences: dict[str, Any] | None,
    ) -> RuleEvaluation:
        assert self.rounds_to_win is not None
        slot_metrics = {slot: self._slot_metrics(metrics, slot) for slot in SLOTS}
        raw_rounds = {slot: slot_metrics[slot].get(self.round_metric) for slot in SLOTS}
        rounds: dict[str, int] = {}
        for slot in SLOTS:
            value = raw_rounds[slot]
            if value is not None and value >= 0:
                rounds[slot] = int(round(value))

        scores: dict[str, dict[str, float]] = {
            slot: ({self.round_metric: rounds[slot]} if slot in rounds else {}) for slot in SLOTS
        }
        progress = 0.0
        if rounds:
            if self.win_by_two and len(rounds) == 2 and all(
                rounds[slot] >= self.rounds_to_win for slot in SLOTS
            ):
                progress = 1.0
            else:
                progress = max(min(1.0, rounds[slot] / self.rounds_to_win) for slot in rounds)
        progress = max(0.0, min(1.0, progress))

        if len(rounds) < 2:
            if match_ended:
                return RuleEvaluation(
                    wager_type=self.wager_type,
                    final=True,
                    winner_slot=None,
                    reason="missing_verified_stats",
                    confidence=0.0,
                    progress_fraction=progress,
                    scores=scores,
                    details={"rounds": rounds, "missing_metrics": [
                        slot for slot in SLOTS if slot not in rounds
                    ]},
                )
            return RuleEvaluation(
                wager_type=self.wager_type,
                final=False,
                winner_slot=None,
                reason="waiting_for_round_score",
                confidence=0.0,
                progress_fraction=progress,
                scores=scores,
                details={"rounds": rounds},
            )

        a, b = rounds["player1"], rounds["player2"]
        score_winner = self._round_score_winner(a, b)
        banner_winner, banner_state = self._banner_outcome(player_stream_results)
        banner_conf_map = banner_confidences or {}

        def confidence_for(slots_used: list[str], use_banner: bool = False) -> float:
            values = [self._slot_conf(confidences, slot) for slot in slots_used]
            if use_banner:
                for slot in SLOTS:
                    if self._normalize_stream_result((player_stream_results or {}).get(slot)):
                        values.append(self._slot_conf(banner_conf_map, slot))
            return min(values) if values else 0.0

        base_details = {
            "rounds": rounds,
            "score_winner": score_winner,
            "banner_winner": banner_winner,
            "banner_state": banner_state,
            "rounds_to_win": self.rounds_to_win,
            "win_by_two": self.win_by_two,
        }

        if banner_state == "conflict":
            if match_ended:
                return RuleEvaluation(
                    wager_type=self.wager_type,
                    final=True,
                    winner_slot=None,
                    reason="banner_conflict",
                    confidence=0.0,
                    progress_fraction=progress,
                    scores=scores,
                    details=base_details,
                )
            return RuleEvaluation(
                wager_type=self.wager_type,
                final=False,
                winner_slot=None,
                reason="banner_conflict",
                confidence=0.0,
                progress_fraction=progress,
                scores=scores,
                details=base_details,
            )

        if score_winner and banner_state == "confirmed" and banner_winner:
            if score_winner == banner_winner:
                return RuleEvaluation(
                    wager_type=self.wager_type,
                    final=True,
                    winner_slot=score_winner,
                    reason="round_score_banner_confirmed",
                    confidence=confidence_for(SLOTS, use_banner=True),
                    progress_fraction=progress,
                    scores=scores,
                    verified_at=timestamp,
                    details=base_details,
                )
            return RuleEvaluation(
                wager_type=self.wager_type,
                final=True,
                winner_slot=None,
                reason="banner_score_conflict",
                confidence=0.0,
                progress_fraction=progress,
                scores=scores,
                details=base_details,
            )

        if not match_ended:
            if score_winner and banner_state == "waiting":
                reason = "awaiting_banner_confirmation"
            elif banner_state == "confirmed" and not score_winner:
                reason = "awaiting_round_score_condition"
            else:
                reason = "monitoring"
            return RuleEvaluation(
                wager_type=self.wager_type,
                final=False,
                winner_slot=score_winner if banner_state == "waiting" else None,
                reason=reason,
                confidence=0.0,
                progress_fraction=progress,
                scores=scores,
                details=base_details,
            )

        # Match ended but the score + banner evidence is incomplete/contradictory.
        if banner_state == "waiting":
            reason = "missing_banner_confirmation"
        elif banner_state == "confirmed" and not score_winner:
            reason = "banner_without_score_condition"
        else:
            reason = "round_score_unresolved"
        return RuleEvaluation(
            wager_type=self.wager_type,
            final=True,
            winner_slot=None,
            reason=reason,
            confidence=0.0,
            progress_fraction=progress,
            scores=scores,
            details=base_details,
        )

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------
    def evaluate(
        self,
        player_metrics: dict[str, dict[str, Any]] | None,
        player_confidences: dict[str, Any] | None = None,
        *,
        match_ended: bool = False,
        timestamp: float | None = None,
        player_stream_results: dict[str, Any] | None = None,
        banner_confidences: dict[str, Any] | None = None,
        defer_lock: bool = False,
    ) -> RuleEvaluation:
        """Evaluate the latest verified stats.  Returns a :class:`RuleEvaluation`.

        Set ``defer_lock=True`` while the worker is still in a final grace window
        (for example waiting for the final scoreboard after a VICTORY banner).
        The worker calls again with ``defer_lock=False`` when it commits.
        """
        now = float(timestamp if timestamp is not None else time.time())
        metrics = player_metrics or {}

        if self._locked is not None:
            # State lock: once a final verdict is recorded it never changes.
            return self._locked

        if self.wager_type == "first_to_target":
            result = self._evaluate_first_to_target(metrics, player_confidences, match_ended, now)
        elif self.wager_type in {"highest_total", "lowest_total", "weighted_points"}:
            result = self._evaluate_total_game(metrics, player_confidences, match_ended)
            if result.final and result.winner_slot is not None and result.verified_at is None:
                result.verified_at = now
        else:
            result = self._evaluate_team_round_match(
                metrics,
                player_confidences,
                match_ended,
                now,
                player_stream_results,
                banner_confidences,
            )

        if result.final and not defer_lock:
            self._locked = result
        return result
