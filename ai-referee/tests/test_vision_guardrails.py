"""Module C tests — temporal voting, monotonicity, spectator freeze, early quit, disconnects."""

from __future__ import annotations

import sys
from pathlib import Path

SERVICE_DIR = Path(__file__).resolve().parents[1]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from vision_guardrails import (  # noqa: E402
    ACTIVE,
    EARLY_FORFEIT,
    END_SCREEN,
    FINAL,
    PLANE_INFIL,
    REVIEW_EARLY_FORFEIT,
    REVIEW_INTERRUPTED,
    REVIEW_NONE,
    SPECTATING,
    WAITING,
    WARMUP,
    MatchStateMachine,
    StatSanityGuard,
    TemporalVoter,
    route_tiebreaker,
)
from vision_templates import TIEBREAKER_DAMAGE, TemplateLoader  # noqa: E402


def machine_for(game_id: str, **overrides) -> MatchStateMachine:
    profile = TemplateLoader().load(game_id).profile
    params = dict(
        game_id=profile.game_id,
        family=profile.family,
        gamertag="NovaClutch",
        is_br=profile.is_br,
        spectator_freeze_enabled=profile.spectator_freeze,
        team_size=overrides.pop("team_size", 1),
        max_rates=profile.max_rates,
        field_ranges=profile.field_ranges,
        summary_required=profile.summary_required,
        tiebreaker=profile.tiebreaker,
        offline_threshold_seconds=15.0,
    )
    params.update(overrides)
    return MatchStateMachine(**params)


def feed(machine: MatchStateMachine, field_name: str, value, times: int, now: float) -> list[dict]:
    events: list[dict] = []
    for _ in range(times):
        events.extend(machine.observe_live(field_name, value, now))
    return events


def feed_summary(machine: MatchStateMachine, field_name: str, value, times: int, now: float) -> list[dict]:
    events: list[dict] = []
    for _ in range(times):
        events.extend(machine.observe_summary(field_name, value, now))
    return events


# ---------------------------------------------------------------------------
# Temporal voting
# ---------------------------------------------------------------------------
def test_temporal_voting_requires_7_of_10_consecutive_frames():
    voter = TemporalVoter(window_size=10, required=7)
    emits = [voter.observe("live:kills", 3) for _ in range(9)]
    assert emits == [None] * 9  # a full 10-frame window is required
    assert voter.observe("live:kills", 3) == 3
    # Same value again never re-emits.
    assert [voter.observe("live:kills", 3) for _ in range(10)] == [None] * 10
    # 3 noisy frames out of 10 still allow a 7/10 majority.
    for value in (9, 9, 3):
        assert voter.observe("live:kills", value) is None
    assert voter.observe("live:kills", 9) is None
    # Six 9s and four 3s in the window: the newest value does not have 7 votes.
    for _ in range(3):
        assert voter.observe("live:kills", 9) is None
    for _ in range(3):
        assert voter.observe("live:kills", 3) is None
    # Now seven 4s arrive consecutively; emit on the 7th (window full).
    emitted = [voter.observe("live:kills", 4) for _ in range(7)]
    assert emitted[:-1] == [None] * 6 and emitted[-1] == 4
    # Independent keys vote independently.
    assert voter.observe("live:damage", 500) is None
    assert voter.last_emitted("live:kills") == 4
    assert voter.last_emitted("live:damage") is None


def test_temporal_voting_reset_window_keeps_last_emitted_and_reset_forget_clears():
    voter = TemporalVoter()
    for _ in range(10):
        voter.observe("f", 5)
    assert voter.last_emitted("f") == 5
    voter.reset_window("f")
    assert [voter.observe("f", 5) for _ in range(10)] == [None] * 10
    assert voter.last_emitted("f") == 5
    voter.reset_window("f")
    assert [voter.observe("f", 6) for _ in range(9)] == [None] * 9
    assert voter.observe("f", 6) == 6
    voter.reset("f", forget_emitted=True)
    assert voter.last_emitted("f") is None
    assert [voter.observe("f", 6) for _ in range(9)] == [None] * 9
    assert voter.observe("f", 6) == 6


def test_voter_clamps_required_to_window_size():
    voter = TemporalVoter(window_size=3, required=99)
    assert voter.required == 3
    assert [voter.observe("x", 1) for _ in range(2)] == [None, None]
    assert voter.observe("x", 1) == 1


