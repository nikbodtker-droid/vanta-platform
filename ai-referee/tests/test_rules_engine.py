"""Unit tests for the dynamic match rules engine (all five match types)."""

from __future__ import annotations

import pytest

from rules_engine import RulesEngine, WagerConfigError


def _conf(p1: float = 0.96, p2: float = 0.97) -> dict[str, float]:
    return {"player1": p1, "player2": p2}


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    "config",
    [
        {},
        {"type": "unknown"},
        {"type": "first_to_target"},
        {"type": "first_to_target", "metric": "kills", "target": 0},
        {"type": "first_to_target", "metric": "kills", "target": "abc"},
        {"type": "highest_total"},
        {"type": "highest_total", "metric": "kills", "tie_breakers": "bad"},
        {"type": "highest_total", "metric": "kills", "tie_breakers": [{"metric": "x", "direction": "up"}]},
        {"type": "weighted_points"},
        {"type": "weighted_points", "weights": {"kills": "abc"}},
        {"type": "weighted_points", "weights": {"kills": 1}, "target_points": -2},
        {"type": "team_round_match"},
        {"type": "team_round_match", "rounds_to_win": 2.5},
        {"type": "team_round_match", "rounds_to_win": 0},
        {"type": "team_round_match", "rounds_to_win": 4, "win_by_two": "yes"},
    ],
)
def test_invalid_wager_configs_raise(config):
    with pytest.raises(WagerConfigError):
        RulesEngine(config)


def test_contract_type_is_normalized_and_exposed():
    engine = RulesEngine(
        {"type": "first_to_target", "metric": "contracts_completed", "target": 5, "contract_type": "Big-Game Bounty"}
    )
    assert engine.contract_type == "big_game_bounty"
    assert engine.required_metrics == ["contracts_completed"]


# ---------------------------------------------------------------------------
# first_to_target
# ---------------------------------------------------------------------------
def test_first_to_target_logs_verified_completion_time_and_winner():
    engine = RulesEngine({"type": "first_to_target", "metric": "kills", "target": 15})
    result = engine.evaluate({"player1": {"kills": 14}, "player2": {"kills": 9}}, _conf(), timestamp=1000.0)
    assert not result.final and result.progress_fraction == pytest.approx(14 / 15, rel=1e-3)

    result = engine.evaluate({"player1": {"kills": 15}, "player2": {"kills": 9}}, _conf(0.95, 0.91), timestamp=1005.0)
    assert result.final
    assert result.winner_slot == "player1"
    assert result.reason == "target_reached"
    assert result.confidence == pytest.approx(0.95)
    assert result.verified_at == 1005.0
    assert result.to_dict()["first_reached_at"]["player1"].startswith("1970-01-01T00:16:45")

    # State lock: later contradictory stats cannot change the verdict.
    locked = engine.evaluate({"player1": {"kills": 2}, "player2": {"kills": 30}}, _conf(), timestamp=2000.0)
    assert locked.winner_slot == "player1"
    assert locked.verified_at == 1005.0


def test_first_to_target_player2_wins_and_progress_crosses_80_percent():
    engine = RulesEngine({"type": "first_to_target", "metric": "kills", "target": 10})
    result = engine.evaluate({"player1": {"kills": 5}, "player2": {"kills": 8}}, _conf(), timestamp=10.0)
    assert not result.final
    assert result.progress_fraction == pytest.approx(0.8)
    result = engine.evaluate({"player1": {"kills": 5}, "player2": {"kills": 10}}, _conf(), timestamp=20.0)
    assert result.final and result.winner_slot == "player2"


def test_first_to_target_earlier_timestamp_wins_when_both_reach():
    engine = RulesEngine({"type": "first_to_target", "metric": "kills", "target": 5})
    engine.evaluate({"player1": {"kills": 5}, "player2": {"kills": 4}}, _conf(), timestamp=100.0)
    # Locked immediately once only one has reached, so verify ordering in a fresh engine
    # where both already satisfy the target in the same evaluate call.
    engine2 = RulesEngine({"type": "first_to_target", "metric": "kills", "target": 5})
    engine2._reached_at["player2"] = 90.0
    engine2._reached_conf["player2"] = 0.93
    result = engine2.evaluate({"player1": {"kills": 6}, "player2": {"kills": 5}}, _conf(0.95, 0.93), timestamp=95.0)
    assert result.final and result.winner_slot == "player2"
    assert result.verified_at == 90.0


