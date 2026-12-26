import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Check,
  Clock,
  Crown,
  Gamepad2,
  Link2,
  ShieldCheck,
  UserPlus,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type {
  QuickMatchConfig,
  SkillRestriction,
  TeamPaymentMode,
} from '../types';
import { MOCK_PLAYERS } from '../data/seed';
import { pctLabel } from '../lib/fees';
import { money, round2 } from '../lib/format';
import { gamertagRequirement } from '../lib/gamertags';
import { gameArt } from '../lib/platform';
import {
  TEAM_INVITE_MINS,
  clampTeammateSharePct,
  h2hFeeTiers,
  singlePayerCopy,
  splitEntryCopy,
  teamEntryDue,
  teamPotMath,
  teamSplitForTeam,
  teammateLinkedGamertag,
  validateTeammate,
  type TeamBreakdownCopyParams,
} from '../lib/teamMatch';
import { Avatar } from './ui';
import { TeamBreakdownCard } from './TeamBreakdownCard';

export interface TeamMatchCreatedInfo {
  matchId: string;
  pot: number;
  captainPaid: number;
  teammateName: string;
  paymentMode: TeamPaymentMode;
  teammateSharePct: number;
}

interface TeamMatchModalProps {
  open: boolean;
  intent: 'matchmaking' | 'challenge';
  config: QuickMatchConfig;
  approvalRequired: boolean;
  skillRestriction: SkillRestriction;
  restrictedTeams: string[];
  onClose: () => void;
  onCreated: (info: TeamMatchCreatedInfo) => void;
  onNeedFunds: (needed: number, totalPot: number) => void;
}

/**
 * 2v2 Match Creation Modal. The selected Match Tier is the Total Prize
 * Pool; Team Entry = 50% per side and Per-Player Entry Share = 25%. The existing
 * platform fee (h2hFeePct) is applied to the prize pool and never modified here.
 */