# ---------------------------------------------------------------------------
# Monotonicity + sanity guard
# ---------------------------------------------------------------------------
def test_sanity_guard_monotonicity_impossible_delta_and_ranges():
    guard = StatSanityGuard(max_rates={"kills": 2.0, "damage": 600.0})
    guard.activate(0.0)
    first = guard.check("kills", 3, 5.0)  # max 2/s * 5s = 10
    assert first.accepted and first.value == 3
    regressed = guard.check("kills", 2, 6.0)
    assert not regressed.accepted and regressed.reason == "stat_regression"
    jumped = guard.check("kills", 20, 6.5)  # elapsed floor 1s -> max 2; delta 17
    assert not jumped.accepted and jumped.reason == "impossible_delta"
    ok = guard.check("kills", 5, 7.0)  # delta 2 over 2s -> max 4
    assert ok.accepted and ok.value == 5
    # Non-cumulative stats: placement may improve (decrease), but stays in range.
    assert guard.check("placement", 3, 8.0).accepted
    assert guard.check("placement", 2, 9.0).accepted
    out = guard.check("placement", 0, 10.0)
    assert not out.accepted and out.reason == "out_of_range"
    alive = guard.check("alive", 150, 10.0)
    assert not alive.accepted and alive.reason == "out_of_range"
    bad_type = guard.check("kills", True, 11.0)
    assert not bad_type.accepted and bad_type.reason == "invalid_value"
    # Loose per-second limit rejects an impossible single-second jump.
    strict = StatSanityGuard(max_rates={"kills": 1.0})
    strict.activate(0.0)
    res = strict.check("kills", 2, 1.5)  # delta 2 > 1.5
    assert not res.accepted and res.reason == "impossible_delta"
    # Authorized reset clears the baseline.
    guard.reset(now=20.0)
    assert guard.check("kills", 0, 20.0).accepted
    assert guard.check("damage", 500, 21.0).accepted
    assert guard.snapshot()["last"]["kills"] == 0


# ---------------------------------------------------------------------------
# Live voting inside the state machine
# ---------------------------------------------------------------------------
def test_state_machine_emits_voted_updates_and_flags_regressions_once():
    machine = machine_for("pubg", team_size=2)
    events = machine.apply_signals({}, 1.0)
    assert machine.game_state == ACTIVE
    assert any(e["type"] == "state_change" and e["to"] == ACTIVE for e in events)

    # Before ACTIVE nothing is emitted.
    waiting = machine_for("pubg")
    assert feed(waiting, "kills", 2, 10, 1.0) == []
    assert waiting.stats == {}

    events = feed(machine, "kills", 2, 9, 2.0)
    assert events == []
    events = feed(machine, "kills", 2, 1, 2.0)
    assert len(events) == 1 and events[0]["type"] == "score_update"
    assert events[0]["field"] == "kills" and events[0]["value"] == 2 and events[0]["scope"] == "live"
    assert machine.stats["kills"] == 2
    # Same value does not re-emit.
    assert feed(machine, "kills", 2, 10, 3.0) == []

    # 10 frames of 3 -> emits 3 (delta 1; elapsed >= 1s -> allowed).
    events = feed(machine, "kills", 3, 10, 4.0)
    updates = [e for e in events if e["type"] == "score_update"]
    assert len(updates) == 1 and updates[0]["value"] == 3
    assert machine.stats["kills"] == 3

    # Regression: 10 frames of 1 -> rejected, signal raised once, stats stay at 3.
    events = feed(machine, "kills", 1, 10, 6.0)
    signals = [e for e in events if e["type"] == "anti_cheat_signal"]
    assert len(signals) == 1
    signal = signals[0]
    assert signal["signal_type"] == "impossible_score"
    assert signal["severity"] == "high"
    assert signal["evidence"]["reason"] == "stat_regression"
    assert signal["evidence"]["scope"] == "live" and signal["evidence"]["field"] == "kills"
    assert signal["evidence"]["previous"] == 3 and signal["evidence"]["proposed"] == 1
    assert machine.stats["kills"] == 3
    # The same bad reading is not spammed as a second signal.
    assert [e for e in feed(machine, "kills", 1, 10, 7.0) if e["type"] == "anti_cheat_signal"] == []