def test_first_to_target_simultaneous_sample_uses_value_then_tiebreaker():
    config = {
        "type": "first_to_target",
        "metric": "kills",
        "target": 5,
        "tie_breakers": [{"metric": "damage", "direction": "higher"}],
    }
    engine = RulesEngine(config)
    result = engine.evaluate(
        {"player1": {"kills": 6, "damage": 900}, "player2": {"kills": 5, "damage": 1200}},
        _conf(),
        timestamp=50.0,
    )
    assert result.final and result.winner_slot == "player1"
    assert result.reason == "target_reached_same_sample_tiebreak"

    engine2 = RulesEngine(config)
    result2 = engine2.evaluate(
        {"player1": {"kills": 5, "damage": 900}, "player2": {"kills": 6, "damage": 800}},
        _conf(),
        timestamp=50.0,
    )
    assert result2.final and result2.winner_slot == "player2"

    engine3 = RulesEngine(config)
    result3 = engine3.evaluate(
        {"player1": {"kills": 5, "damage": 900}, "player2": {"kills": 5, "damage": 1200}},
        _conf(),
        timestamp=50.0,
    )
    assert result3.final and result3.winner_slot == "player2"
    assert result3.tie_breakers_applied == ["damage:higher"]


def test_first_to_target_ends_without_target_when_match_ended():
    engine = RulesEngine({"type": "first_to_target", "metric": "kills", "target": 15})
    result = engine.evaluate({"player1": {"kills": 3}, "player2": {"kills": 2}}, _conf(), match_ended=True, timestamp=5.0)
    assert result.final and result.winner_slot is None
    assert result.reason == "target_not_reached"
    assert engine.evaluate({}, _conf(), match_ended=True).final  # locked


# ---------------------------------------------------------------------------
# highest_total / lowest_total
# ---------------------------------------------------------------------------
def test_highest_total_final_only_when_match_ends():
    engine = RulesEngine({"type": "highest_total", "metric": "kills"})
    live = engine.evaluate({"player1": {"kills": 10}, "player2": {"kills": 7}}, _conf(), timestamp=10.0)
    assert not live.final and live.winner_slot == "player1" and live.reason == "monitoring"

    final = engine.evaluate({"player1": {"kills": 10}, "player2": {"kills": 12}}, _conf(0.94, 0.96), match_ended=True, timestamp=20.0)
    assert final.final and final.winner_slot == "player2"
    assert final.confidence == pytest.approx(0.94)
    assert final.scores["player2"]["total"] == 12.0
    assert final.scores["player2"]["kills"] == 12.0


def test_highest_total_tie_breakers_in_order_and_unresolved_tie():
    config = {
        "type": "highest_total",
        "metric": "kills",
        "tie_breakers": [
            {"metric": "placement", "direction": "lower"},
            {"metric": "damage", "direction": "higher"},
        ],
    }
    engine = RulesEngine(config)
    result = engine.evaluate(
        {"player1": {"kills": 8, "placement": 2, "damage": 100}, "player2": {"kills": 8, "placement": 3, "damage": 900}},
        _conf(),
        match_ended=True,
    )
    assert result.final and result.winner_slot == "player1"
    assert result.tie_breakers_applied == ["placement:lower"]

    engine2 = RulesEngine(config)
    result2 = engine2.evaluate(
        {"player1": {"kills": 8, "placement": 2, "damage": 500}, "player2": {"kills": 8, "placement": 2, "damage": 900}},
        _conf(),
        match_ended=True,
    )
    assert result2.final and result2.winner_slot == "player2"
    assert result2.tie_breakers_applied == ["damage:higher"]

    engine3 = RulesEngine(config)
    result3 = engine3.evaluate(
        {"player1": {"kills": 8, "placement": 2, "damage": 500}, "player2": {"kills": 8, "placement": 2, "damage": 500}},
        _conf(),
        match_ended=True,
    )
    assert result3.final and result3.winner_slot is None
    assert result3.reason == "tie_unresolved"


