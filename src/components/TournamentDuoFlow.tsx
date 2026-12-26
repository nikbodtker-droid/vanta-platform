import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  BadgeCheck,
  CheckCircle2,
  Clock,
  Coins,
  Copy,
  Crown,
  Eye,
  Hourglass,
  Info,
  Plus,
  Search,
  Send,
  ShieldCheck,
  Swords,
  Trophy,
  Users,
  Wallet,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { DuoInvite, DuoPaymentMode, GameConfig, Player, Tournament } from '../types';
import { MOCK_PLAYERS } from '../data/seed';
import { getTier } from '../data/games';
import { countdownParts, money, round2 } from '../lib/format';
import { spendPreview } from '../lib/monetization';
import {
  DUO_MIN_ACCOUNT_MATCHES,
  duoCaptainDue,
  duoCaptainEligibility,
  duoInvitePath,
  duoInviteSharePct,
  duoInviteStatusLabel,
  duoPartnerCandidate,
  duoPartnerDue,
  duoPartnerShareStatus,
  duoShare,
  duoTournamentBreakdown,
  duoTournamentCopy,
  duoTournamentTeammateCopy,
  searchDuoPartners,
  type DuoEligibilityCheck,
} from '../lib/tournamentDuo';
import { clampTeammateSharePct, lockedTeammateSharePct, teamPayoutSplit } from '../lib/teamMatch';
import { useNow } from '../hooks/useNow';
import { Avatar, Modal, ModalClose } from './ui';
import { EntryPaymentNote } from './EntryPaymentNote';
import { PayoutTermsCheck } from './PayoutTermsCheck';
import { TeamBreakdownCard } from './TeamBreakdownCard';

/* ------------------------------------------------------------------ */
/* Shared bits                                                         */
/* ------------------------------------------------------------------ */

async function copyInviteLink(invite: Pick<DuoInvite, 'id' | 'tournamentId'>): Promise<boolean> {
  const url = `${window.location.origin}${duoInvitePath(invite.tournamentId, invite.id)}`;
  try {
    await navigator.clipboard.writeText(url);
    return true;
  } catch {
    try {
      const field = document.createElement('textarea');
      field.value = url;
      field.setAttribute('readonly', '');
      field.style.position = 'fixed';
      field.style.opacity = '0';
      document.body.appendChild(field);
      field.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(field);
      return ok;
    } catch {
      return false;
    }
  }
}