def test_state_machine_rejects_impossible_single_second_jump():
    machine = machine_for("warzone")
    machine.apply_signals({}, 0.0)
    events = feed(machine, "kills", 10, 10, 2.0)  # max 2/s * 2s = 4
    signals = [e for e in events if e["type"] == "anti_cheat_signal"]
    assert len(signals) == 1
    assert signals[0]["evidence"]["reason"] == "impossible_delta"
    assert "kills" not in machine.stats
    # A plausible value is accepted afterwards (voter window was reset).
    events = feed(machine, "kills", 4, 10, 2.0)
    updates = [e for e in events if e["type"] == "score_update"]
    assert len(updates) == 1 and updates[0]["value"] == 4
    assert machine.stats["kills"] == 4


# ---------------------------------------------------------------------------
# Spectator freeze
# ---------------------------------------------------------------------------
def test_spectator_freeze_blocks_teammate_kills_and_unfreezes_on_gameplay():
    machine = machine_for("warzone", team_size=4)
    machine.apply_signals({}, 1.0)
    updates = [e for e in feed(machine, "kills", 2, 10, 5.0) if e["type"] == "score_update"]
    assert updates and machine.stats["kills"] == 2

    events = machine.apply_signals({"spectating": True}, 20.0)
    assert [e["type"] for e in events] == ["state_change", "spectator_freeze"]
    assert events[0]["from"] == ACTIVE and events[0]["to"] == SPECTATING
    assert events[1]["frozen"] is True
    assert machine.game_state == SPECTATING and machine.spectator_frozen is True

    # Teammate kills / damage seen while spectating are frozen and never voted.
    before = dict(machine.stats)
    assert feed(machine, "kills", 9, 30, 21.0) == []
    assert feed(machine, "damage", 900, 30, 22.0) == []
    assert machine.stats == before
    assert machine.voter.window_values("live:kills") == []

    # Banner gone (respawn / new round) -> ACTIVE + unfreeze.
    events = machine.apply_signals({}, 30.0)
    assert any(e["type"] == "spectator_freeze" and e["frozen"] is False for e in events)
    assert machine.game_state == ACTIVE and machine.spectator_frozen is False
    updates = [e for e in feed(machine, "kills", 4, 10, 35.0) if e["type"] == "score_update"]
    assert updates and updates[0]["value"] == 4 and machine.stats["kills"] == 4


def test_spectator_banner_then_end_screen_unfreezes_and_finalizes_context():
    machine = machine_for("pubg", team_size=2)
    machine.apply_signals({}, 1.0)
    machine.apply_signals({"spectating": True}, 10.0)
    assert machine.game_state == SPECTATING and machine.spectator_frozen is True
    # End-of-match banner takes priority over spectating and unfreezes the freeze.
    events = machine.apply_signals({"spectating": True, "defeat": True}, 40.0)
    assert machine.game_state == END_SCREEN and machine.spectator_frozen is False
    assert any(e["type"] == "spectator_freeze" and e["frozen"] is False for e in events)
    # A later gameplay frame in the burst window never downgrades END_SCREEN.
    assert machine.apply_signals({}, 39.0) == []
    assert machine.game_state == END_SCREEN


def test_spectator_freeze_disabled_profile_still_blocks_live_stats():
    machine = machine_for("bo6")
    assert machine.spectator_freeze_enabled is False
    machine.apply_signals({}, 1.0)
    feed(machine, "kills", 3, 10, 5.0)
    events = machine.apply_signals({"spectating": True}, 10.0)
    assert machine.game_state == SPECTATING
    assert not any(e["type"] == "spectator_freeze" for e in events)
    assert feed(machine, "kills", 50, 20, 12.0) == []
    assert machine.stats["kills"] == 3