export function TeamMatchModal({
  open,
  intent,
  config,
  approvalRequired,
  skillRestriction,
  restrictedTeams,
  onClose,
  onCreated,
  onNeedFunds,
}: TeamMatchModalProps) {
  const { db, createTeamMatch, gameOf, formatOf, toast } = useApp();
  const game = gameOf(config.game);
  const formatConfig = formatOf(config.game, config.format);
  const tiers = useMemo(
    () => h2hFeeTiers(formatConfig.entryFeeTiers, formatConfig),
    [formatConfig],
  );
  const requiredGamertag = gamertagRequirement(game);

  const [pot, setPot] = useState(config.entryFee);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [paymentMode, setPaymentMode] = useState<TeamPaymentMode>('split_entry');
  const [teammateShare, setTeammateShare] = useState(0);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Reset the modal every time it opens.
  useEffect(() => {
    if (!open) return;
    setPot(tiers.includes(config.entryFee) ? config.entryFee : (tiers.includes(25) ? 25 : tiers[0] ?? config.entryFee));
    setQuery('');
    setSelectedId(null);
    setShowSuggestions(false);
    setPaymentMode('split_entry');
    setTeammateShare(0);
    setSubmitError(null);
    setSubmitting(false);
  }, [open, config.entryFee, tiers]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const math = teamPotMath(pot, db.settings);
  const payoutSplit = teamSplitForTeam({ paymentMode, teammateSharePct: teammateShare }, math.netTeamWinnings);
  const captainDue = teamEntryDue(math, paymentMode);
  const teammateEntryCost = paymentMode === 'split_entry' ? math.playerShare : 0;
  const feeLabel = pctLabel(db.settings.h2hFeePct);
  const walletTotal = Math.round(((db.wallet.unplayedDeposit ?? 0) + db.wallet.playCredits + db.wallet.available) * 100) / 100;
  const breakdownParams: TeamBreakdownCopyParams = {
    teamEntry: math.teamEntry,
    playerShare: math.playerShare,
    totalPot: math.totalPot,
    fee: math.fee,
    net: math.netTeamWinnings,
    championPrize: math.netTeamWinnings,
    paidPlaces: 1,
    teams: 2,
    feeLabel,
    scope: 'match',
  };
  // Exact explanation copy updates live with the selected payment option.
  const breakdownCopy =
    paymentMode === 'split_entry' ? splitEntryCopy(breakdownParams) : singlePayerCopy(breakdownParams);

  const validation = validateTeammate(db, query, {
    game: config.game,
    paymentMode,
    playerShare: math.playerShare,
  });
  const selectedTeammate = validation.player;
  const linkedTag = selectedTeammate ? teammateLinkedGamertag(selectedTeammate, config.game) : null;

  const suggestions = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/^@/, '');
    const pool = MOCK_PLAYERS.filter(
      (player) =>
        player.id !== selectedId &&
        player.username.toLowerCase() !== db.profile.username.toLowerCase(),
    );
    const matched = q
      ? pool.filter(
          (player) =>
            player.username.toLowerCase().includes(q) ||
            player.gamertag.toLowerCase().includes(q),
        )
      : pool;
    return [...matched]
      .sort((a, b) => a.username.localeCompare(b.username))
      .slice(0, 7);
  }, [query, selectedId, db.profile.username]);

  if (!open) return null;

  const handleQueryChange = (value: string) => {
    setQuery(value);
    setSelectedId(null);
    setShowSuggestions(true);
    setSubmitError(null);
  };

  const handleSelect = (playerId: string) => {
    const player = MOCK_PLAYERS.find((item) => item.id === playerId);
    if (!player) return;
    setQuery(player.username);
    setSelectedId(player.id);
    setShowSuggestions(false);
    setSubmitError(null);
  };

  const handleShareInput = (raw: string) => {
    const next = raw === '' ? 0 : Number(raw);
    setTeammateShare(clampTeammateSharePct(Number.isFinite(next) ? next : 0));
  };

  const handleSubmit = () => {
    if (submitting) return;
    if (!validation.ok || !validation.player) {
      setSubmitError(validation.message ?? 'Select an eligible teammate.');
      return;
    }
    setSubmitting(true);
    const result = createTeamMatch({
      game: config.game,
      platforms: [config.platform],
      platform: config.platform,
      format: config.format,
      totalPot: pot,
      paymentMode,
      teammateSharePct: payoutSplit.teammateSharePct,
      teammateId: validation.player.id,
      teammateUsername: validation.player.username,
      intent,
      skillRestriction,
      approvalRequired: intent === 'challenge' ? approvalRequired : false,
      restrictedTeams,
    });
    setSubmitting(false);
    if (result.ok && result.matchId) {
      onCreated({
        matchId: result.matchId,
        pot: math.totalPot,
        captainPaid: captainDue,
        teammateName: validation.player.username,
        paymentMode,
        teammateSharePct: payoutSplit.teammateSharePct,
      });
      return;
    }
    if (result.reason === 'geo') return;
    if (result.reason === 'insufficient') {
      onNeedFunds(captainDue, math.totalPot);
      return;
    }
    const message =
      result.message ?? result.blocked ?? 'Could not create this 2v2 match. Check the teammate and prize pool selection.';
    setSubmitError(message);
    toast(message, 'warn');
  };

  return createPortal(
    <div
      className="tm-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="tm-modal glass-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="team-match-modal-title"
      >
        <header className="tm-head">
          <div className="tm-head-copy">
            <span className="eyebrow">
              <Users size={13} /> 2V2 MATCH CREATION // TOTAL PRIZE POOL
            </span>
            <h2 id="team-match-modal-title">
              {intent === 'challenge' ? 'Create 2v2 Challenge' : 'Create 2v2 Match'}
            </h2>
            <p>
              Your selected Match Tier sets the <strong>Total Prize Pool</strong>. The existing{' '}
              <strong>{feeLabel}</strong> platform fee applies to the prize pool. Invite your teammate — the match
              stays <strong>PENDING_TEAMMATE</strong> for {TEAM_INVITE_MINS} minutes; decline or expiry cancels
              the match and refunds the Captain 100%.
            </p>
          </div>
          <button type="button" className="tm-close" onClick={onClose} aria-label="Close match creation modal">
            <X size={18} />
          </button>
        </header>

        <div className="tm-body">
          <section className="tm-section tm-summary" aria-label="Match summary">
            <div className="tm-summary-head">
              <div className="tm-game-line">
                <span className="tm-game-icon">
                  <img src={gameArt(game)} alt="" />
                </span>
                <div>
                  <strong>{game.name}</strong>
                  <span>
                    {config.format} · {config.platform} · 2v2
                    {intent === 'challenge'
                      ? approvalRequired
                        ? ' · Open challenge · approval required'
                        : ' · Instant accept challenge'
                      : ' · Matchmaking'}
                  </span>
                </div>
              </div>
              <span className="tm-mode-pill">
                <Users size={12} /> 2v2 DUO
              </span>
            </div>

            <div className="tm-pot-block">
              <span className="mm-label">TOTAL PRIZE POOL (MATCH TIER)</span>
              <div className="mm-entry-pills team-pot-pills" role="group" aria-label="Total Prize Pool">
                {tiers.map((amount) => (
                  <button
                    key={amount}
                    type="button"
                    className={`mm-entry-pill ${pot === amount ? 'active' : ''}`}
                    aria-pressed={pot === amount}
                    onClick={() => setPot(amount)}
                  >
                    ${amount}
                  </button>
                ))}
              </div>
            </div>

          </section>

          <section className="tm-section tm-teammate" aria-label="Select teammate">
            <div className="tm-section-head">
              <span className="mm-label">SELECT TEAMMATE</span>
              <span className="tm-step-pill">1 · INVITE</span>
            </div>
            <div className="tm-autocomplete">
              <div className={`tm-search ${selectedTeammate && validation.ok ? 'valid' : query ? 'invalid' : ''}`}>
                <UserPlus size={16} />
                <input
                  id="tm-teammate-input"
                  type="text"
                  role="combobox"
                  aria-expanded={showSuggestions}
                  aria-controls="tm-teammate-suggestions"
                  aria-autocomplete="list"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Search VANTA username…"
                  value={query}
                  onChange={(event) => handleQueryChange(event.target.value)}
                  onFocus={() => setShowSuggestions(true)}
                  onBlur={() => window.setTimeout(() => setShowSuggestions(false), 120)}
                />
                {selectedTeammate && validation.ok && <Check size={16} className="tm-valid-check" />}
              </div>
              {showSuggestions && suggestions.length > 0 && (
                <ul className="tm-suggestions" id="tm-teammate-suggestions" role="listbox">
                  {suggestions.map((player) => {
                    const check = validateTeammate(db, player.username, {
                      game: config.game,
                      paymentMode,
                      playerShare: math.playerShare,
                    });
                    const tag = teammateLinkedGamertag(player, config.game);
                    return (
                      <li key={player.id} role="option" aria-selected={selectedId === player.id}>
                        <button
                          type="button"
                          className={`tm-suggestion ${check.ok ? '' : 'ineligible'}`}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => handleSelect(player.id)}
                        >
                          <Avatar name={player.username} accent={player.accent} size={32} />
                          <span className="tm-suggestion-copy">
                            <strong>
                              {player.username}
                              <em>{player.sr} SR</em>
                            </strong>
                            <span>
                              {tag ? (
                                <>
                                  <Link2 size={11} /> {tag}
                                </>
                              ) : (
                                <>
                                  <AlertTriangle size={11} /> No {requiredGamertag.label} linked
                                </>
                              )}
                              {check.walletBalance !== null && <> · Wallet {money(check.walletBalance)}</>}
                            </span>
                          </span>
                          {check.ok ? (
                            <span className="tm-suggestion-ok">ELIGIBLE</span>
                          ) : (
                            <span className="tm-suggestion-bad">NOT ELIGIBLE</span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {query && !validation.ok && validation.message && (selectedTeammate || suggestions.length === 0) && (
              <p className="tm-validation error" role="alert">
                <AlertTriangle size={13} /> {validation.message}
              </p>
            )}
            {query && !validation.ok && !selectedTeammate && suggestions.length > 0 && (
              <p className="tm-validation hint">
                <UserPlus size={13} /> Pick a player from the autocomplete suggestions to validate eligibility.
              </p>
            )}
            {query && validation.ok && selectedTeammate && (
              <div className="tm-validation ok" role="status">
                <div>
                  <Check size={14} />
                  <span>
                    <strong>{selectedTeammate.username}</strong> is eligible
                    {validation.walletBalance !== null ? <> · Sandbox wallet {money(validation.walletBalance)}</> : null}
                  </span>
                </div>
                {linkedTag ? (
                  <span className="tm-tag-line ok">
                    <ShieldCheck size={12} /> {requiredGamertag.label} linked: <code>{linkedTag}</code>
                  </span>
                ) : (
                  <span className="tm-tag-line warn">
                    <AlertTriangle size={12} /> No {requiredGamertag.label} linked yet — they cannot accept the
                    invite until they link one.
                  </span>
                )}
              </div>
            )}
          </section>

          <section className="tm-section tm-split" aria-label="Payment and prize split">
            <div className="tm-section-head">
              <span className="mm-label">PAYMENT &amp; PRIZE SPLIT</span>
              <span className="tm-step-pill">2 · SPLIT</span>
            </div>

            <div className="tm-mode-grid" role="radiogroup" aria-label="Payment and prize split mode">
              <button
                type="button"
                role="radio"
                aria-checked={paymentMode === 'split_entry'}
                className={`tm-mode-card ${paymentMode === 'split_entry' ? 'active' : ''}`}
                onClick={() => setPaymentMode('split_entry')}
              >
                <span className="tm-radio" aria-hidden="true">
                  {paymentMode === 'split_entry' && <Check size={12} strokeWidth={3} />}
                </span>
                <span className="tm-mode-copy">
                  <strong>Split Entry (50/50 Per Player)</strong>
                  <span>
                    Each teammate covers half: <b>{money(math.playerShare)}</b> per player now (25% of the{' '}
                    {money(math.totalPot)} total prize pool). Because both players pay equally, the{' '}
                    <b>{money(math.netTeamWinnings)} Net Team Prize</b> are automatically split 50/50:{' '}
                    <b>{money(payoutSplit.captainPayout)}</b> each after the {feeLabel} fee.
                  </span>
                </span>
                <span className="tm-mode-tag">MODE A</span>
              </button>

              <button
                type="button"
                role="radio"
                aria-checked={paymentMode === 'captain_covers'}
                className={`tm-mode-card ${paymentMode === 'captain_covers' ? 'active' : ''}`}
                onClick={() => setPaymentMode('captain_covers')}
              >
                <span className="tm-radio" aria-hidden="true">
                  {paymentMode === 'captain_covers' && <Check size={12} strokeWidth={3} />}
                </span>
                <span className="tm-mode-copy">
                  <strong>Single Payer (Captain Covers Full Team Entry)</strong>
                  <span>
                    You cover the entire <b>{money(math.teamEntry)}</b> team entry now (50% of the{' '}
                    {money(math.totalPot)} total prize pool). Your teammate pays <b>$0.00</b> today, and you set their
                    custom prize percentage below. They must accept the prize split terms before the match is
                    finalized.
                  </span>
                </span>
                <span className="tm-mode-tag">MODE B</span>
              </button>
            </div>

            <TeamBreakdownCard
              eyebrow="ENTRY BREAKDOWN"
              rows={[
                {
                  label: 'Total Prize Pool',
                  value: money(math.totalPot),
                  hint: `Each team puts up ${money(math.teamEntry)} (2 teams)`,
                },
                {
                  label: `Platform Fee (${feeLabel})`,
                  value: `−${money(math.fee)}`,
                  hint: `${feeLabel} of the ${money(math.totalPot)} total prize pool`,
                  tone: 'amber',
                },
                {
                  label: 'Net Team Prize',
                  value: money(math.netTeamWinnings),
                  hint: `${money(math.totalPot)} − ${money(math.fee)} fee to the winning team`,
                  tone: 'emerald',
                },
              ]}
              note={breakdownCopy}
            >
              {paymentMode === 'captain_covers' ? (
                <div className="tm-share-box">
                <div className="tm-share-head">
                  <label htmlFor="tm-share-range">TEAMMATE PRIZE SHARE</label>
                  <div className="tm-share-input">
                    <input
                      type="number"
                      min={0}
                      max={50}
                      step={1}
                      value={teammateShare}
                      onChange={(event) => handleShareInput(event.target.value)}
                      aria-label="Teammate Prize Share percent"
                    />
                    <span>%</span>
                  </div>
                </div>
                <input
                  id="tm-share-range"
                  className="tm-range"
                  type="range"
                  min={0}
                  max={50}
                  step={1}
                  value={teammateShare}
                  onChange={(event) => handleShareInput(event.target.value)}
                  aria-valuetext={`${teammateShare}% to teammate`}
                />
                <div className="tm-range-scale">
                  <span>0% · {money(0)}</span>
                  <span>25% · {money(round2(math.netTeamWinnings * 0.25))}</span>
                  <span>50% · {money(round2(math.netTeamWinnings * 0.5))}</span>
                </div>
                </div>
              ) : (
                <div className="tm-locked-split">
                  <ShieldCheck size={16} />
                  <div>
                    <strong>
                      Split Entry locks a 50/50 split of Net Team Prize after the {feeLabel} platform fee.
                    </strong>
                    <span>
                      {money(math.totalPot)} Total Prize Pool − {money(math.fee)} fee = {money(math.netTeamWinnings)} · Captain{' '}
                      {payoutSplit.captainSharePct}% = <b>{money(payoutSplit.captainPayout)}</b> / Teammate{' '}
                      {payoutSplit.teammateSharePct}% = <b>{money(payoutSplit.teammatePayout)}</b> ·{' '}
                      {selectedTeammate?.username ?? 'Teammate'} pays {money(math.playerShare)} on accept.
                    </span>
                  </div>
                </div>
              )}
            </TeamBreakdownCard>

            <div className="tm-preview" aria-live="polite">
              <div className="tm-preview-head">
                <span className="mm-label">
                  LIVE PRIZE PREVIEW · {paymentMode === 'split_entry' ? '50/50 ' : ''}AFTER {feeLabel} FEE
                </span>
                <span>
                  Net Team Prize <strong>{money(math.netTeamWinnings)}</strong> from {money(math.totalPot)}{' '}
                  Total Prize Pool
                </span>
              </div>
              <div className="tm-payout-cards">
                <div className="tm-payout-card captain">
                  <span>
                    <Crown size={13} /> CAPTAIN · {payoutSplit.captainSharePct}% · YOU
                  </span>
                  <strong>{money(payoutSplit.captainPayout)}</strong>
                  <em>wins if your team wins</em>
                </div>
                <div className="tm-payout-card teammate">
                  <span>
                    <Users size={13} /> TEAMMATE · {payoutSplit.teammateSharePct}% ·{' '}
                    {(selectedTeammate?.username ?? 'Invited player').toUpperCase()}
                  </span>
                  <strong>{money(payoutSplit.teammatePayout)}</strong>
                  <em>wins if your team wins</em>
                </div>
              </div>
            </div>
          </section>

          <section className="tm-escrow-strip" aria-label="Escrow summary today">
            <div>
              <span>CAPTAIN PAYS TODAY</span>
              <strong>{money(captainDue)}</strong>
              <em>
                {paymentMode === 'split_entry'
                  ? '1 player share · 50% of Team Entry'
                  : '2 player shares · 100% Team Entry'}
              </em>
            </div>
            <div>
              <span>TEAMMATE PAYS ON ACCEPT</span>
              <strong className={teammateEntryCost === 0 ? 'emerald' : undefined}>
                {money(teammateEntryCost)}
              </strong>
              <em>{teammateEntryCost === 0 ? 'Covered by Captain' : '1 player share · 50% of Team Entry'}</em>
            </div>
            <div>
              <span>INVITE TIMER</span>
              <strong>
                <Clock size={15} /> {TEAM_INVITE_MINS}:00
              </strong>
              <em>Decline or expiry = 100% Captain refund</em>
            </div>
            <div>
              <span>YOUR WALLET AVAILABLE</span>
              <strong>
                <Wallet size={15} /> {money(walletTotal)}
              </strong>
              <em>Play Credits + Available Cash</em>
            </div>
          </section>
        </div>

        <footer className="tm-foot">
          {submitError && (
            <p className="tm-error" role="alert">
              <AlertTriangle size={14} /> {submitError}
            </p>
          )}
          <div className="tm-foot-actions">
            <span className="tm-foot-note">
              <Gamepad2 size={13} /> Match status after creation: <b>PENDING_TEAMMATE</b>
            </span>
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleSubmit}
              disabled={!validation.ok || submitting}
              title={
                validation.ok
                  ? undefined
                  : validation.message ??
                    'Search and select an eligible teammate username to send the invite.'
              }
            >
              <UserPlus size={16} /> Send Invite &amp; Lock {money(captainDue)}
            </button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
