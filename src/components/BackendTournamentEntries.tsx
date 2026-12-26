import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  CheckCircle2,
  Hourglass,
  Lock,
  RefreshCw,
  Trophy,
  Users,
  Wallet,
  XCircle,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { AlertTriangle, Lock as LockIcon } from 'lucide-react';
import {
  EMPTY_EMERGENCY_CONTROLS,
  breakerNotice,
  entryBreakerBlocks,
} from '../lib/emergency';
import {
  acceptTournamentEntry,
  cancelTournamentEntry,
  declineTournamentEntry,
  enterTournament,
  fetchTournamentEntries,
  type TournamentEntry,
} from '../lib/backend';

/** Live summary the tournament page uses to sync its hero CTA with real online entries. */
export interface LiveEntrySummary {
  lockedCount: number;
  mine: 'locked' | 'pending_captain' | 'pending_teammate' | null;
  mySpot: number | null;
}

interface Props {
  tournamentId: string;
  entryFee: number;
  poolMode: 'dynamic' | 'guaranteed';
  isDuo: boolean;
  onLiveChange?: (summary: LiveEntrySummary) => void;
  focusTick?: number;
}

function errText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return 'Something went wrong. Try again.';
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function paymentLabel(mode: string): string {
  return mode === 'split' ? 'Split 50/50' : 'Captain covers';
}

function entryTeam(entry: TournamentEntry): string {
  if (entry.bracket_mode === '2v2' || entry.teammate_username) {
    const captain = `@${entry.captain_username ?? 'captain'}`;
    if (entry.teammate_username) return `${captain} + @${entry.teammate_username}`;
    return captain;
  }
  return `@${entry.captain_username ?? 'player'}`;
}

/** A pending team invite whose 24h acceptance window has passed. */
function isExpiredInvite(entry: TournamentEntry): boolean {
  return (
    entry.status === 'pending_partner' &&
    Boolean(entry.expires_at) &&
    Date.parse(entry.expires_at as string) <= Date.now()
  );
}

/**
 * Live online tournament entry panel: lists real entries from Supabase and lets
 * signed-in players enter, accept/decline team invites, or cancel them. All
 * money movement and spot locks happen in the geo-gated server RPCs.
 */