# ---------------------------------------------------------------------------
# Battle Royale warmup -> plane-in authorized reset
# ---------------------------------------------------------------------------
def test_br_warmup_kills_ignored_then_one_time_plane_in_reset_and_second_blocked():
    machine = machine_for("warzone", team_size=4)
    assert machine.is_br is True
    machine.apply_signals({"warmup": True}, 1.0)
    assert machine.game_state == WARMUP
    # Pre-game warmup lobby kills are ignored (no emission).
    assert feed(machine, "kills", 5, 20, 2.0) == []
    assert machine.stats == {}

    events = machine.apply_signals({"plane_infil": True}, 5.0)
    types = [e["type"] for e in events]
    assert "warmup_reset" in types and "state_change" in types
    reset = [e for e in events if e["type"] == "warmup_reset"][0]
    assert reset["authorized"] is True
    assert reset["from"] == WARMUP and reset["to"] == PLANE_INFIL
    assert reset["reason"] == "WARMUP -> PLANE_INFIL"
    assert machine.reset_used is True and len(machine.authorized_resets) == 1
    assert machine.game_state == PLANE_INFIL
    # Still no emissions until gameplay actually starts.
    assert feed(machine, "kills", 9, 20, 6.0) == []

    machine.apply_signals({}, 8.0)
    assert machine.game_state == ACTIVE
    events = feed(machine, "kills", 2, 10, 20.0)
    assert [e["value"] for e in events if e["type"] == "score_update"] == [2]
    assert machine.stats["kills"] == 2

    # A second plane-in banner mid-match must NOT reset stats; it raises a signal.
    events = machine.apply_signals({"plane_infil": True}, 40.0)
    signals = [e for e in events if e["type"] == "anti_cheat_signal"]
    assert len(signals) == 1
    assert signals[0]["evidence"]["reason"] == "unauthorized_reset_blocked"
    assert machine.game_state == ACTIVE
    assert machine.stats["kills"] == 2
    assert machine.reset_used is True and len(machine.authorized_resets) == 1


def test_br_warmup_without_plane_banner_discards_once_and_non_br_ignores_phases():
    machine = machine_for("fortnite", team_size=2)
    machine.apply_signals({"warmup": True}, 1.0)
    assert machine.game_state == WARMUP
    events = machine.apply_signals({}, 3.0)
    assert any(e["type"] == "warmup_reset" and e["to"] == ACTIVE for e in events)
    assert machine.game_state == ACTIVE and machine.reset_used is True

    cod = machine_for("bo6")
    assert cod.apply_signals({"warmup": True}, 1.0) == []
    assert cod.game_state == WAITING
    assert cod.apply_signals({"plane_infil": True}, 2.0) == []
    assert cod.game_state == WAITING
    cod.apply_signals({}, 3.0)
    assert cod.game_state == ACTIVE


# ---------------------------------------------------------------------------
# Early quit / rage quit
# ---------------------------------------------------------------------------
def test_early_forfeit_from_active_to_lobby_or_main_menu():
    for flags, expected_screen in (({"lobby": True}, "lobby"), ({"main_menu": True}, "main_menu")):
        machine = machine_for("r6siege")
        machine.apply_signals({}, 1.0)
        feed(machine, "kills", 2, 10, 5.0)
        events = machine.apply_signals(flags, 12.0)
        kinds = [e["type"] for e in events]
        assert "state_change" in kinds and "anti_cheat_signal" in kinds
        state = [e for e in events if e["type"] == "state_change"][0]
        assert state["from"] == ACTIVE and state["to"] == EARLY_FORFEIT
        signal = [e for e in events if e["type"] == "anti_cheat_signal"][0]
        assert signal["signal_type"] == "early_forfeit"
        assert signal["severity"] == "high"
        assert signal["evidence"]["to_screen"] == expected_screen
        assert signal["evidence"]["end_screen_seen"] is False
        assert machine.game_state == EARLY_FORFEIT
        assert machine.early_forfeit is True
        assert machine.review_state == REVIEW_EARLY_FORFEIT
        assert feed(machine, "kills", 6, 20, 20.0) == []