def test_lowest_total_sums_multiple_metrics_and_prefers_lower():
    engine = RulesEngine(
        {
            "type": "lowest_total",
            "metrics": ["deaths", "placement"],
            "tie_breakers": [{"metric": "damage", "direction": "higher"}],
        }
    )
    live = engine.evaluate(
        {"player1": {"deaths": 2, "placement": 5, "damage": 100}, "player2": {"deaths": 1, "placement": 5, "damage": 50}},
        _conf(),
    )
    assert not live.final and live.winner_slot == "player2"
    final = engine.evaluate(
        {"player1": {"deaths": 2, "placement": 5, "damage": 100}, "player2": {"deaths": 2, "placement": 5, "damage": 50}},
        _conf(),
        match_ended=True,
    )
    assert final.final and final.winner_slot == "player1"
    assert final.reason == "lower_total_wins_tiebreak"
    assert final.scores["player1"]["total"] == 7.0


def test_total_game_missing_stats_is_inconclusive_not_guessed():
    engine = RulesEngine({"type": "highest_total", "metric": "kills"})
    result = engine.evaluate({"player1": {"kills": 9}}, _conf(), match_ended=True)
    assert result.final and result.winner_slot is None
    assert result.reason == "missing_verified_stats"
    assert result.confidence == 0.0


def test_total_game_progress_fraction_uses_target():
    engine = RulesEngine({"type": "highest_total", "metric": "kills", "target": 20})
    result = engine.evaluate({"player1": {"kills": 16}, "player2": {"kills": 4}}, _conf())
    assert result.progress_fraction == pytest.approx(0.8)


# ---------------------------------------------------------------------------
# weighted_points
# ---------------------------------------------------------------------------
def test_weighted_points_multiplies_custom_weights():
    engine = RulesEngine(
        {
            "type": "weighted_points",
            "weights": {"pts": 1, "reb": 1.2, "ast": 1.5},
            "tie_breakers": [{"metric": "pts", "direction": "higher"}],
        }
    )
    result = engine.evaluate(
        {
            "player1": {"pts": 30, "reb": 10, "ast": 5},   # 30 + 12 + 7.5 = 49.5
            "player2": {"pts": 20, "reb": 15, "ast": 10},  # 20 + 18 + 15 = 53.0
        },
        _conf(0.95, 0.99),
        match_ended=True,
    )
    assert result.final and result.winner_slot == "player2"
    assert result.reason == "weighted_points_highest"
    assert result.scores["player1"]["total"] == pytest.approx(49.5)
    assert result.scores["player2"]["total"] == pytest.approx(53.0)
    assert result.confidence == pytest.approx(0.95)


def test_weighted_points_tiebreak_and_target_points_progress():
    engine = RulesEngine(
        {
            "type": "weighted_points",
            "weights": {"kills": 2, "contracts_completed": 3},
            "target_points": 20,
            "tie_breakers": [{"metric": "contracts_completed", "direction": "higher"}],
        }
    )
    live = engine.evaluate(
        {"player1": {"kills": 5, "contracts_completed": 2}, "player2": {"kills": 5, "contracts_completed": 1}},
        _conf(),
    )
    # 5*2+2*3 = 16 / 20 = 0.8 progress; not final until match ends.
    assert not live.final and live.progress_fraction == pytest.approx(0.8)
    final = engine.evaluate(
        # 6*2 + 1*3 = 15 vs 3*2 + 3*3 = 15 -> tied on total, tie-break on contracts_completed.
        {"player1": {"kills": 6, "contracts_completed": 1}, "player2": {"kills": 3, "contracts_completed": 3}},
        _conf(),
        match_ended=True,
    )
    assert final.final and final.winner_slot == "player2"
    assert final.reason == "weighted_points_highest_tiebreak"
    assert final.tie_breakers_applied == ["contracts_completed:higher"]


