import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Crown,
  Link2,
  ShieldCheck,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { UserMatch } from '../types';
import { findPlayer } from '../data/seed';
import { pctLabel } from '../lib/fees';
import { money, timerClock } from '../lib/format';
import { gamertagRequirement } from '../lib/gamertags';
import {
  TEAM_INVITE_MS,
  splitEntryCopy,
  teammateLinkedGamertag,
  teammateSinglePayerCopy,
  teammateWalletInfo,
  type TeamBreakdownCopyParams,
} from '../lib/teamMatch';
import { useNow } from '../hooks/useNow';
import { Avatar } from './ui';
import { PayoutTermsCheck } from './PayoutTermsCheck';
import { TeamBreakdownCard } from './TeamBreakdownCard';

interface TeammateInviteModalProps {
  open: boolean;
  match: UserMatch | null;
  onClose: () => void;
}

/**
 * Teammate invite card shown before Accept. Displays the exact 2v2 breakdown:
 * Total Prize Pool + Game Mode, Payment Mode, Your Entry Cost Today and Your
 * Prize If You Win after the 10% platform fee × locked Teammate Prize Share %.
 * Accept stays disabled until the teammate has a linked Gamer Tag for the game.
 */
export function TeammateInviteModal({ open, match, onClose }: TeammateInviteModalProps) {
  const { db, gameOf, acceptTeammateInvite, declineTeammateInvite, cancelTeamInvite } = useApp();
  const now = useNow(open && match?.status === 'pending_teammate' ? 1000 : 60_000);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [termsAccepted, setTermsAccepted] = useState(false);

  const matchId = match?.id ?? null;
  useEffect(() => {
    setError(null);
    setBusy(false);
    setTermsAccepted(false);
  }, [matchId, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open || !match || !match.team) return null;

  const game = gameOf(match.game);
  const team = match.team;
  const teammate = findPlayer(team.teammateId);
  const requirement = gamertagRequirement(game);
  const feeLabel = pctLabel(db.settings.h2hFeePct);
  const linkedTag = teammateLinkedGamertag(teammate, match.game);
  const wallet = teammate ? teammateWalletInfo(db, teammate) : null;
  const entryCost = team.paymentMode === 'split_entry' ? team.playerShare : 0;
  const walletShort = team.paymentMode === 'split_entry' && (wallet?.balance ?? 0) < entryCost;
  const pending = match.status === 'pending_teammate' && team.inviteStatus === 'pending';
  const remainingMs = Math.max(0, team.inviteExpiresAt - now);
  const expired = remainingMs <= 0;
  const isSinglePayer = team.paymentMode === 'captain_covers';
  const needsTerms = isSinglePayer && pending;
  const canAccept =
    pending && !expired && Boolean(linkedTag) && !walletShort && !busy && (!isSinglePayer || termsAccepted);
  const acceptBlockReason = !pending
    ? 'This invite is no longer pending.'
    : expired
      ? 'The 15-minute invite timer reached 00:00.'
      : !linkedTag
        ? `${team.teammateUsername} must link ${/^[aeiou]/i.test(requirement.label) ? 'an' : 'a'} ${requirement.label} for ${game.name} before Accept is enabled.`
        : walletShort
          ? `${team.teammateUsername}'s wallet balance (${money(wallet?.balance ?? 0)}) cannot cover the ${money(entryCost)} Split Entry share.`
          : isSinglePayer && !termsAccepted
            ? `${team.teammateUsername} must accept the prize split terms before Accept is enabled.`
            : undefined;

  const handleAccept = () => {
    if (!canAccept) return;
    setBusy(true);
    setError(null);
    const result = acceptTeammateInvite(match.id, {
      acceptPayoutTerms: isSinglePayer ? termsAccepted : true,
    });
    setBusy(false);
    if (result.ok) {
      onClose();
      return;
    }
    setError(result.message ?? result.blocked ?? 'Could not accept this teammate invite.');
  };

  const handleDecline = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = declineTeammateInvite(match.id);
    setBusy(false);
    if (result.ok) {
      onClose();
      return;
    }
    setError(result.message ?? 'Could not decline this teammate invite.');
  };

  const handleCancel = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result = cancelTeamInvite(match.id);
    setBusy(false);
    if (result.ok) {
      onClose();
      return;
    }
    setError(result.message ?? 'Could not cancel this teammate invite.');
  };

  const timerPct = Math.max(0, Math.min(100, (remainingMs / TEAM_INVITE_MS) * 100));
  const paymentModeLabel = isSinglePayer
    ? 'Single Payer (Captain Covers Full Team Entry)'
    : 'Split Entry (50/50 Per Player)';
  const breakdownParams: TeamBreakdownCopyParams = {
    teamEntry: team.teamEntry,
    playerShare: team.playerShare,
    totalPot: team.totalPot,
    fee: match.fee,
    net: match.netPayout,
    championPrize: match.netPayout,
    paidPlaces: 1,
    teams: 2,
    feeLabel,
    scope: 'match',
  };
  const breakdownCopy = isSinglePayer
    ? teammateSinglePayerCopy({
        captainUsername: team.captainUsername,
        teamEntry: team.teamEntry,
        playerShare: team.playerShare,
        totalPot: team.totalPot,
        fee: match.fee,
        net: match.netPayout,
        championPrize: match.netPayout,
        paidPlaces: 1,
        teams: 2,
        feeLabel,
        scope: 'match',
        teammateSharePct: team.teammateSharePct,
        teammatePayout: team.teammatePayout,
      })
    : splitEntryCopy(breakdownParams);

  const resolvedLabel =
    team.inviteStatus === 'accepted'
      ? match.status === 'open'
        ? 'INVITE ACCEPTED · MATCH OPEN'
        : 'INVITE ACCEPTED · MATCH ACTIVE'
      : team.inviteStatus === 'declined'
        ? 'INVITE DECLINED · MATCH CANCELLED · 100% REFUNDED'
        : team.inviteStatus === 'expired'
          ? 'INVITE EXPIRED · MATCH CANCELLED · 100% REFUNDED'
          : 'INVITE CANCELLED · 100% REFUNDED';

  return createPortal(
    <div
      className="tm-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="tm-modal ti-modal glass-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="teammate-invite-title"
      >
        <header className="tm-head ti-head">
          <div className="tm-head-copy">
            <span className="eyebrow">
              <Users size={13} /> TEAMMATE INVITE // 2V2 TEAM MATCH
            </span>
            <h2 id="teammate-invite-title">
              {team.captainUsername} invited you to team up
            </h2>
            <p>
              {game.name} · {match.format} · <strong>Game Mode: 2v2</strong> · {match.platform}
            </p>
          </div>
          <button type="button" className="tm-close" onClick={onClose} aria-label="Close teammate invite card">
            <X size={18} />
          </button>
        </header>

        <div className="tm-body ti-body">
          <div className="ti-invite-top">
            <div className="ti-player-card captain">
              <Avatar name={team.captainUsername} accent={db.profile.accent} size={40} />
              <div>
                <span>CAPTAIN</span>
                <strong>{team.captainUsername}</strong>
                <em>Paid {money(team.captainEntryPaid)} on creation</em>
              </div>
              <Crown size={18} />
            </div>
            <span className="ti-vs">+</span>
            <div className="ti-player-card teammate">
              <Avatar
                name={team.teammateUsername}
                accent={teammate?.accent ?? '#ff4655'}
                size={40}
              />
              <div>
                <span>TEAMMATE · YOU</span>
                <strong>{team.teammateUsername}</strong>
                <em>
                  {team.paymentMode === 'split_entry'
                    ? `Pays ${money(entryCost)} on accept`
                    : 'Entry covered by Captain'}
                </em>
              </div>
              <Users size={18} />
            </div>
          </div>

          {pending ? (
            <div className={`ti-timer ${expired ? 'expired' : remainingMs < 3 * 60_000 ? 'urgent' : ''}`}>
              <div className="ti-timer-head">
                <span>
                  <Clock size={14} /> 15-MINUTE INVITE TIMER · PENDING_TEAMMATE
                </span>
                <strong className="mono">{expired ? '00:00' : timerClock(remainingMs)}</strong>
              </div>
              <div className="ti-timer-bar" aria-hidden="true">
                <span style={{ width: `${timerPct}%` }} />
              </div>
              <p>
                {expired
                  ? 'Timer reached 00:00 — the match is being cancelled and the Captain is refunded 100%.'
                  : `Respond within 15 minutes. If declined or expired, the match is cancelled and the Captain's escrowed funds are refunded 100% instantly.`}
              </p>
            </div>
          ) : (
            <div className={`ti-resolved ${team.inviteStatus === 'accepted' ? 'ok' : 'closed'}`} role="status">
              {team.inviteStatus === 'accepted' ? <CheckCircle2 size={18} /> : <Clock size={18} />}
              <div>
                <strong>{resolvedLabel}</strong>
                <span>
                  {team.inviteStatus === 'accepted'
                    ? `Prize split locked at Captain ${team.captainSharePct}% / Teammate ${team.teammateSharePct}%.`
                    : `Captain refunded ${money(team.refundedAmount ?? team.captainEntryPaid)} (100%, $0 fee).`}
                </span>
              </div>
            </div>
          )}

          <TeamBreakdownCard
            eyebrow="2V2 ENTRY BREAKDOWN"
            rows={[
              {
                label: 'Total Prize Pool',
                value: money(team.totalPot),
                hint: `Your team ${money(team.teamEntry)} + opposing team ${money(team.teamEntry)} · ${money(team.playerShare)} per player`,
              },
              {
                label: `Platform Fee (${feeLabel})`,
                value: `−${money(match.fee)}`,
                hint: `${feeLabel} of the ${money(team.totalPot)} total prize pool`,
                tone: 'amber',
              },
              {
                label: 'Net Team Prize',
                value: money(match.netPayout),
                hint: `${money(team.totalPot)} − ${money(match.fee)} fee to the winning team`,
                tone: 'emerald',
              },
              {
                label: 'Payment Mode',
                value: paymentModeLabel,
                hint: isSinglePayer
                  ? `Captain covers 100% of the ${money(team.teamEntry)} team entry`
                  : `Each teammate covers half of the ${money(team.teamEntry)} team entry`,
              },
              {
                label: 'Your Entry Cost Today',
                value: money(entryCost),
                hint: isSinglePayer
                  ? 'Covered by Captain — $0.00 due from you'
                  : `1 player share — 25% of the ${money(team.totalPot)} total prize pool${wallet ? ` · Wallet ${money(wallet.balance)}` : ''}`,
                tone: 'emerald',
              },
              {
                label: 'Your Prize If You Win',
                value: money(team.teammatePayout),
                hint: isSinglePayer
                  ? `${team.teammateSharePct}% of the ${money(match.netPayout)} net prize · Captain ${team.captainSharePct}% (${money(team.captainPayout)})`
                  : `50% of the ${money(match.netPayout)} net prize · Captain ${team.captainSharePct}% (${money(team.captainPayout)})`,
                tone: 'emerald',
              },
            ]}
            note={breakdownCopy}
          />

          {needsTerms && (
            <PayoutTermsCheck
              id="ti-payout-terms"
              checked={termsAccepted}
              onChange={(checked) => {
                setTermsAccepted(checked);
                setError(null);
              }}
              sharePct={team.teammateSharePct}
              amount={team.teammatePayout}
              scope="match"
            />
          )}

          <div className={`ti-gamertag ${linkedTag ? 'ok' : 'warn'}`} role="status">
            {linkedTag ? (
              <>
                <ShieldCheck size={18} />
                <div>
                  <strong>Gamer Tag verified — {requirement.label}</strong>
                  <span>
                    <Link2 size={12} /> <code>{linkedTag}</code> is linked for {game.name}.{' '}
                    {needsTerms ? 'Accept unlocks after you accept the prize split terms.' : 'Accept is enabled.'}
                  </span>
                </div>
              </>
            ) : (
              <>
                <AlertTriangle size={18} />
                <div>
                  <strong>No linked {requirement.label} for {game.name}</strong>
                  <span>
                    {team.teammateUsername} must link a Gamer Tag for this game before the Accept button is
                    enabled. The Captain can cancel the invite for a 100% refund at any time.
                  </span>
                </div>
              </>
            )}
          </div>

          {walletShort && pending && (
            <p className="tm-error" role="alert">
              <AlertTriangle size={14} /> {team.teammateUsername}&apos;s wallet balance (
              {money(wallet?.balance ?? 0)}) cannot cover the {money(entryCost)} Split Entry share.
            </p>
          )}

          {error && (
            <p className="tm-error" role="alert">
              <AlertTriangle size={14} /> {error}
            </p>
          )}

          <p className="ti-sandbox-note">
            <UserCheck size={13} /> Sandbox preview — this is the invite card {team.teammateUsername} sees
            before accepting. Accept/Decline here simulates their response.
          </p>
        </div>

        <footer className="tm-foot ti-foot">
          {pending ? (
            <>
              <div className="tm-foot-actions">
                <button
                  type="button"
                  className="btn btn-ghost danger-ghost"
                  onClick={handleDecline}
                  disabled={busy}
                >
                  Decline Invite
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  onClick={handleAccept}
                  disabled={!canAccept}
                  title={acceptBlockReason}
                >
                  <UserCheck size={17} />
                  {busy ? 'Processing…' : 'Accept & Lock Entry'}
                </button>
              </div>
              <div className="ti-captain-row">
                <button
                  type="button"
                  className="ti-captain-cancel"
                  onClick={handleCancel}
                  disabled={busy}
                >
                  Captain: cancel invite &amp; refund {money(team.captainEntryPaid)}
                </button>
                {acceptBlockReason && <span className="ti-block-reason">{acceptBlockReason}</span>}
              </div>
            </>
          ) : (
            <div className="tm-foot-actions">
              <button type="button" className="btn btn-primary" onClick={onClose}>
                Close
              </button>
            </div>
          )}
        </footer>
      </div>
    </div>,
    document.body,
  );
}