def test_early_forfeit_not_raised_from_warmup_end_screen_spectating_or_waiting():
    # Warmup lobby is normal.
    warmup = machine_for("warzone")
    warmup.apply_signals({"warmup": True}, 1.0)
    assert warmup.apply_signals({"lobby": True}, 2.0) == []
    assert warmup.game_state == WARMUP

    # Leaving from the end screen / after victory is normal.
    done = machine_for("r6siege")
    done.apply_signals({}, 1.0)
    done.apply_signals({"victory": True}, 10.0)
    assert done.game_state == END_SCREEN
    assert done.apply_signals({"lobby": True}, 12.0) == []
    assert done.apply_signals({"main_menu": True}, 13.0) == []
    assert done.game_state == END_SCREEN and done.early_forfeit is False

    # Leaving after spectating (after death) is not "directly from Active Gameplay".
    spectating = machine_for("warzone", team_size=4)
    spectating.apply_signals({}, 1.0)
    spectating.apply_signals({"spectating": True}, 10.0)
    assert spectating.apply_signals({"lobby": True}, 15.0) == []
    assert spectating.game_state == SPECTATING
    assert spectating.early_forfeit is False and spectating.review_state == REVIEW_NONE

    # Nobody in WAITING can early-quit.
    waiting = machine_for("apex")
    assert waiting.apply_signals({"main_menu": True}, 1.0) == []
    assert waiting.game_state == WAITING and waiting.review_state == REVIEW_NONE


# ---------------------------------------------------------------------------
# Finalize + PUBG damage tie-breaker routing
# ---------------------------------------------------------------------------
def test_finalize_waits_for_summary_and_emits_pubg_tiebreaker_payload():
    machine = machine_for("pubg", team_size=2)
    machine.apply_signals({}, 0.0)
    feed(machine, "kills", 3, 10, 5.0)
    assert machine.stats["kills"] == 3

    events = machine.apply_signals({"defeat": True}, 20.0)
    assert machine.game_state == END_SCREEN and machine.outcome == "defeat"
    assert any(e["type"] == "state_change" and e["to"] == END_SCREEN for e in events)
    assert machine.finalize(21.0) == []  # required summary fields are missing
    assert machine.missing_summary_fields() == ["placement", "kills", "assists", "damage"]

    events = []
    for field_name, value in (("placement", 3), ("kills", 4), ("assists", 2), ("damage", 900)):
        events.extend(feed_summary(machine, field_name, value, 10, 22.0))
    updates = [e for e in events if e["type"] == "score_update"]
    assert {e["field"]: e["value"] for e in updates} == {
        "placement": 3, "kills": 4, "assists": 2, "damage": 900,
    }
    assert all(e["scope"] == "summary" for e in updates)
    assert machine.missing_summary_fields() == []
    assert machine.stats["kills"] == 3  # live stats untouched until finalize

    events = machine.finalize(30.0)
    kinds = [e["type"] for e in events]
    assert kinds == ["state_change", "final_result"]
    assert events[0]["to"] == FINAL and machine.game_state == FINAL
    result = events[1]["final_result"]
    assert result["outcome"] == "defeat"
    assert result["stats"] == {"kills": 4, "placement": 3, "assists": 2, "damage": 900}
    assert result["live_stats"] == {"kills": 3}
    assert result["summary_complete"] is True and result["missing_summary_fields"] == []
    tie = result["tiebreaker"]
    assert tie["rule"] == TIEBREAKER_DAMAGE
    assert tie["metric"] == "damage"
    assert tie["trigger"] == "equal_kills"
    assert tie["verify_against"] == "ai_total_damage_dealt"
    assert tie["ai_total_damage_dealt"] == 900
    assert tie["blind_submission_required"] is True
    assert machine.finalize(31.0) == []
    snapshot = machine.snapshot()
    assert snapshot["game_state"] == FINAL
    assert snapshot["stats"]["damage"] == 900
    assert snapshot["stats"]["kills"] == 4 and snapshot["live_stats"]["kills"] == 3
    assert snapshot["final_result"]["tiebreaker"]["ai_total_damage_dealt"] == 900