export function BackendTournamentEntries({
  tournamentId,
  entryFee,
  poolMode,
  isDuo,
  onLiveChange,
  focusTick = 0,
}: Props) {
  const backend = useBackend();
  const { geoAccess, ensurePrePlayOnboarding } = useApp();
  const { ready, signedIn, user, wallet, openAuth, refresh, emergencyControls } = backend;
  const controls = emergencyControls ?? EMPTY_EMERGENCY_CONTROLS;
  const playCredits = wallet?.play_credits_balance ?? 0;

  const [entries, setEntries] = useState<TournamentEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [teammate, setTeammate] = useState('');
  const [paymentMode, setPaymentMode] = useState<'captain_covers' | 'split'>('captain_covers');
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const sectionRef = useRef<HTMLElement>(null);

  const load = useCallback(async () => {
    if (!tournamentId) return;
    try {
      const rows = await fetchTournamentEntries(tournamentId);
      setEntries(rows);
      setListError(null);
    } catch (err) {
      setListError(errText(err));
    }
  }, [tournamentId]);

  // Initial load + a slow poll while the tab is visible (other players enter/accept too).
  useEffect(() => {
    if (!ready) return undefined;
    let stopped = false;
    setLoading(true);
    void load().finally(() => {
      if (!stopped) setLoading(false);
    });
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 10_000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [ready, load]);

  const myId = user?.id ?? null;
  const activeEntries = useMemo(
    () => entries.filter((item) => item.status === 'locked' || item.status === 'pending_partner'),
    [entries],
  );
  const teammatePending = entries.find((item) => item.status === 'pending_partner' && item.teammate_id === myId);
  // Expired invites are not actionable as "accept": only Decline (refund) applies, and
  // they do not count as being in the tournament, so the player can enter again.
  const myExpiredInvite =
    teammatePending && isExpiredInvite(teammatePending) ? teammatePending : undefined;
  const myPendingAsTeammate = teammatePending && !myExpiredInvite ? teammatePending : undefined;
  const myPendingAsCaptain = entries.find(
    (item) => item.status === 'pending_partner' && item.captain_id === myId,
  );
  const myLocked = entries.find(
    (item) => item.status === 'locked' && (item.captain_id === myId || item.teammate_id === myId),
  );
  const alreadyIn = Boolean(myPendingAsTeammate || myPendingAsCaptain || myLocked);
  const lockedCount = activeEntries.filter((item) => item.status === 'locked').length;
  const mine: LiveEntrySummary['mine'] = myLocked
    ? 'locked'
    : myPendingAsCaptain
      ? 'pending_captain'
      : myPendingAsTeammate
        ? 'pending_teammate'
        : null;
  const mySpot = myLocked?.spot_number ?? null;
  const geoKind: 'paid_tournament' | 'free_tournament' =
    entryFee > 0 || poolMode === 'guaranteed' ? 'paid_tournament' : 'free_tournament';
  const geo = useMemo(() => ({ kind: geoKind, poolMode }), [geoKind, poolMode]);
  // Live state permissions: a restricted mode locks entry while unverified stays clickable to verify.
  const geoRule = geoAccess(geoKind, { poolMode });
  const stateLocked = geoRule.reason === 'state';
  // Owner emergency circuit breaker: paid Tournament entries pause; free and Play-Credit-covered entries stay open.
  const entryDue = entryFee <= 0 ? 0 : isDuo && paymentMode === 'split' ? Math.round(entryFee * 50) / 100 : entryFee;
  const entriesNotice = controls.pauseEntries ? breakerNotice(controls, 'pauseEntries') : null;
  const entryPaused = entryBreakerBlocks(controls, entryDue, playCredits);

  // Tell the tournament page's hero CTA / spot counter what the live state is.
  useEffect(() => {
    onLiveChange?.({ lockedCount, mine, mySpot });
  }, [onLiveChange, lockedCount, mine, mySpot]);

  // The hero "Enter Tournament" button scrolls here and bumps focusTick.
  useEffect(() => {
    if (!focusTick) return undefined;
    const root = sectionRef.current;
    if (!root) return undefined;
    root.classList.add('is-focus');
    const target = root.querySelector<HTMLElement>(
      '.be-te-form input.field-input, .be-te-form button[type="submit"], .be-te-card-actions button',
    );
    target?.focus({ preventScroll: true });
    const timer = window.setTimeout(() => root.classList.remove('is-focus'), 1600);
    return () => {
      window.clearTimeout(timer);
      root.classList.remove('is-focus');
    };
  }, [focusTick]);

  const run = async (key: string, action: () => Promise<string>) => {
    if (busy) return;
    setBusy(key);
    setFeedback(null);
    try {
      const message = await action();
      setFeedback({ tone: 'ok', text: message });
      await load();
      await refresh();
    } catch (err) {
      setFeedback({ tone: 'error', text: errText(err) });
    } finally {
      setBusy(null);
    }
  };

  const handleEnter = (event: FormEvent) => {
    event.preventDefault();
    if (!signedIn) {
      openAuth('signin');
      return;
    }
    if (alreadyIn || busy) return;
    if (entryPaused) {
      setFeedback({ tone: 'error', text: entriesNotice ?? 'New paid Tournament entries are paused for maintenance.' });
      return;
    }
    if (stateLocked) {
      setFeedback({ tone: 'error', text: geoRule.message });
      return;
    }
    if (!ensurePrePlayOnboarding()) return;
    const target = teammate.trim().replace(/^@/, '');
    if (isDuo && !target) {
      setFeedback({ tone: 'error', text: 'Enter your teammate’s VANTA username.' });
      return;
    }
    void run('enter', async () => {
      const entry = await enterTournament(
        tournamentId,
        isDuo ? paymentMode : 'captain_covers',
        isDuo ? target : null,
        geo,
      );
      setTeammate('');
      if (entry.status === 'locked') {
        return `Spot${entry.spot_number ? ` #${entry.spot_number}` : ''} locked. Good games!`;
      }
      return `Team invite sent to @${entry.teammate_username ?? target}. The entry share is held in escrow until your teammate accepts.`;
    });
  };

  const handleAccept = (entry: TournamentEntry) => {
    if (controls.pauseEntries && Number(entry.team_entry_fee) > 0) {
      setFeedback({ tone: 'error', text: entriesNotice ?? 'New paid Tournament entries are paused for maintenance.' });
      return;
    }
    if (stateLocked) {
      setFeedback({ tone: 'error', text: geoRule.message });
      return;
    }
    if (!ensurePrePlayOnboarding()) return;
    void run(`accept:${entry.id}`, async () => {
      const saved = await acceptTournamentEntry(entry.id, geo);
      return `Team spot${saved.spot_number ? ` #${saved.spot_number}` : ''} locked with @${saved.captain_username ?? 'captain'}. Good games!`;
    });
  };

  const handleDecline = (entry: TournamentEntry) => {
    void run(`decline:${entry.id}`, async () => {
      await declineTournamentEntry(entry.id);
      return 'Invite declined. The captain’s entry share was refunded.';
    });
  };

  const handleCancel = (entry: TournamentEntry) => {
    void run(`cancel:${entry.id}`, async () => {
      await cancelTournamentEntry(entry.id);
      return 'Team invite cancelled. Your entry share was refunded to your wallet.';
    });
  };

  return (
    <section className="be-te" id="online-entry" aria-labelledby="be-te-title" ref={sectionRef}>
      {entriesNotice && entryFee > 0 && (
        <div className="ecb-maintenance-banner ecb-inline-banner" role="alert">
          <span className="ecb-maintenance-icon">
            <AlertTriangle size={19} />
          </span>
          <div>
            <strong>NEW PAID TOURNAMENT ENTRIES ARE PAUSED</strong>
            <span>{entriesNotice}</span>
            <em>Free and Play-Credit-covered entries remain open. Active tournaments and matches finish and settle normally.</em>
          </div>
        </div>
      )}
      <div className="be-te-head">
        <div>
          <span className="eyebrow">
            <Trophy size={13} /> ONLINE ENTRY · LIVE
          </span>
          <h3 id="be-te-title">Online entries</h3>
          <p className="be-panel-sub">
            Enter with your VANTA wallet. Funds are held by the server and your spot locks only after the state /
            VPN check passes.{' '}
            {isDuo
              ? 'Duo events send an invite to your teammate; the spot locks when they accept.'
              : 'Solo events lock your spot as soon as the entry clears.'}
          </p>
        </div>
        <div className="be-panel-tools">
          {signedIn && wallet && (
            <span className="be-te-wallet" title="Your live wallet balances">
              <Wallet size={13} /> {usd(wallet.play_credits_balance)} credits · {usd(wallet.available_balance)} cash
            </span>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void load()}
            disabled={loading || !ready}
          >
            <RefreshCw size={13} /> Refresh
          </button>
        </div>
      </div>

      {feedback && (
        <p className={`be-te-feedback is-${feedback.tone}`} role={feedback.tone === 'error' ? 'alert' : 'status'}>
          {feedback.tone === 'ok' ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
          <span>{feedback.text}</span>
        </p>
      )}
      {listError && (
        <p className="be-te-feedback is-error" role="alert">
          <XCircle size={14} />
          <span>{listError}</span>
        </p>
      )}

      {!signedIn && (
        <div className="be-te-signin">
          <p>Sign in to enter this tournament online and lock a spot from your wallet.</p>
          <div className="be-cta-row">
            <button type="button" className="btn btn-primary" onClick={() => openAuth('signin')}>
              Sign in to enter
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => openAuth('signup')}>
              Create account
            </button>
          </div>
        </div>
      )}

      {signedIn && myExpiredInvite && (
        <div className="be-te-card is-waiting">
          <div className="be-te-card-main">
            <span className="be-te-card-kicker">
              <Hourglass size={13} /> TEAM INVITE EXPIRED
            </span>
            <strong>@{myExpiredInvite.captain_username ?? 'Captain'}’s invite expired</strong>
            <span className="be-te-card-sub">
              Decline it to refund the captain’s entry share. Then you can enter this tournament again.
            </span>
          </div>
          <div className="be-te-card-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => handleDecline(myExpiredInvite)}
              disabled={Boolean(busy)}
            >
              <XCircle size={14} /> {busy === `decline:${myExpiredInvite.id}` ? 'Declining…' : 'Decline expired invite'}
            </button>
          </div>
        </div>
      )}

      {signedIn && myPendingAsTeammate && (
        <div className="be-te-card is-invite">
          <div className="be-te-card-main">
            <span className="be-te-card-kicker">
              <Hourglass size={13} /> TEAM INVITE · ACTION NEEDED
            </span>
            <strong>@{myPendingAsTeammate.captain_username ?? 'Captain'} invited you to team up</strong>
            <span className="be-te-card-sub">
              Team fee {usd(myPendingAsTeammate.team_entry_fee)} · {paymentLabel(myPendingAsTeammate.payment_mode)}
              {myPendingAsTeammate.payment_mode === 'split'
                ? ` · your share ${usd(myPendingAsTeammate.team_entry_fee / 2)}`
                : ' · captain pays the full fee'}
              {myPendingAsTeammate.expires_at
                ? ` · expires ${new Date(myPendingAsTeammate.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                : ''}
            </span>
          </div>
          <div className="be-te-card-actions">
            <button
              type="button"
              className="btn btn-emerald-outline btn-sm"
              onClick={() => handleAccept(myPendingAsTeammate)}
              disabled={Boolean(busy) || stateLocked}
              title={stateLocked ? geoRule.message : undefined}
            >
              <CheckCircle2 size={14} /> {busy === `accept:${myPendingAsTeammate.id}` ? 'Locking…' : 'Accept & lock spot'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => handleDecline(myPendingAsTeammate)}
              disabled={Boolean(busy)}
            >
              <XCircle size={14} /> {busy === `decline:${myPendingAsTeammate.id}` ? 'Declining…' : 'Decline'}
            </button>
          </div>
        </div>
      )}

      {signedIn && myPendingAsCaptain && (
        <div className={`be-te-card ${isExpiredInvite(myPendingAsCaptain) ? 'is-invite' : 'is-waiting'}`}>
          <div className="be-te-card-main">
            <span className="be-te-card-kicker">
              <Hourglass size={13} />{' '}
              {isExpiredInvite(myPendingAsCaptain)
                ? 'INVITE EXPIRED · CANCEL TO REFUND'
                : 'INVITE SENT · AWAITING TEAMMATE'}
            </span>
            <strong>Waiting for @{myPendingAsCaptain.teammate_username ?? 'teammate'} to accept</strong>
            <span className="be-te-card-sub">
              Team fee {usd(myPendingAsCaptain.team_entry_fee)} · {paymentLabel(myPendingAsCaptain.payment_mode)} ·{' '}
              {isExpiredInvite(myPendingAsCaptain)
                ? 'the invite window passed. Cancel it for a full refund and free your entry.'
                : 'no bracket spot is locked yet. Cancel to refund 100%.'}
            </span>
          </div>
          <div className="be-te-card-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => handleCancel(myPendingAsCaptain)}
              disabled={Boolean(busy)}
            >
              <XCircle size={14} /> {busy === `cancel:${myPendingAsCaptain.id}` ? 'Cancelling…' : 'Cancel invite & refund'}
            </button>
          </div>
        </div>
      )}

      {signedIn && myLocked && (
        <div className="be-te-card is-locked">
          <div className="be-te-card-main">
            <span className="be-te-card-kicker">
              <Lock size={13} /> YOUR SPOT IS LOCKED
            </span>
            <strong>
              {entryTeam(myLocked)}
              {myLocked.spot_number ? ` · Spot #${myLocked.spot_number}` : ''}
            </strong>
            <span className="be-te-card-sub">
              {myLocked.team_entry_fee > 0
                ? `Entry ${usd(myLocked.team_entry_fee)} paid (${paymentLabel(myLocked.payment_mode)}).`
                : 'Free entry — no wallet deduction.'}{' '}
              The bracket starts automatically at the scheduled time.
            </span>
          </div>
        </div>
      )}

      {signedIn && stateLocked && (
        <div className="be-te-locked" role="status">
          <Lock size={15} />
          <div>
            <strong>Entry locked in {geoRule.stateName ?? 'your state'}.</strong>
            <span>{geoRule.message}</span>
          </div>
        </div>
      )}

      {signedIn && !alreadyIn && (
        <form className="be-te-form" onSubmit={handleEnter}>
          {isDuo && (
            <>
              <label className="field-block">
                <span className="field-label">Teammate username</span>
                <input
                  type="text"
                  className="field-input"
                  value={teammate}
                  onChange={(event) => {
                    setTeammate(event.target.value);
                    if (feedback) setFeedback(null);
                  }}
                  placeholder="@username"
                  autoComplete="off"
                  maxLength={32}
                  disabled={Boolean(busy)}
                />
              </label>
              <div className="field-block">
                <span className="field-label">Who pays the team entry?</span>
                <div className="be-seg" role="group" aria-label="Team entry payment mode">
                  {(
                    [
                      ['captain_covers', 'I pay the full fee'],
                      ['split', 'Split 50/50'],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={`be-seg-btn${paymentMode === value ? ' is-active' : ''}`}
                      onClick={() => setPaymentMode(value)}
                      disabled={Boolean(busy)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}
          <div className="be-te-form-foot">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={Boolean(busy) || stateLocked || entryPaused || (isDuo && !teammate.trim())}
              title={entryPaused ? entriesNotice ?? undefined : stateLocked ? geoRule.message : undefined}
            >
              {entryPaused ? (
                <>
                  <LockIcon size={16} /> Paid Entries Paused
                </>
              ) : isDuo ? (
                <>
                  <Users size={16} />{' '}
                  {busy === 'enter'
                    ? 'Sending invite…'
                    : entryFee > 0
                      ? `Send team invite · ${usd(entryFee)}`
                      : 'Send team invite · Free'}
                </>
              ) : (
                <>
                  <Trophy size={16} />{' '}
                  {busy === 'enter' ? 'Working…' : entryFee > 0 ? `Enter online · ${usd(entryFee)}` : 'Enter online · Free'}
                </>
              )}
            </button>
            <span className="be-te-form-note">
              {entryFee > 0
                ? 'Play Credits are used first, then Available Cash. Restricted states and VPNs are blocked by the server.'
                : 'Free entry — no wallet deduction. Restricted states and VPNs are still checked.'}
            </span>
          </div>
        </form>
      )}

      <div className="be-te-list-head">
        <h4>
          <Users size={14} /> Entrants <span className="be-count">{activeEntries.length}</span>
        </h4>
        {loading && <span className="be-count">Loading…</span>}
      </div>

      {activeEntries.length === 0 ? (
        <p className="be-te-empty">
          {signedIn ? 'No online entries yet. Be the first to lock a spot.' : 'No online entries yet.'}
        </p>
      ) : (
        <ul className="be-te-list">
          {activeEntries.map((entry) => {
            const mineRow = entry.captain_id === myId || entry.teammate_id === myId;
            const locked = entry.status === 'locked';
            const expired = isExpiredInvite(entry);
            return (
              <li key={entry.id} className={`be-te-row${mineRow ? ' is-mine' : ''}`}>
                <div className="be-te-row-main">
                  <strong>{entryTeam(entry)}</strong>
                  <span className="be-te-row-sub">
                    {locked
                      ? `Spot #${entry.spot_number ?? '—'}`
                      : expired
                        ? 'Invite expired'
                        : `Invite pending${entry.teammate_username ? ` for @${entry.teammate_username}` : ''}`}
                    {' · '}
                    {entry.team_entry_fee > 0 ? usd(entry.team_entry_fee) : 'Free'}
                    {entry.bracket_mode === '2v2' || entry.teammate_username
                      ? ` · ${paymentLabel(entry.payment_mode)}`
                      : ''}
                  </span>
                </div>
                <span className={`be-te-status is-${locked ? 'locked' : 'pending'}`}>
                  {locked ? (
                    <>
                      <Lock size={12} /> Locked
                    </>
                  ) : expired ? (
                    <>
                      <Hourglass size={12} /> Expired
                    </>
                  ) : (
                    <>
                      <Hourglass size={12} /> Pending
                    </>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
