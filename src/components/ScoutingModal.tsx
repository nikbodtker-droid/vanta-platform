import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  Clock,
  ShieldCheck,
  Sparkles,
  Swords,
  X,
} from 'lucide-react';
import type { Player, QuickMatchConfig } from '../types';
import { NEW_PLAYER_THRESHOLD } from '../data/games';
import { restrictedTeamsSummary } from '../data/gameCatalog';
import { formatBadge, formatRulePills, gameArt } from '../lib/platform';
import { formatWinRate, money, round2 } from '../lib/format';
import { h2hFeeAmount, h2hNetPayout, h2hPot, pctLabel } from '../lib/fees';
import { spendPreview } from '../lib/monetization';
import { useApp } from '../context/AppContext';
import { EntryPaymentNote } from './EntryPaymentNote';
import { GameRulesPanel } from './GameRulesPanel';
import {
  Avatar,
  Modal,
  NewPlayerBadge,
  PlatformChip,
  RecentForm,
  SrPill,
} from './ui';

const ACCEPT_WINDOW_MS = 15_000;
const RING_RADIUS = 22;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function ScoutingModal({
  opponent,
  config,
  onAccept,
  onDecline,
}: {
  opponent: Player | null;
  config: QuickMatchConfig | null;
  onAccept: () => void;
  onDecline: (auto?: boolean) => void;
}) {
  const { profile, db, gameOf, formatOf } = useApp();
  const [msLeft, setMsLeft] = useState(ACCEPT_WINDOW_MS);
  const firedRef = useRef(false);
  const declineRef = useRef(onDecline);
  declineRef.current = onDecline;

  const open = Boolean(opponent && config);

  useEffect(() => {
    if (!open || !opponent) return;
    firedRef.current = false;
    const deadline = Date.now() + ACCEPT_WINDOW_MS;
    setMsLeft(ACCEPT_WINDOW_MS);
    const id = window.setInterval(() => {
      const left = Math.max(0, deadline - Date.now());
      setMsLeft(left);
      if (left <= 0 && !firedRef.current) {
        firedRef.current = true;
        window.clearInterval(id);
        declineRef.current(true);
      }
    }, 50);
    return () => window.clearInterval(id);
  }, [open, opponent]);

  if (!opponent || !config) return null;

  const game = gameOf(config.game);
  const seconds = Math.max(0, Math.ceil(msLeft / 1000));
  const pct = Math.max(0, Math.min(100, (msLeft / ACCEPT_WINDOW_MS) * 100));
  const offset = RING_CIRCUMFERENCE * (1 - pct / 100);
  const urgent = seconds <= 5;

  const matches = opponent.wins + opponent.losses;
  const isNew = matches < NEW_PLAYER_THRESHOLD;
  const winRate = formatWinRate(opponent.wins, opponent.losses);
  const diff = opponent.sr - profile.sr;
  const pot = h2hPot(config.entryFee);
  const net = h2hNetPayout(pot, db.settings);
  // Priority spend: Play Credits first, then Available Cash.
  const spend = spendPreview(db.wallet, config.entryFee);
  const canAfford = spend.ok;
  const balanceAfter = Math.max(0, round2(db.wallet.available - spend.cash));
  const scalePct = (sr: number) => Math.max(2, Math.min(98, ((sr - 800) / 1200) * 100));
  const windowMins = db.rules.matchExpirationMins;
  const windowHoursLabel = windowMins % 60 === 0 ? `${windowMins / 60} hours` : `${windowMins} minutes`;
  const windowAdjective = windowMins % 60 === 0 ? `${windowMins / 60}-hour` : `${windowMins}-minute`;
  const windowClock = `${String(Math.floor(windowMins / 60)).padStart(2, '0')}:${String(windowMins % 60).padStart(2, '0')}:00`;
  const windowRuleLabel = `${windowHoursLabel} (${windowClock})`;

  return (
    <Modal
      open={open}
      onClose={() => declineRef.current(false)}
      size="lg"
      dismissible={false}
      labelledBy="scout-title"
      className="scout-modal"
    >
      <div className="scout-head">
        <div>
          <span className="eyebrow">
            <span className="live-dot" /> MATCH FOUND // SCOUTING REPORT
          </span>
          <h2 id="scout-title">Do you accept this matchup?</h2>
        </div>
        <div className={`scout-ring ${urgent ? 'urgent' : ''}`} aria-label={`${seconds} seconds left to accept`}>
          <svg viewBox="0 0 56 56" aria-hidden="true">
            <circle cx="28" cy="28" r={RING_RADIUS} className="scout-ring-track" />
            <circle
              cx="28"
              cy="28"
              r={RING_RADIUS}
              className="scout-ring-fill"
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={offset}
              transform="rotate(-90 28 28)"
            />
          </svg>
          <div className="scout-ring-label">
            <strong>{seconds}</strong>
            <span>SEC</span>
          </div>
        </div>
      </div>

      <div className="scout-config-strip">
        <div className="scout-config-art" style={{ backgroundImage: `url("${gameArt(game)}")` }} />
        <div className="scout-config-main">
          <strong>{game.name}</strong>
          <span>
            {config.format} · {config.platform} · {config.mode === 'balanced' ? 'Balanced Skill' : 'Any Skill'}
          </span>
          {(() => {
            const formatDef = formatOf(config.game, config.format);
            const rules = formatRulePills(formatDef);
            const badge = formatBadge(formatDef);
            const restricted = config.restrictedTeams ?? [];
            return (
              <div className="scout-rule-pills">
                {badge && <span className="h2h-format-badge">{badge}</span>}
                {rules.map((rule) => (
                  <span key={rule} className="h2h-rule-pill">
                    {rule}
                  </span>
                ))}
                {restricted.length > 0 && (
                  <span
                    className="h2h-rule-pill restricted"
                    title={`Restricted Teams: ${restrictedTeamsSummary(restricted)}`}
                  >
                    Restricted Teams
                  </span>
                )}
              </div>
            );
          })()}
        </div>
        <div className="scout-config-stake">
          <span>ENTRY</span>
          <strong>{money(config.entryFee)}</strong>
        </div>
        <div className="scout-config-stake">
          <span>NET PRIZE</span>
          <strong className="emerald">{money(net)}</strong>
        </div>
      </div>

      <div className="modal-body scout-body">
        <div className="scout-grid">
          <section className="scout-opponent">
            <div className="scout-opponent-top">
              <span className="eyebrow">YOUR OPPONENT</span>
              {isNew ? (
                <NewPlayerBadge />
              ) : (
                <span className="badge badge-cyan">
                  <ShieldCheck size={11} /> ESTABLISHED
                </span>
              )}
            </div>
            <div className="scout-identity">
              <Avatar name={opponent.username} accent={opponent.accent} size={78} />
              <div>
                <h3>{opponent.username}</h3>
                <code className="mono-muted">{opponent.gamertag}</code>
                <div className="scout-identity-tags">
                  <PlatformChip platform={opponent.platform} />
                  <SrPill sr={opponent.sr} />
                </div>
              </div>
            </div>

            <div className="scout-form-row">
              <div>
                <span className="field-label">RECENT FORM · LAST 5</span>
                <div className="scout-form-line">
                  <RecentForm form={opponent.recentForm} />
                  <span className="mono-muted">
                    {matches === 0
                      ? 'First match'
                      : isNew
                        ? `${matches} match${matches === 1 ? '' : 'es'} played`
                        : `${matches} matches played`}
                  </span>
                </div>
              </div>
            </div>

            <div className="sr-compare">
              <div className="field-label">SKILL RATING COMPARISON</div>
              <div className="sr-scale">
                <div className="sr-scale-track">
                  <span className="sr-marker you" style={{ left: `${scalePct(profile.sr)}%` }} />
                  <span className="sr-marker opp" style={{ left: `${scalePct(opponent.sr)}%` }} />
                </div>
                <div className="sr-scale-legend">
                  <span>
                    <i className="dot cyan" /> YOU · {profile.sr} SR
                  </span>
                  <span>
                    <i className="dot amber" /> {opponent.username.toUpperCase()} · {opponent.sr} SR
                  </span>
                </div>
              </div>
              <p className="scout-diff">
                {diff === 0
                  ? 'Dead-even Skill Rating matchup.'
                  : `${opponent.username} is ${Math.abs(diff)} SR ${diff > 0 ? 'above' : 'below'} you.`}
              </p>
            </div>
          </section>

          <section className="scout-stats">
            <div className="scout-stat-tile">
              <span className="scout-stat-label">WIN / LOSS RECORD</span>
              <strong>
                {opponent.wins}
                <em>W</em> – {opponent.losses}
                <em>L</em>
              </strong>
              <span className="scout-stat-sub">{winRate === '—' ? 'No matches yet' : `${winRate} win rate`}</span>
            </div>
            <div className="scout-stat-tile">
              <span className="scout-stat-label">WIN RATE</span>
              <strong>{winRate}</strong>
              <span className="scout-stat-sub">Across {matches} matches</span>
            </div>
            <div className="scout-stat-tile">
              <span className="scout-stat-label">CLEAN MATCH / FAIR PLAY</span>
              <strong className="emerald">{opponent.fairPlayPct}%</strong>
              <span className="scout-stat-sub">Completed without disputes</span>
            </div>
            <div className="scout-stat-tile">
              <span className="scout-stat-label">PLAYER STATUS</span>
              <strong className={isNew ? 'amber' : 'cyan'}>
                {isNew ? 'NEW PLAYER' : 'SEASONED'}
              </strong>
              <span className="scout-stat-sub">
                {isNew ? 'Fewer than 5 matches played' : '5+ matches played'}
              </span>
            </div>

            <div className="scout-stakes">
              <div>
                <span className="field-label">ENTRY TO LOCK</span>
                <strong>{money(config.entryFee)}</strong>
              </div>
              <div>
                <span className="field-label">NET WINNER PRIZE</span>
                <strong className="emerald">{money(net)}</strong>
              </div>
              <div>
                <span className="field-label">CASH AFTER LOCK</span>
                <strong className={canAfford ? '' : 'crimson'}>
                  {canAfford ? money(balanceAfter) : 'Needs deposit'}
                </strong>
              </div>
            </div>
            <p className="scout-fee-note">
              Total prize pool {money(pot)} · {pctLabel(db.settings.h2hFeePct)} platform software fee{' '}
              {money(h2hFeeAmount(pot, db.settings))} · Winner receives {money(net)}.
            </p>
            <EntryPaymentNote amount={config.entryFee} kind="h2h" compact />
            {!canAfford && (
              <div className="form-error">
                <Sparkles size={15} />
                Play Credits plus Available Cash don&apos;t cover this entry yet. Add funds to lock
                the match — Play Credits are applied first automatically.
              </div>
            )}
          </section>
        </div>
        <div className="scout-rules-note">
          <strong>
            <Clock size={13} /> {windowAdjective.toUpperCase()} MATCH COUNTDOWN &amp; 100% REFUND
          </strong>
          <p>
            Matches must be played and a score reported within <strong>{windowRuleLabel}</strong> of
            acceptance. If no score is submitted when the {windowAdjective} timer expires, both players
            automatically receive a <strong>100% full refund</strong> ($0 fee).
          </p>
          <p>
            When both players report or confirm the same score, funds release <strong>instantly</strong>{' '}
            (and tournament winners advance immediately). Otherwise, the opponent has{' '}
            <strong>{db.rules.scoreConfirmMins} minutes</strong> to confirm or dispute before the score
            auto-confirms.
          </p>
        </div>
        <GameRulesPanel compact gameId={config.game} formatName={config.format} />
      </div>

      <div className="scout-foot">
        <div className="scout-foot-note">
          <Clock size={15} />
          <span>
            <strong>{seconds}s left.</strong> Entry locks only after you accept. Search resets if the timer runs out.
          </span>
        </div>
        <div className="scout-foot-actions">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              if (firedRef.current) return;
              firedRef.current = true;
              declineRef.current(false);
            }}
          >
            <X size={16} />
            Decline
          </button>
          <button
            type="button"
            className="btn btn-cash"
            onClick={() => {
              if (firedRef.current) return;
              firedRef.current = true;
              onAccept();
            }}
          >
            <Check size={17} strokeWidth={2.8} />
            Accept &amp; Lock Entry
            <span className="btn-price">{money(config.entryFee)}</span>
            <ArrowRight size={16} />
          </button>
        </div>
      </div>
    </Modal>
  );
}