def test_finalize_derives_outcome_and_supports_forced_finalize():
    # Placement #1 without an explicit victory banner -> victory.
    winner = machine_for("pubg")
    winner.apply_signals({}, 0.0)
    winner.apply_signals({"end_screen": True}, 10.0)
    for field_name, value in (("placement", 1), ("kills", 8), ("assists", 1), ("damage", 1500)):
        feed_summary(winner, field_name, value, 10, 12.0)
    result = [e for e in winner.finalize(20.0) if e["type"] == "final_result"][0]["final_result"]
    assert result["outcome"] == "victory"

    forced = machine_for("warzone")
    forced.apply_signals({}, 0.0)
    forced.apply_signals({"victory": True}, 50.0)
    events = forced.finalize(55.0, force=True)
    final = [e for e in events if e["type"] == "final_result"][0]["final_result"]
    assert forced.game_state == FINAL
    assert final["summary_complete"] is False
    assert final["missing_summary_fields"] == ["kills", "damage", "contracts"]
    assert final["outcome"] == "victory"

    # Sports: outcome comes from the voted scorebug points.
    sports = machine_for("madden27")
    sports.apply_signals({}, 0.0)
    sports.apply_signals({"final_banner": True}, 60.0)
    feed_summary(sports, "points", 21, 10, 61.0)
    feed_summary(sports, "opponent_points", 14, 10, 61.0)
    win = [e for e in sports.finalize(62.0) if e["type"] == "final_result"][0]["final_result"]
    assert win["outcome"] == "victory"

    tie = machine_for("madden27")
    tie.apply_signals({}, 0.0)
    tie.apply_signals({"final_banner": True}, 60.0)
    feed_summary(tie, "points", 10, 10, 61.0)
    feed_summary(tie, "opponent_points", 10, 10, 61.0)
    draw = [e for e in tie.finalize(62.0) if e["type"] == "final_result"][0]["final_result"]
    assert draw["outcome"] == "draw"
    assert draw["tiebreaker"] is None


def test_pubg_kill_race_tiebreaker_route_helper():
    required = route_tiebreaker("pubg", 7, 7)
    assert required["required"] is True
    assert required["rule"] == TIEBREAKER_DAMAGE
    assert required["metric"] == "damage"
    assert required["trigger"] == "equal_kills"
    assert required["verify_against"] == "ai_total_damage_dealt"
    assert required["blind_submission_required"] is True
    not_required = route_tiebreaker("pubg", 7, 8)
    assert not_required["required"] is False and not_required["rule"] == TIEBREAKER_DAMAGE
    assert route_tiebreaker("warzone", 7, 7)["required"] is False
    assert route_tiebreaker("pubg", None, 7)["required"] is False
    assert route_tiebreaker("PUBG", 3, 3)["required"] is True


# ---------------------------------------------------------------------------
# Twitch EventSub disconnects (stream.offline > 15 seconds)
# ---------------------------------------------------------------------------
def test_stream_offline_over_15s_emits_signal_and_marks_interrupted_review():
    machine = machine_for("warzone", team_size=4)
    machine.apply_signals({}, 1.0)
    assert machine.game_state == ACTIVE
    machine.handle_stream_offline(100.0)
    assert machine.review_state == REVIEW_NONE
    assert machine.check_disconnect(114.9) == []
    assert machine.check_disconnect(115.0) == []  # exactly 15s is not "> 15s"
    events = machine.check_disconnect(115.01)
    kinds = [e["type"] for e in events]
    assert kinds == ["review_state_change", "anti_cheat_signal"]
    review = events[0]
    assert review["to"] == REVIEW_INTERRUPTED and review["from"] == REVIEW_NONE
    signal = events[1]
    assert signal["signal_type"] == "stream_interrupted"
    assert signal["severity"] == "critical"
    assert signal["source"] == "twitch_helix"
    assert signal["evidence"]["review_state"] == REVIEW_INTERRUPTED
    assert signal["evidence"]["game_state"] == ACTIVE
    assert signal["evidence"]["threshold_seconds"] == 15.0
    assert signal["evidence"]["offline_seconds"] == pytest_approx(15.01)
    assert "INTERRUPTED_REVIEW" in signal["detail"]
    assert machine.review_state == REVIEW_INTERRUPTED
    # Only one alert, even if the stream stays offline.
    assert machine.check_disconnect(500.0) == []
    snap = machine.snapshot()
    assert snap["review_state"] == REVIEW_INTERRUPTED and snap["offline_since"] is None
    assert snap["offline_seconds"] == pytest_approx(15.01)
    # Later stat observations still work if the stream returns; review stays flagged.
    events = feed(machine, "kills", 4, 10, 600.0)
    assert any(e["type"] == "score_update" for e in events)
    assert machine.review_state == REVIEW_INTERRUPTED