# ---------------------------------------------------------------------------
# team_round_match
# ---------------------------------------------------------------------------
ROUND_CONF = {"player1": 0.96, "player2": 0.97}
BANNER_CONF = {"player1": 0.95, "player2": 0.94}


def test_team_round_match_requires_victory_defeat_banner_confirmation():
    engine = RulesEngine({"type": "team_round_match", "rounds_to_win": 4, "win_by_two": True})
    # Score condition reached, but no banner yet -> not final.
    pending = engine.evaluate(
        {"player1": {"round_score": 4}, "player2": {"round_score": 2}},
        ROUND_CONF,
        timestamp=100.0,
    )
    assert not pending.final and pending.reason == "awaiting_banner_confirmation"

    confirmed = engine.evaluate(
        {"player1": {"round_score": 4}, "player2": {"round_score": 2}},
        ROUND_CONF,
        timestamp=105.0,
        player_stream_results={"player1": "victory", "player2": "defeat"},
        banner_confidences=BANNER_CONF,
    )
    assert confirmed.final and confirmed.winner_slot == "player1"
    assert confirmed.reason == "round_score_banner_confirmed"
    assert confirmed.confidence == pytest.approx(0.94)  # min(scores, banners)


def test_team_round_match_win_by_two_overtime():
    engine = RulesEngine({"type": "team_round_match", "rounds_to_win": 4, "win_by_two": True})
    # 4-4 is overtime, not a win.
    ot = engine.evaluate(
        {"player1": {"round_score": 4}, "player2": {"round_score": 4}},
        ROUND_CONF,
        timestamp=10.0,
        player_stream_results={"player1": "victory", "player2": "defeat"},
        banner_confidences=BANNER_CONF,
    )
    assert not ot.final and ot.reason == "awaiting_round_score_condition"
    assert ot.progress_fraction == 1.0

    # 4-3 with win_by_two still needs a two-round lead.
    close = engine.evaluate(
        {"player1": {"round_score": 4}, "player2": {"round_score": 3}},
        ROUND_CONF,
        timestamp=11.0,
        player_stream_results={"player1": "victory", "player2": "defeat"},
        banner_confidences=BANNER_CONF,
    )
    assert not close.final and close.reason == "awaiting_round_score_condition"

    # 5-4 still not a two-round lead.
    ot2 = engine.evaluate(
        {"player1": {"round_score": 5}, "player2": {"round_score": 4}},
        ROUND_CONF,
        timestamp=11.5,
    )
    assert not ot2.final

    # 5-3 is a win.
    win = engine.evaluate(
        {"player1": {"round_score": 5}, "player2": {"round_score": 3}},
        ROUND_CONF,
        timestamp=12.0,
        player_stream_results={"player1": "victory", "player2": "defeat"},
        banner_confidences=BANNER_CONF,
    )
    assert win.final and win.winner_slot == "player1"


def test_team_round_match_without_win_by_two():
    engine = RulesEngine({"type": "team_round_match", "rounds_to_win": 4, "win_by_two": False})
    result = engine.evaluate(
        {"player1": {"round_score": 1}, "player2": {"round_score": 4}},
        ROUND_CONF,
        timestamp=50.0,
        player_stream_results={"player2": "victory"},
        banner_confidences=BANNER_CONF,
    )
    assert result.final and result.winner_slot == "player2"

    # Standard first-to-4 (no win-by-two): 4-3 is a completed match.
    engine2 = RulesEngine({"type": "team_round_match", "rounds_to_win": 4, "win_by_two": False})
    close = engine2.evaluate(
        {"player1": {"round_score": 4}, "player2": {"round_score": 3}},
        ROUND_CONF,
        timestamp=60.0,
        player_stream_results={"player1": "victory", "player2": "defeat"},
        banner_confidences=BANNER_CONF,
    )
    assert close.final and close.winner_slot == "player1"