function EligibilityList({ checks }: { checks: DuoEligibilityCheck[] }) {
  return (
    <ul className="duo-elig-list">
      {checks.map((check) => {
        const Icon: LucideIcon = check.ok ? CheckCircle2 : XCircle;
        return (
          <li key={check.key} className={check.ok ? 'is-ok' : 'is-bad'}>
            <Icon size={15} />
            <div>
              <strong>{check.label}</strong>
              <span>{check.detail}</span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/* ------------------------------------------------------------------ */
/* Captain: pre-registration partner picker + payment choice           */
/* ------------------------------------------------------------------ */

export function DuoRegisterModal({
  tournament,
  open,
  onClose,
  onSent,
}: {
  tournament: Tournament;
  open: boolean;
  onClose: () => void;
  onSent: (inviteId: string) => void;
}) {
  const { db, profile, gameOf, sendDuoTournamentInvite, openDeposit, toast } = useApp();
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [paymentMode, setPaymentMode] = useState<DuoPaymentMode>('captain_covers');
  const [teammateShare, setTeammateShare] = useState(0);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedId(null);
    setPaymentMode('captain_covers');
    setTeammateShare(0);
    setError('');
  }, [open]);

  const game: GameConfig = gameOf(tournament.game);
  const entryFee = round2(tournament.entryFee);
  const paidEvent = entryFee > 0;
  const share = duoShare(entryFee);
  const effectivePaymentMode: DuoPaymentMode = paidEvent ? paymentMode : 'captain_covers';
  const singlePayer = effectivePaymentMode === 'captain_covers';
  const breakdown = duoTournamentBreakdown(tournament, db.settings);
  // Split Entry locks the teammate share at 50%; Single Payer keeps the captain's 0–50% choice.
  const sharePct = lockedTeammateSharePct(effectivePaymentMode, teammateShare);
  const payoutSplit = teamPayoutSplit(breakdown.championPrize, sharePct);
  const breakdownCopy = duoTournamentCopy(breakdown, effectivePaymentMode);
  const captainDue = duoCaptainDue(entryFee, effectivePaymentMode);
  const partnerDue = duoPartnerDue(entryFee, effectivePaymentMode);
  const captainCheck = duoCaptainEligibility(db, tournament, game);
  const trimmedQuery = query.trim().replace(/^@/, '');
  const results = searchDuoPartners(db, tournament, game, query);
  const selectedPlayer: Player | null = selectedId ? MOCK_PLAYERS.find((item) => item.id === selectedId) ?? null : null;
  const selectedCandidate = selectedPlayer ? duoPartnerCandidate(db, tournament, game, selectedPlayer) : null;
  const preview = spendPreview(db.wallet, captainDue);
  const partnerWallet =
    selectedPlayer && paymentMode === 'split_entry' && partnerDue > 0
      ? duoPartnerShareStatus(db, selectedPlayer, partnerDue)
      : null;
  const filled = tournament.registeredPlayers.length;
  const spotsLeft = Math.max(0, tournament.capacity - filled);
  const canSend = Boolean(
    captainCheck.ok &&
      selectedPlayer &&
      selectedCandidate &&
      !selectedCandidate.taken &&
      selectedCandidate.eligibility.ok &&
      preview.ok,
  );

  const handleShareInput = (raw: string) => {
    const next = raw === '' ? 0 : Number(raw);
    setTeammateShare(clampTeammateSharePct(Number.isFinite(next) ? next : 0));
  };

  const pickPlayer = (player: Player) => {
    setSelectedId(player.id);
    setQuery(player.username);
    setError('');
  };

  const clearSelection = () => {
    setSelectedId(null);
    setQuery('');
    setError('');
  };

  const handleSend = () => {
    if (!selectedPlayer) {
      setError('Search and select a registered VANTA username for your duo partner.');
      return;
    }
    if (!canSend) {
      if (!captainCheck.ok) setError(captainCheck.failures.join(' '));
      else if (selectedCandidate?.taken) setError(selectedCandidate.takenReason ?? 'This player is not available.');
      else if (selectedCandidate && !selectedCandidate.eligibility.ok) {
        setError(selectedCandidate.eligibility.failures.join(' '));
      } else if (!preview.ok) {
        setError(`Your wallet cannot cover the ${money(captainDue)} hold. Add funds to send the invite.`);
      }
      return;
    }
    const result = sendDuoTournamentInvite(tournament.id, {
      teammateUsername: selectedPlayer.username,
      paymentMode: effectivePaymentMode,
      teammateSharePct: sharePct,
    });
    if (result.ok && result.inviteId) {
      onSent(result.inviteId);
      return;
    }
    if (result.reason === 'insufficient') {
      onClose();
      toast(result.message ?? `Add funds to cover the ${money(captainDue)} hold.`, 'warn');
      openDeposit(
        `Sending a duo invite for ${tournament.title} holds ${money(captainDue)} in escrow. Add funds to send the invite.`,
      );
      return;
    }
    if (result.reason === 'geo') {
      onClose();
      return;
    }
    if (result.reason === 'registered' && result.inviteId) {
      onSent(result.inviteId);
      return;
    }
    setError(result.message ?? result.blocked ?? 'The invite could not be sent. Try again.');
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      labelledBy="duo-register-title"
      className="duo-modal duo-register-modal"
    >
      <ModalClose onClose={onClose} />
      <div className="duo-register">
        <span className="eyebrow duo-eyebrow">
          <Users size={13} /> DUO TEAM REGISTRATION // 2V2 PARTNER INVITE
        </span>
        <h2 id="duo-register-title">Pick your duo partner for {tournament.title}</h2>
        <p className="duo-lead">
          A 2v2 bracket spot is never given to a placeholder. Search for a registered VANTA player by
          username, choose who pays what, and send the invite. The spot locks only when your partner
          accepts{effectivePaymentMode === 'split_entry' ? ' and pays their share' : ' and accepts the prize split terms'}.
        </p>

        <div className="duo-tourn-facts">
          <span className="cc-game-pill">
            <i style={{ background: game.accent }} />
            {game.name}
          </span>
          <span className="duo-fact">
            <Trophy size={13} /> {tournament.division}
          </span>
          <span className="duo-fact">
            <Coins size={13} /> Team entry {paidEvent ? money(entryFee) : 'FREE'}
          </span>
          <span className="duo-fact">
            <Users size={13} /> {spotsLeft} of {tournament.capacity} team spots left
          </span>
        </div>

        {!captainCheck.ok && (
          <div className="td-submit-error duo-alert" role="alert">
            <AlertTriangle size={14} />
            <span>Captain eligibility failed: {captainCheck.failures.join(' ')}</span>
          </div>
        )}

        <section className="duo-section" aria-label="Duo partner username">
          <div className="duo-section-head">
            <span className="duo-step">01</span>
            <div>
              <strong>Search &amp; select duo partner username</strong>
              <span>Registered VANTA platform users only. Type a username — no placeholders like “Duo Partner”.</span>
            </div>
          </div>

          {!selectedPlayer ? (
            <>
              <label className="duo-search" htmlFor="duo-partner-search">
                <Search size={16} />
                <input
                  id="duo-partner-search"
                  type="text"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setError('');
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter') return;
                    event.preventDefault();
                    const first = results.find((item) => item.eligibility.ok && !item.taken);
                    if (first) pickPlayer(first.player);
                  }}
                  placeholder="Search username, e.g. ShadowStriker"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={32}
                  aria-label="Search duo partner username"
                />
              </label>
              {trimmedQuery.length > 0 && (
                <div className="duo-results" role="listbox" aria-label="Matching registered VANTA players">
                  {results.length === 0 ? (
                    <p className="duo-results-empty">
                      No registered VANTA player found with the username “@{trimmedQuery}”. Check the spelling
                      and try again.
                    </p>
                  ) : (
                    results.map(({ player, eligibility, taken, takenReason }) => {
                      const eligible = eligibility.ok && !taken;
                      return (
                        <button
                          key={player.id}
                          type="button"
                          role="option"
                          aria-selected={false}
                          className={`duo-result ${eligible ? '' : 'is-blocked'}`}
                          disabled={!eligible}
                          title={eligible ? `Select @${player.username}` : takenReason ?? eligibility.failures.join(' ')}
                          onClick={() => pickPlayer(player)}
                        >
                          <Avatar name={player.username} accent={player.accent} size={32} />
                          <span className="duo-result-main">
                            <strong>@{player.username}</strong>
                            <em>
                              {player.sr} SR · {getTier(player.sr)} · {player.wins + player.losses} matches
                            </em>
                          </span>
                          {eligible ? (
                            <span className="duo-result-ok">
                              <CheckCircle2 size={14} /> Eligible
                            </span>
                          ) : (
                            <span className="duo-result-bad">
                              <XCircle size={14} /> {taken ? 'Unavailable' : 'Not eligible'}
                            </span>
                          )}
                          {!eligible && (
                            <span className="duo-result-why">{takenReason ?? eligibility.failures.join(' · ')}</span>
                          )}
                        </button>
                      );
                    })
                  )}
                </div>
              )}
              {trimmedQuery.length > 0 && results.length > 0 && (
                <p className="duo-results-hint">
                  Only eligible registered players can be selected. Blocked rows list the reason inline.
                </p>
              )}
            </>
          ) : (
            <div className="duo-selected">
              <Avatar name={selectedPlayer.username} accent={selectedPlayer.accent} size={40} />
              <div className="duo-selected-main">
                <span className="eyebrow">SELECTED DUO PARTNER</span>
                <strong>@{selectedPlayer.username}</strong>
                <em>
                  {selectedPlayer.sr} SR · {getTier(selectedPlayer.sr)} · {selectedPlayer.wins}W–{selectedPlayer.losses}L ·{' '}
                  {selectedPlayer.platform}
                </em>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={clearSelection}>
                Change
              </button>
            </div>
          )}
        </section>

        <section className="duo-section" aria-label="Eligibility validation">
          <div className="duo-section-head">
            <span className="duo-step">02</span>
            <div>
              <strong>Eligibility validation</strong>
              <span>
                Both players must pass account level (min {DUO_MIN_ACCOUNT_MATCHES} matches), MMR / division,
                linked gamertag and Twitch verification before an invite can be sent.
              </span>
            </div>
          </div>
          <div className="duo-elig-grid">
            <div className="duo-elig-card">
              <div className="duo-elig-head">
                <Avatar name={profile.username} accent={profile.accent} size={30} />
                <div>
                  <span className="eyebrow">CAPTAIN · YOU</span>
                  <strong>@{profile.username}</strong>
                </div>
                <span className={`duo-elig-pill ${captainCheck.ok ? 'ok' : 'bad'}`}>
                  {captainCheck.ok ? 'ELIGIBLE' : 'BLOCKED'}
                </span>
              </div>
              <EligibilityList checks={captainCheck.checks} />
            </div>
            <div className={`duo-elig-card ${selectedCandidate ? '' : 'is-empty'}`}>
              <div className="duo-elig-head">
                {selectedPlayer ? (
                  <Avatar name={selectedPlayer.username} accent={selectedPlayer.accent} size={30} />
                ) : (
                  <span className="duo-elig-placeholder">
                    <Users size={15} />
                  </span>
                )}
                <div>
                  <span className="eyebrow">DUO PARTNER</span>
                  <strong>{selectedPlayer ? `@${selectedPlayer.username}` : 'No partner selected'}</strong>
                </div>
                {selectedCandidate && (
                  <span
                    className={`duo-elig-pill ${
                      selectedCandidate.eligibility.ok && !selectedCandidate.taken ? 'ok' : 'bad'
                    }`}
                  >
                    {selectedCandidate.eligibility.ok && !selectedCandidate.taken ? 'ELIGIBLE' : 'BLOCKED'}
                  </span>
                )}
              </div>
              {selectedCandidate ? (
                <>
                  {selectedCandidate.taken && (
                    <p className="duo-elig-taken">
                      <AlertTriangle size={13} /> {selectedCandidate.takenReason}
                    </p>
                  )}
                  <EligibilityList checks={selectedCandidate.eligibility.checks} />
                </>
              ) : (
                <p className="duo-elig-empty">
                  Select a partner above to verify their account standing, account level, MMR / division,
                  linked gamertag and Twitch verification.
                </p>
              )}
            </div>
          </div>
        </section>

        <section className="duo-section" aria-label="Entry fee payment choice">
          <div className="duo-section-head">
            <span className="duo-step">03</span>
            <div>
              <strong>Entry fee payment choice</strong>
              <span>
                {paidEvent
                  ? 'Your hold moves into pending escrow when you send the invite. It is refunded 100% if the partner declines, the invite expires, or the tournament fills or starts first.'
                  : 'Free entry ($0) — no wallet hold. The invite still needs partner acceptance to lock the spot.'}
              </span>
            </div>
          </div>
          {paidEvent ? (
            <div className="duo-pay-grid" role="radiogroup" aria-label="Entry fee payment choice">
              <button
                type="button"
                role="radio"
                aria-checked={paymentMode === 'captain_covers'}
                className={`duo-pay-option ${paymentMode === 'captain_covers' ? 'is-selected' : ''}`}
                onClick={() => {
                  setPaymentMode('captain_covers');
                  setError('');
                }}
              >
                <span className="duo-radio" aria-hidden="true" />
                <span className="duo-pay-main">
                  <strong>Single Payer (Captain Covers Full Team Entry)</strong>
                  <em>
                    You cover the full {money(entryFee)} team entry now. @{selectedPlayer?.username ?? 'Partner'} pays
                    $0.00 and must accept your custom prize split before the spot locks.
                  </em>
                  <b>{money(entryFee)} held now · $0.00 on accept</b>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={paymentMode === 'split_entry'}
                className={`duo-pay-option ${paymentMode === 'split_entry' ? 'is-selected' : ''}`}
                onClick={() => {
                  setPaymentMode('split_entry');
                  setError('');
                }}
              >
                <span className="duo-radio" aria-hidden="true" />
                <span className="duo-pay-main">
                  <strong>Split Entry (50/50 Per Player)</strong>
                  <em>
                    Each teammate covers half: you escrow {money(share)} now. @{selectedPlayer?.username ?? 'Partner'}
                    pays {money(share)} when accepting, with Play Credits first then Available Cash.
                  </em>
                  <b>
                    {money(share)} held now · {money(share)} on accept
                  </b>
                </span>
              </button>
            </div>
          ) : (
            <div className="duo-free-note">
              <BadgeCheck size={15} /> Free ($0) entry — no escrow hold. Both payment choices cost $0.00.
            </div>
          )}

          <TeamBreakdownCard
            eyebrow={`ENTRY BREAKDOWN · PROJECTED AT ${breakdown.teams} TEAM${breakdown.teams === 1 ? '' : 'S'}`}
            rows={[
              {
                label: 'Total Prize Pool',
                value: money(breakdown.totalPot),
                hint:
                  breakdown.teamEntry > 0
                    ? `${breakdown.teams} teams × ${money(breakdown.teamEntry)} team entry`
                    : 'Free entry — $0.00 team entry',
              },
              {
                label: `Platform Fee (${breakdown.feeLabel})`,
                value: `−${money(breakdown.fee)}`,
                hint: `${breakdown.feeLabel} of the ${money(breakdown.totalPot)} total prize pool`,
                tone: 'amber',
              },
              {
                label: 'Net Prize Pool',
                value: money(breakdown.netPrizePool),
                hint:
                  breakdown.mode === 'guaranteed'
                    ? `Guaranteed fixed pool · 1st place ${money(breakdown.championPrize)}`
                    : breakdown.netPrizePool > 0
                      ? `${breakdown.paidPlaces > 1 ? `Top ${breakdown.paidPlaces} paid · ` : ''}1st place ${money(breakdown.championPrize)}`
                      : 'Free tournament rewards',
                tone: 'emerald',
              },
            ]}
            note={breakdownCopy}
          >
            {singlePayer ? (
              <div className="tm-share-box">
                <div className="tm-share-head">
                  <label htmlFor="duo-share-range">TEAMMATE PRIZE SHARE</label>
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
                  id="duo-share-range"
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
                  <span>25% · {money(round2(breakdown.championPrize * 0.25))}</span>
                  <span>50% · {money(round2(breakdown.championPrize * 0.5))}</span>
                </div>
              </div>
            ) : (
              <div className="tm-locked-split">
                <ShieldCheck size={16} />
                <div>
                  <strong>
                    Split Entry locks a 50/50 split of the team's 1st-place prize after the {breakdown.feeLabel}{' '}
                    platform fee.
                  </strong>
                  <span>
                    {money(breakdown.totalPot)} Total Prize Pool − {money(breakdown.fee)} fee ={' '}
                    {money(breakdown.netPrizePool)} · 1st place {money(breakdown.championPrize)} · Teammate{' '}
                    {payoutSplit.teammateSharePct}% = <b>{money(payoutSplit.teammatePayout)}</b> / Captain{' '}
                    {payoutSplit.captainSharePct}% = <b>{money(payoutSplit.captainPayout)}</b>.
                  </span>
                </div>
              </div>
            )}

            <div className="tm-preview" aria-live="polite">
              <div className="tm-preview-head">
                <span className="mm-label">
                  LIVE PRIZE PREVIEW · 1ST-PLACE PRIZE · AFTER {breakdown.feeLabel} FEE
                </span>
                <span>
                  1st-place prize <strong>{money(breakdown.championPrize)}</strong> from{' '}
                  {money(breakdown.netPrizePool)} net pool
                </span>
              </div>
              <div className="tm-payout-cards">
                <div className="tm-payout-card captain">
                  <span>
                    <Crown size={13} /> CAPTAIN · {payoutSplit.captainSharePct}% · YOU
                  </span>
                  <strong>{money(payoutSplit.captainPayout)}</strong>
                  <em>if your team wins 1st place</em>
                </div>
                <div className="tm-payout-card teammate">
                  <span>
                    <Users size={13} /> TEAMMATE · {payoutSplit.teammateSharePct}% ·{' '}
                    {(selectedPlayer?.username ?? 'Invited player').toUpperCase()}
                  </span>
                  <strong>{money(payoutSplit.teammatePayout)}</strong>
                  <em>{singlePayer ? 'must accept prize split terms' : '50/50 split locked'}</em>
                </div>
              </div>
            </div>
          </TeamBreakdownCard>
        </section>

        {paidEvent && (
          <div className="duo-pay-summary">
            <EntryPaymentNote
              amount={captainDue}
              split={{
                unplayedDeposit: preview.unplayedDeposit,
                playCredits: preview.playCredits,
                cash: preview.cash,
              }}
              kind="tournament"
              showBalances
              showCashback={false}
            />
            {paymentMode === 'split_entry' && partnerWallet && (
              <p className={`duo-split-note ${partnerWallet.ok ? 'ok' : 'short'}`}>
                <Wallet size={14} />
                <span>
                  @{selectedPlayer?.username ?? 'Partner'} pays <strong>{money(partnerDue)}</strong> on accept. Their
                  wallet balance is <strong>{money(partnerWallet.balance)}</strong>{' '}
                  {partnerWallet.ok
                    ? '— covers the share.'
                    : `— short by ${money(partnerWallet.shortfall)}. Acceptance stays blocked until they deposit the difference.`}
                </span>
              </p>
            )}
          </div>
        )}

        {error && (
          <p className="td-submit-error duo-alert" role="alert">
            <AlertTriangle size={13} /> {error}
          </p>
        )}

        <div className="modal-foot duo-modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={!canSend} onClick={handleSend}>
            <Send size={16} />
            {paidEvent ? `Send Invite & Hold ${money(captainDue)}` : 'Send Duo Invite'}
          </button>
        </div>
        <p className="duo-foot-note">
          <Info size={13} />
          <span>
            {paidEvent
              ? `No bracket spot is locked yet. ${money(captainDue)} stays in pending escrow and is refunded 100% if @${
                  selectedPlayer?.username ?? 'partner'
                } declines, the invite expires, or the tournament fills or starts first.`
              : 'No bracket spot is locked yet. The team enters the bracket only after the partner accepts.'}
          </span>
        </p>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Captain: "Invite Sent — Pending Teammate Acceptance" modal          */
/* ------------------------------------------------------------------ */

function closedStatusLabel(invite: DuoInvite, tournament: Tournament | undefined): string {
  if (invite.status === 'started' && tournament?.status === 'cancelled') return 'Tournament Cancelled';
  if (invite.status === 'started' && tournament?.status === 'completed') return 'Tournament Ended';
  return duoInviteStatusLabel(invite.status);
}

function closedHeadline(invite: DuoInvite, tournament: Tournament | undefined): string {
  switch (invite.status) {
    case 'declined':
      return `@${invite.teammateUsername} Declined the Invite`;
    case 'cancelled':
      return 'Invite Cancelled';
    case 'expired':
      return 'Invite Expired';
    case 'full':
      return 'Tournament Filled Before Acceptance';
    case 'started':
      if (tournament?.status === 'cancelled') return 'Tournament Cancelled Before Acceptance';
      if (tournament?.status === 'completed') return 'Tournament Ended Before Acceptance';
      return 'Tournament Started Before Acceptance';
    default:
      return 'Invite Closed';
  }
}

function closedReason(invite: DuoInvite, tournament: Tournament | undefined): string {
  const title = tournament?.title ?? 'this tournament';
  switch (invite.status) {
    case 'declined':
      return `@${invite.teammateUsername} declined your duo invite for ${title}.`;
    case 'cancelled':
      return `You cancelled the duo invite to @${invite.teammateUsername} for ${title}.`;
    case 'expired':
      return `@${invite.teammateUsername} did not accept your duo invite for ${title} before it expired.`;
    case 'full':
      return `${tournament?.title ?? 'The tournament'} filled up before @${invite.teammateUsername} accepted.`;
    case 'started':
      if (tournament?.status === 'cancelled') {
        return `${tournament.title} was cancelled by staff before @${invite.teammateUsername} accepted.`;
      }
      if (tournament?.status === 'completed') {
        return `${tournament.title} ended before @${invite.teammateUsername} accepted.`;
      }
      return `${tournament?.title ?? 'The tournament'} started before @${invite.teammateUsername} accepted.`;
    default:
      return 'This duo invite is closed.';
  }
}

export function DuoPendingModal({
  inviteId,
  onClose,
}: {
  inviteId: string | null;
  onClose: () => void;
}) {
  const { db, cancelDuoTournamentInvite, setViewingAsPartnerId, toast } = useApp();
  const navigate = useNavigate();
  const now = useNow(1000);
  const [copied, setCopied] = useState(false);

  const invite = inviteId ? db.duoInvites.find((item) => item.id === inviteId) ?? null : null;
  if (!inviteId || !invite) return null;

  const tournament = db.tournaments.find((item) => item.id === invite.tournamentId);

  const handleCopy = async () => {
    const ok = await copyInviteLink(invite);
    if (ok) {
      setCopied(true);
      toast('Invite link copied. Open it to accept or decline as the invited partner.', 'success');
      window.setTimeout(() => setCopied(false), 2200);
    } else {
      toast(`${window.location.origin}${duoInvitePath(invite.tournamentId, invite.id)}`, 'info');
    }
  };

  const handleCancel = () => {
    const result = cancelDuoTournamentInvite(invite.id);
    if (!result.ok) toast(result.message ?? 'The invite could not be cancelled.', 'warn');
  };

  const previewPartner = () => {
    setViewingAsPartnerId(invite.teammateId);
    onClose();
    navigate('/play');
  };

  const close = () => {
    setCopied(false);
    onClose();
  };

  // Once accepted, the tournament page's confirmed registration modal takes over.
  if (invite.status === 'accepted') return null;

  /* ---------------- Closed: declined / cancelled / expired / full / started ---------------- */

  if (invite.status !== 'pending') {
    const refund = round2(invite.refunded ?? 0);
    const remaining = tournament ? Math.max(0, tournament.capacity - tournament.registeredPlayers.length) : 0;
    const canReopen = invite.status === 'declined' || invite.status === 'expired' || invite.status === 'cancelled';
    return (
      <Modal open onClose={close} size="md" labelledBy="duo-closed-title" className="entry-success-modal">
        <ModalClose onClose={close} />
        <div className="entry-success duo-modal-body">
          <span className="success-orb amber">
            <Hourglass size={32} />
          </span>
          <span className="eyebrow entry-status-badge amber">
            <span className="entry-status-dot" aria-hidden="true" /> {closedStatusLabel(invite, tournament).toUpperCase()}
          </span>
          <h2 id="duo-closed-title">{closedHeadline(invite, tournament)}</h2>
          <p>
            {closedReason(invite, tournament)}
            {refund > 0 && (
              <>
                {' '}
                <strong>{money(refund)}</strong> was automatically refunded 100% to your wallet.
              </>
            )}{' '}
            No bracket spot was locked.
          </p>
          <div className="inline-note">
            <Info size={14} />
            Your duo never entered the bracket or the confirmed Registered Teams list.
            {tournament && canReopen && remaining > 0
              ? ` Spots are still open — ${remaining} of ${tournament.capacity} teams remain.`
              : ''}
          </div>
          <div className="modal-foot">
            <button type="button" className="btn btn-primary" onClick={close}>
              Done
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  /* ---------------- Pending: escrow held, spot NOT locked ---------------- */

  const tournamentTitle = tournament?.title ?? 'this tournament';
  const filled = tournament?.registeredPlayers.length ?? 0;
  const capacity = tournament?.capacity ?? 0;
  const split = invite.paymentMode === 'split_entry' && invite.teammateDue > 0;
  const expCd = countdownParts(invite.expiresAt, now);
  const startCd = tournament ? countdownParts(tournament.startsAt, now) : expCd;

  return (
    <Modal open onClose={close} size="md" labelledBy="duo-pending-title" className="entry-success-modal">
      <ModalClose onClose={close} />
      <div className="entry-success duo-modal-body duo-pending">
        <span className="success-orb amber">
          <Hourglass size={34} />
        </span>
        <span className="eyebrow entry-status-badge amber">
          <span className="entry-status-dot" aria-hidden="true" /> INVITE SENT • AWAITING PARTNER
        </span>
        <h2 id="duo-pending-title">Invite Sent to @{invite.teammateUsername}</h2>
        <p>
          Your team spot in <strong>{tournamentTitle}</strong> will lock only once{' '}
          <strong>@{invite.teammateUsername}</strong> accepts
          {split ? (
            <>
              {' '}
              and pays their <strong>{money(invite.teammateDue)}</strong> share
            </>
          ) : null}
          . Nothing is in the bracket yet.
        </p>

        <div className="duo-escrow">
          <div className="duo-escrow-head">
            <span className="eyebrow">
              <Coins size={13} /> ESCROW HOLD · PENDING PARTNER ACCEPTANCE
            </span>
            <strong>{money(invite.captainDue)}</strong>
          </div>
          {invite.captainDue > 0 ? (
            <EntryPaymentNote
              amount={invite.captainDue}
              split={invite.captainSpend}
              kind="tournament"
              showBalances={false}
              showCashback={false}
              compact
            />
          ) : (
            <p className="duo-escrow-free">
              <BadgeCheck size={14} /> Free entry ($0) — no wallet hold.
            </p>
          )}
          <p className="duo-escrow-line">
            {paidEventSummary(invite)}
          </p>
          <p className="duo-escrow-refund">
            <Info size={14} />
            <span>
              Funds are held in pending escrow and are <strong>automatically refunded 100%</strong> to your wallet
              if @{invite.teammateUsername} declines, the invite expires, or the tournament fills up or starts
              before acceptance.
            </span>
          </p>
        </div>

        <div className="entry-success-grid">
          <div>
            <span>BRACKET STATUS</span>
            <strong>Not locked · pending</strong>
          </div>
          <div>
            <span>DIVISION</span>
            <strong>{tournament?.division ?? '—'}</strong>
          </div>
          <div>
            <span>TEAM ENTRY</span>
            <strong>
              {money(invite.teamEntryFee)} · {invite.paymentMode === 'split_entry' ? 'Split' : 'Captain covers'}
            </strong>
          </div>
          <div>
            <span>INVITE EXPIRES IN</span>
            <strong>{expCd.expired ? 'Expiring…' : expCd.clock}</strong>
          </div>
        </div>
        <p className="duo-pending-meta">
          <Clock size={13} /> Event starts in <b className="mono">{startCd.expired ? 'LIVE NOW' : startCd.clock}</b> ·{' '}
          {filled} of {capacity} team spots currently filled. Your duo is listed under{' '}
          <strong>Pending Invites</strong>, not in the bracket or Registered Teams list, until @
          {invite.teammateUsername} accepts.
        </p>
        <div className="inline-note">
          <Info size={14} />
          No bracket spot (Spot #{filled + 1} / {capacity}) is reserved or locked while the invite is pending.
        </div>

        <div className="modal-foot duo-pending-foot">
          <button type="button" className="btn btn-ghost" onClick={handleCopy}>
            <Copy size={15} /> {copied ? 'Link Copied' : 'Copy Invite Link'}
          </button>
          <button type="button" className="btn btn-danger-outline" onClick={handleCancel}>
            Cancel Invite &amp; Refund Hold
          </button>
          <button type="button" className="btn btn-primary" onClick={close}>
            Done
          </button>
        </div>

        <div className="duo-sandbox-row">
          <span className="duo-sandbox-tag">
            <Eye size={13} /> SANDBOX · PARTNER SIDE
          </span>
          <button type="button" className="duo-sandbox-link" onClick={previewPartner}>
            Preview @{invite.teammateUsername}&apos;s invite &amp; accept flow <ArrowRight size={14} />
          </button>
        </div>
      </div>
    </Modal>
  );
}

function paidEventSummary(invite: DuoInvite): string {
  if (invite.paymentMode === 'split_entry' && invite.teammateDue > 0) {
    return `Split Entry (50/50): your ${money(invite.captainDue)} half is held now; @${invite.teammateUsername} pays ${money(
      invite.teammateDue,
    )} when accepting (Priority Spend: Play Credits first, then Available Cash).`;
  }
  return `Single Payer (Captain Covers): the full ${money(invite.captainDue)} team entry is held now; @${
    invite.teammateUsername
  } pays $0.00 on accept and receives ${duoInviteSharePct(invite)}% of the team's net prize if your team wins — they must accept the prize split terms before the spot locks.`;
}

/* ------------------------------------------------------------------ */
/* Captain: pending strip on the tournament page                       */
/* ------------------------------------------------------------------ */

export function DuoCaptainPendingStrip({
  invite,
  tournament,
  onOpen,
}: {
  invite: DuoInvite;
  tournament: Tournament;
  onOpen: () => void;
}) {
  const { setViewingAsPartnerId, toast } = useApp();
  const navigate = useNavigate();
  const now = useNow(1000);
  const [copied, setCopied] = useState(false);
  const exp = countdownParts(invite.expiresAt, now);
  const cd = countdownParts(tournament.startsAt, now);
  const split = invite.paymentMode === 'split_entry' && invite.teammateDue > 0;

  const handleCopy = async () => {
    const ok = await copyInviteLink(invite);
    if (ok) {
      setCopied(true);
      toast('Invite link copied. Open it to accept or decline as the invited partner.', 'success');
      window.setTimeout(() => setCopied(false), 2200);
    } else {
      toast(`${window.location.origin}${duoInvitePath(invite.tournamentId, invite.id)}`, 'info');
    }
  };

  return (
    <div className="duo-pending-strip glass-panel" role="status">
      <span className="duo-pending-strip-orb" aria-hidden="true">
        <Hourglass size={19} />
      </span>
      <div className="duo-pending-strip-copy">
        <span className="eyebrow entry-status-badge amber">
          <span className="entry-status-dot" aria-hidden="true" /> INVITE SENT • AWAITING PARTNER
        </span>
        <strong>Invite Sent to @{invite.teammateUsername} — your bracket spot is not locked yet.</strong>
        <span>
          {money(invite.captainDue)} held in pending escrow
          {split
            ? ` · @${invite.teammateUsername} pays ${money(invite.teammateDue)} on accept`
            : ` · partner share covered · ${duoInviteSharePct(invite)}% prize share (terms acceptance required)`} ·
          expires in {exp.expired ? 'moments' : exp.clock} · starts in {cd.expired ? 'a moment' : cd.clock}. Refunded
          100% if declined, expired, full or started.
        </span>
      </div>
      <div className="duo-pending-strip-actions">
        <button type="button" className="btn btn-ghost btn-sm" onClick={handleCopy}>
          <Copy size={14} /> {copied ? 'Link Copied' : 'Copy Invite Link'}
        </button>
        <button type="button" className="btn btn-primary btn-sm" onClick={onOpen}>
          <Hourglass size={14} /> View Invite
        </button>
        <button
          type="button"
          className="btn btn-ghost btn-sm duo-sandbox-btn"
          onClick={() => {
            setViewingAsPartnerId(invite.teammateId);
            navigate('/play');
          }}
        >
          <Eye size={14} /> Preview @{invite.teammateUsername}&apos;s view
        </button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Partner: prominent Tournament Duo Invite banner / card              */
/* ------------------------------------------------------------------ */

function DuoInviteCard({ invite, linkView }: { invite: DuoInvite; linkView: boolean }) {
  const {
    db,
    viewingAsPartnerId,
    setViewingAsPartnerId,
    acceptDuoTournamentInvite,
    declineDuoTournamentInvite,
    fundDuoPartnerWallet,
    gameOf,
  } = useApp();
  const now = useNow(1000);
  const [error, setError] = useState('');
  const [blockedLowBalance, setBlockedLowBalance] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);

  useEffect(() => {
    setTermsAccepted(false);
    setError('');
    setBlockedLowBalance(false);
  }, [invite.id]);

  const tournament = db.tournaments.find((item) => item.id === invite.tournamentId);
  if (!tournament) return null;
  const game = gameOf(tournament.game);
  const cd = countdownParts(tournament.startsAt, now);
  const exp = countdownParts(invite.expiresAt, now);
  const split = invite.paymentMode === 'split_entry' && invite.teammateDue > 0;
  const shareStatus = split
    ? duoPartnerShareStatus(db, { id: invite.teammateId, username: invite.teammateUsername }, invite.teammateDue)
    : null;
  const captainTwitch = invite.captainTwitch;
  const isSinglePayer = invite.paymentMode === 'captain_covers';
  const sharePct = duoInviteSharePct(invite);
  const breakdown = duoTournamentBreakdown(tournament, db.settings);
  const payoutSplit = teamPayoutSplit(breakdown.championPrize, sharePct);
  const breakdownCopy = duoTournamentTeammateCopy(breakdown, {
    captainUsername: invite.captainUsername,
    paymentMode: invite.paymentMode,
    teammateSharePct: sharePct,
    teammatePayout: payoutSplit.teammatePayout,
  });
  const needsTerms = isSinglePayer;

  const handleAccept = () => {
    setError('');
    if (needsTerms && !termsAccepted) {
      setError('Review and accept the prize split terms before accepting the invite.');
      return;
    }
    const result = acceptDuoTournamentInvite(invite.id, {
      acceptPayoutTerms: needsTerms ? termsAccepted : true,
    });
    if (result.ok) {
      setBlockedLowBalance(false);
      if (viewingAsPartnerId) setViewingAsPartnerId(null);
      return;
    }
    if (result.reason === 'unavailable' || result.reason === 'started') return;
    setError(result.message ?? 'The bracket spot could not be locked.');
    if (result.reason === 'insufficient') setBlockedLowBalance(true);
  };

  const handleDecline = () => {
    const result = declineDuoTournamentInvite(invite.id);
    if (result.ok && viewingAsPartnerId) setViewingAsPartnerId(null);
  };

  const handleFund = () => {
    setError('');
    const result = fundDuoPartnerWallet(invite.id);
    if (result.ok) setBlockedLowBalance(false);
  };

  return (
    <article className="duo-invite-card glass-panel" aria-label={`Tournament Duo Invite for ${tournament.title}`}>
      <div className="duo-invite-top">
        <span className="eyebrow duo-invite-eyebrow">
          <Swords size={13} /> TOURNAMENT DUO INVITE · AWAITING YOUR ACCEPTANCE
        </span>
        <span className="duo-invite-expiry">
          <Clock size={13} /> {exp.expired ? 'Expiring now' : `Expires in ${exp.clock}`}
        </span>
      </div>
      <h2>{tournament.title}</h2>
      <div className="duo-invite-meta">
        <span className="cc-game-pill">
          <i style={{ background: game.accent }} />
          {game.name}
        </span>
        <span className="duo-invite-meta-item">
          <Trophy size={13} /> {tournament.division}
        </span>
        <span className="duo-invite-meta-item">
          <Clock size={13} /> {cd.expired ? 'LIVE NOW' : `Starts in ${cd.clock}`}
        </span>
        <span className="duo-invite-meta-item">
          <Users size={13} /> {Math.max(0, tournament.capacity - tournament.registeredPlayers.length)} of{' '}
          {tournament.capacity} team spots open
        </span>
      </div>
      <div className="duo-invite-captain">
        <Avatar name={invite.captainUsername} accent="#ff4655" size={38} />
        <div>
          <strong>@{invite.captainUsername} invited you as their duo partner</strong>
          <span>
            {invite.captainSr} SR · {getTier(invite.captainSr)} · Twitch verified
            {captainTwitch ? ` (@${captainTwitch})` : ''}
          </span>
        </div>
      </div>
      <div className={`duo-invite-payment ${split ? 'is-split' : 'is-covered'}`}>
        {split ? (
          <>
            <div className="duo-invite-payment-head">
              <span className="duo-invite-payment-label">
                <Wallet size={14} /> YOUR ENTRY SHARE
              </span>
              <strong>{money(invite.teammateDue)}</strong>
            </div>
            <em>
              Paid when you accept with Priority Spend: Play Credits first, then Available Cash. @
              {invite.captainUsername} already holds {money(invite.captainDue)} in escrow.
            </em>
            {shareStatus && (
              <span className={`duo-invite-wallet ${shareStatus.ok ? 'ok' : 'short'}`}>
                <Coins size={13} /> Your wallet: {money(shareStatus.balance)}{' '}
                {shareStatus.ok ? '— covers your share' : `— short by ${money(shareStatus.shortfall)}`}
              </span>
            )}
          </>
        ) : (
          <>
            <div className="duo-invite-payment-head">
              <span className="duo-invite-payment-label">
                <BadgeCheck size={14} /> ENTRY COVERED
              </span>
              <strong>Covered by @{invite.captainUsername}</strong>
            </div>
            <em>
              @{invite.captainUsername} already holds the full {money(invite.captainDue)} team entry in escrow. You
              pay $0.00 to accept.
            </em>
          </>
        )}
      </div>

      <TeamBreakdownCard
        eyebrow={`TOURNAMENT ENTRY BREAKDOWN · PROJECTED AT ${breakdown.teams} TEAM${breakdown.teams === 1 ? '' : 'S'}`}
        rows={[
          {
            label: 'Total Prize Pool',
            value: money(breakdown.totalPot),
            hint:
              breakdown.teamEntry > 0
                ? `${breakdown.teams} teams × ${money(breakdown.teamEntry)} team entry`
                : 'Free entry — $0.00 team entry',
          },
          {
            label: `Platform Fee (${breakdown.feeLabel})`,
            value: `−${money(breakdown.fee)}`,
            hint: `${breakdown.feeLabel} of the ${money(breakdown.totalPot)} total prize pool`,
            tone: 'amber',
          },
          {
            label: 'Net Prize Pool',
            value: money(breakdown.netPrizePool),
            hint:
              breakdown.mode === 'guaranteed'
                ? `Guaranteed fixed pool · 1st place ${money(breakdown.championPrize)}`
                : breakdown.netPrizePool > 0
                  ? `${breakdown.paidPlaces > 1 ? `Top ${breakdown.paidPlaces} paid · ` : ''}1st place ${money(breakdown.championPrize)}`
                  : 'Free tournament rewards',
            tone: 'emerald',
          },
          {
            label: 'Your Entry Cost Today',
            value: split ? money(invite.teammateDue) : '$0.00',
            hint: split
              ? `1 player share — 50% of the ${money(invite.teamEntryFee)} team entry${shareStatus ? ` · Wallet ${money(shareStatus.balance)}` : ''}`
              : 'Covered by Captain — $0.00 due from you',
            tone: 'emerald',
          },
          {
            label: 'Your Prize If You Win',
            value: money(payoutSplit.teammatePayout),
            hint: `${sharePct}% of the ${money(breakdown.championPrize)} 1st-place prize · Captain ${payoutSplit.captainSharePct}% (${money(payoutSplit.captainPayout)})`,
            tone: 'emerald',
          },
        ]}
        note={breakdownCopy}
      />

      {needsTerms && (
        <PayoutTermsCheck
          id="duo-invite-payout-terms"
          checked={termsAccepted}
          onChange={(checked) => {
            setTermsAccepted(checked);
            setError('');
          }}
          sharePct={sharePct}
          amount={payoutSplit.teammatePayout}
          scope="tournament"
        />
      )}

      {error && (
        <p className="duo-invite-error" role="alert">
          <AlertTriangle size={14} />
          <span>{error}</span>
        </p>
      )}
      <div className="duo-invite-actions">
        <button
          type="button"
          className="btn btn-primary"
          onClick={handleAccept}
          disabled={needsTerms && !termsAccepted}
          title={
            needsTerms && !termsAccepted
              ? 'Review and accept the prize split terms first.'
              : undefined
          }
        >
          <CheckCircle2 size={16} /> Accept &amp; Lock Spot
        </button>
        <button type="button" className="btn btn-ghost" onClick={handleDecline}>
          Decline
        </button>
        {blockedLowBalance && shareStatus && !shareStatus.ok && (
          <button type="button" className="btn btn-ghost duo-invite-fund" onClick={handleFund}>
            <Plus size={15} /> Deposit {money(shareStatus.shortfall)}
          </button>
        )}
      </div>
      <p className="duo-invite-foot">
        <Info size={13} />
        <span>
          Accepting re-checks the slot: if the tournament filled up or started, both players are notified and the
          escrow hold is refunded 100%. No spot is locked until you accept
          {split ? ' and your share clears' : needsTerms ? ' the invite and the prize split terms' : ''}.
        </span>
      </p>
      {linkView && !viewingAsPartnerId && (
        <p className="duo-invite-linknote">
          <Eye size={13} /> Invite link opened in partner view — Accept and Decline run as @{invite.teammateUsername}.
        </p>
      )}
    </article>
  );
}

export function TournamentDuoInviteBanner({
  tournamentId,
  inviteId,
}: {
  tournamentId?: string;
  inviteId?: string | null;
}) {
  const { db, viewingAsPartnerId } = useApp();
  const invites = db.duoInvites
    .filter((invite) => {
      if (invite.status !== 'pending') return false;
      if (inviteId) return invite.id === inviteId;
      if (viewingAsPartnerId) return invite.teammateId === viewingAsPartnerId;
      return false;
    })
    .filter((invite) => !tournamentId || invite.tournamentId === tournamentId);
  if (invites.length === 0) return null;
  return (
    <div className="duo-invite-stack">
      {invites.map((invite) => (
        <DuoInviteCard key={invite.id} invite={invite} linkView={inviteId === invite.id} />
      ))}
    </div>
  );
}