class pytest_approx:
    def __init__(self, expected, tol=1e-6):
        self.expected = expected
        self.tol = tol

    def __eq__(self, other):
        return abs(float(other) - float(self.expected)) <= self.tol

    def __repr__(self):
        return f"approx({self.expected})"


def test_stream_online_cancels_short_drop_and_flags_long_drop():
    short = machine_for("warzone")
    short.apply_signals({}, 1.0)
    short.handle_stream_offline(200.0)
    assert short.handle_stream_online(210.0) == []
    assert short.review_state == REVIEW_NONE
    assert short.check_disconnect(300.0) == []
    assert short.offline_since is None

    late = machine_for("warzone")
    late.apply_signals({}, 1.0)
    late.handle_stream_offline(300.0)
    events = late.handle_stream_online(320.0)
    assert [e["type"] for e in events] == ["review_state_change", "anti_cheat_signal"]
    assert late.review_state == REVIEW_INTERRUPTED
    assert late.offline_since is None
    assert late.check_disconnect(400.0) == []


def test_stream_offline_ignored_outside_mid_match_states():
    waiting = machine_for("warzone")
    waiting.handle_stream_offline(0.0)
    assert waiting.check_disconnect(500.0) == []
    assert waiting.review_state == REVIEW_NONE

    warmup = machine_for("warzone")
    warmup.apply_signals({"warmup": True}, 1.0)
    warmup.handle_stream_offline(2.0)
    assert warmup.check_disconnect(100.0) == []
    assert warmup.review_state == REVIEW_NONE

    # Dropping before finalize (END_SCREEN, no final result) still counts as mid-match.
    ending = machine_for("pubg")
    ending.apply_signals({}, 0.0)
    ending.apply_signals({"victory": True}, 5.0)
    assert ending.game_state == END_SCREEN
    ending.handle_stream_offline(10.0)
    events = ending.check_disconnect(26.0)
    assert any(e["type"] == "anti_cheat_signal" for e in events)
    assert ending.review_state == REVIEW_INTERRUPTED

    # After the match is finalized a later offline notification is normal.
    final = machine_for("warzone")
    final.apply_signals({}, 0.0)
    final.apply_signals({"victory": True}, 5.0)
    final.finalize(6.0, force=True)
    assert final.game_state == FINAL
    final.handle_stream_offline(500.0)
    assert final.check_disconnect(600.0) == []
    assert final.review_state == REVIEW_NONE


def test_early_forfeit_does_not_override_interrupted_review():
    machine = machine_for("r6siege")
    machine.apply_signals({}, 1.0)
    machine.handle_stream_offline(10.0)
    events = machine.check_disconnect(30.0)
    assert any(e["type"] == "anti_cheat_signal" and e["signal_type"] == "stream_interrupted" for e in events)
    assert machine.review_state == REVIEW_INTERRUPTED
    events = machine.apply_signals({"main_menu": True}, 35.0)
    assert any(e["type"] == "anti_cheat_signal" and e["signal_type"] == "early_forfeit" for e in events)
    assert machine.game_state == EARLY_FORFEIT
    assert machine.review_state == REVIEW_INTERRUPTED


def test_stream_online_ignored_before_gameplay_and_after_final():
    waiting = machine_for("warzone")
    waiting.handle_stream_offline(1.0)
    assert waiting.handle_stream_online(40.0) == []
    assert waiting.review_state == REVIEW_NONE
    assert waiting.offline_seconds is None and waiting.offline_since is None

    final = machine_for("warzone")
    final.apply_signals({}, 0.0)
    final.apply_signals({"victory": True}, 5.0)
    final.finalize(6.0, force=True)
    assert final.game_state == FINAL
    final.handle_stream_offline(100.0)
    assert final.handle_stream_online(140.0) == []
    assert final.review_state == REVIEW_NONE and final.offline_seconds is None

    # An END_SCREEN drop before finalize is still mid-match and flags on reconnect.
    ending = machine_for("pubg")
    ending.apply_signals({}, 0.0)
    ending.apply_signals({"defeat": True}, 5.0)
    assert ending.game_state == END_SCREEN
    ending.handle_stream_offline(10.0)
    events = ending.handle_stream_online(31.0)
    assert any(e["type"] == "anti_cheat_signal" and e["signal_type"] == "stream_interrupted" for e in events)
    assert ending.review_state == REVIEW_INTERRUPTED