def test_team_round_match_banner_conflict_and_score_conflict():
    engine = RulesEngine({"type": "team_round_match", "rounds_to_win": 4})
    conflict = engine.evaluate(
        {"player1": {"round_score": 4}, "player2": {"round_score": 1}},
        ROUND_CONF,
        player_stream_results={"player1": "victory", "player2": "victory"},
    )
    assert not conflict.final and conflict.reason == "banner_conflict"
    ended = engine.evaluate(
        {"player1": {"round_score": 4}, "player2": {"round_score": 1}},
        ROUND_CONF,
        match_ended=True,
        player_stream_results={"player1": "victory", "player2": "victory"},
    )
    assert ended.final and ended.winner_slot is None and ended.reason == "banner_conflict"

    # Scoreboard says player1 won 4-1, but banners claim player2 won.
    engine2 = RulesEngine({"type": "team_round_match", "rounds_to_win": 4})
    mismatch = engine2.evaluate(
        {"player1": {"round_score": 4}, "player2": {"round_score": 1}},
        ROUND_CONF,
        match_ended=True,
        player_stream_results={"player1": "defeat", "player2": "victory"},
        banner_confidences=BANNER_CONF,
    )
    assert mismatch.final and mismatch.winner_slot is None
    assert mismatch.reason == "banner_score_conflict"


def test_team_round_match_defeat_banner_only_implies_opponent_won():
    engine = RulesEngine({"type": "team_round_match", "rounds_to_win": 4})
    result = engine.evaluate(
        {"player1": {"round_score": 2}, "player2": {"round_score": 4}},
        ROUND_CONF,
        player_stream_results={"player1": "defeat"},
        banner_confidences={"player1": 0.95},
    )
    assert result.final and result.winner_slot == "player2"


def test_team_round_match_missing_banner_or_score_at_end_is_inconclusive():
    engine = RulesEngine({"type": "team_round_match", "rounds_to_win": 4})
    no_banner = engine.evaluate(
        {"player1": {"round_score": 4}, "player2": {"round_score": 2}},
        ROUND_CONF,
        match_ended=True,
    )
    assert no_banner.final and no_banner.winner_slot is None
    assert no_banner.reason == "missing_banner_confirmation"

    engine2 = RulesEngine({"type": "team_round_match", "rounds_to_win": 4})
    no_score = engine2.evaluate(
        {"player1": {"round_score": 4}},
        ROUND_CONF,
        match_ended=True,
        player_stream_results={"player1": "victory"},
        banner_confidences=BANNER_CONF,
    )
    assert no_score.final and no_score.winner_slot is None
    assert no_score.reason == "missing_verified_stats"


def test_defer_lock_allows_grace_window_then_commits():
    engine = RulesEngine({"type": "team_round_match", "rounds_to_win": 4})
    first = engine.evaluate(
        {"player1": {"round_score": 4}, "player2": {"round_score": 2}},
        ROUND_CONF,
        match_ended=True,
        player_stream_results={"player1": "victory"},
        banner_confidences=BANNER_CONF,
        defer_lock=True,
    )
    assert first.final and first.winner_slot == "player1"
    # Not locked yet: a corrected banner state can change the deferred evaluation.
    second = engine.evaluate(
        {"player1": {"round_score": 4}, "player2": {"round_score": 2}},
        ROUND_CONF,
        match_ended=True,
        player_stream_results={"player1": "victory", "player2": "victory"},
        banner_confidences=BANNER_CONF,
        defer_lock=True,
    )
    assert second.reason == "banner_conflict" and second.winner_slot is None
    final = engine.evaluate(
        {"player1": {"round_score": 4}, "player2": {"round_score": 2}},
        ROUND_CONF,
        match_ended=True,
        player_stream_results={"player1": "victory"},
        banner_confidences=BANNER_CONF,
        defer_lock=False,
    )
    assert final.winner_slot == "player1"
    locked = engine.evaluate({}, ROUND_CONF, match_ended=True, defer_lock=True)
    assert locked.winner_slot == "player1"
