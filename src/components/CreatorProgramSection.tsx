import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  BadgeCheck,
  Ban,
  CheckCircle2,
  Clock,
  Copy,
  Edit3,
  ExternalLink,
  Link2,
  Radio,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Swords,
  Trophy,
  Users,
  Wallet,
  X,
  XCircle,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import type {
  CreatorApplicationStatus,
  CreatorCommission,
  CreatorPartner,
  CreatorPartnerApplication,
  CreatorReferredPlayer,
  CreatorSocialHandles,
} from '../types';
import {
  applyCreatorPartnerLive,
  claimCreatorReferralLive,
  updateMyCreatorCodeLive,
  validateCreatorCodeLive,
  type LiveCreatorApplication,
  type LiveCreatorCodeCheck,
  type LiveCreatorCommission,
  type LiveCreatorPartner,
  type LiveCreatorPortal,
  type LiveCreatorReferral,
} from '../lib/backend';
import {
  CREATOR_COMMISSION_PCT,
  CREATOR_LEDGER_LABEL,
  CREATOR_PARTNER_BADGE,
  creatorApplicationForUser,
  creatorBlockedCommissions,
  creatorDashboardStats,
  creatorLink,
  creatorPartnerForUser,
  creatorReferredPlayers,
  normalizeCreatorCode,
  validateCreatorCode,
  type CreatorDashboardStats,
} from '../lib/creatorProgram';
import { formatDate, formatDateTime, money, relativeTime } from '../lib/format';
import { CopyButton } from './ui';

const EMPTY_HANDLES = { twitch: '', youtube: '', tiktok: '', kick: '' };

function normalizeHandles(handles: Partial<CreatorSocialHandles> | undefined): CreatorSocialHandles {
  return {
    twitch: handles?.twitch ?? '',
    youtube: handles?.youtube ?? '',
    tiktok: handles?.tiktok ?? '',
    kick: handles?.kick ?? '',
  };
}

function livePartnerToView(p: LiveCreatorPartner): CreatorPartner {
  return {
    userId: p.user_id,
    username: p.username,
    code: p.code,
    status: p.status === 'paused' ? 'paused' : 'active',
    handles: normalizeHandles(p.handles),
    primaryLink: p.primary_link ?? '',
    followerCount: Number(p.follower_count) || 0,
    approvedAt: Date.parse(p.approved_at) || Date.now(),
    approvedBy: p.approved_by || 'VANTA Staff',
    codeHistory: (p.code_history ?? []).map((entry) => ({
      code: entry.code,
      retiredAt: Date.parse(entry.retired_at) || Date.now(),
      changedBy: entry.changed_by || 'system',
      reason: entry.reason || 'Creator code update',
      redirectedTo: entry.redirected_to ?? null,
    })),
  };
}

function liveApplicationToView(a: LiveCreatorApplication): CreatorPartnerApplication {
  const status: CreatorApplicationStatus =
    a.status === 'approved' ? 'Approved' : a.status === 'rejected' ? 'Rejected' : 'Pending';
  return {
    id: a.id,
    applicantUserId: a.applicant_user_id,
    username: a.username,
    handles: normalizeHandles(a.handles),
    primaryLink: a.primary_link ?? '',
    followerCount: Number(a.follower_count) || 0,
    requestedCode: a.requested_code,
    status,
    submittedAt: Date.parse(a.submitted_at) || Date.now(),
    reviewedAt: a.reviewed_at ? Date.parse(a.reviewed_at) || null : null,
    reviewedBy: a.reviewed_by ?? null,
    reviewNote: a.review_note ?? null,
    assignedCode: a.assigned_code ?? null,
  };
}

function liveCommissionToView(c: LiveCreatorCommission): CreatorCommission {
  return {
    id: c.id,
    creatorUserId: c.creator_user_id,
    creatorCodeAtSettlement: c.creator_code_at_settlement,
    referredUserId: c.referred_user_id,
    referredUsername: c.referred_username,
    source: c.source === 'tournament' ? 'tournament' : 'h2h',
    game: c.game,
    matchId: c.match_id,
    reference: c.reference,
    base: Number(c.base) || 0,
    amount: Number(c.amount) || 0,
    bucket: 'available_cash',
    playThrough: 0,
    status: c.status === 'Blocked' ? 'Blocked' : 'Credited',
    reason: c.reason ?? undefined,
    label: c.label ?? CREATOR_LEDGER_LABEL,
    createdAt: Date.parse(c.created_at) || Date.now(),
    eventKey: c.event_key,
  };
}

function liveReferralToView(r: LiveCreatorReferral): CreatorReferredPlayer {
  return {
    id: r.id,
    creatorUserId: r.creator_user_id,
    referredUserId: r.referred_user_id,
    username: r.username,
    joinedAt: Date.parse(r.joined_at) || Date.now(),
    codeAtSignup: r.code_at_signup,
    signupIp: r.signup_ip ?? null,
    deviceFingerprint: r.device_fingerprint ?? null,
    ipFlagged: Boolean(r.ip_flagged),
    deviceFlagged: Boolean(r.device_flagged),
    selfReferralFlagged: Boolean(r.self_referral_flagged),
    paidH2h: Number(r.paid_h2h) || 0,
    paidTournaments: Number(r.paid_tournaments) || 0,
    commissionEarned: Number(r.commission_earned) || 0,
    lastSettledAt: r.last_settled_at ? Date.parse(r.last_settled_at) || null : null,
  };
}

function livePortalToView(portal: LiveCreatorPortal | null): {
  partner: CreatorPartner | null;
  application: CreatorPartnerApplication | null;
  stats: CreatorDashboardStats | null;
  referred: CreatorReferredPlayer[];
  blocked: CreatorCommission[];
} {
  if (!portal) {
    return { partner: null, application: null, stats: null, referred: [], blocked: [] };
  }
  const partner = portal.partner ? livePartnerToView(portal.partner) : null;
  const commissions = portal.commissions.map(liveCommissionToView);
  const credited = commissions.filter((item) => item.status === 'Credited');
  const blocked = commissions.filter((item) => item.status === 'Blocked');
  const stats: CreatorDashboardStats | null = partner
    ? {
        totalReferredPlayers: portal.stats.total_referred_players,
        referredMatchesSettled: portal.stats.referred_matches_settled,
        totalCommissionEarned: portal.stats.total_commission_earned,
        availableCash: portal.stats.available_cash,
        totalPaidOut: portal.stats.total_paid_out,
        totalVolume: portal.stats.total_volume,
        blockedCount: portal.stats.blocked_count,
        feed: credited,
      }
    : null;
  return {
    partner,
    application: portal.application ? liveApplicationToView(portal.application) : null,
    stats,
    referred: portal.referrals.map(liveReferralToView),
    blocked,
  };
}

export function CreatorProgramSection() {
  const { db, openWithdraw, applyCreatorPartner, updateCreatorCode, toast } = useApp();
  const backend = useBackend();
  const navigate = useNavigate();
  const live = backend.ready && backend.signedIn;
  const liveView = live ? livePortalToView(backend.creatorPortal) : null;
  const demoPartner = live ? null : creatorPartnerForUser(db, db.profile.id);
  const demoApplication = live ? null : creatorApplicationForUser(db, db.profile.id);
  const partner = live ? liveView!.partner : demoPartner;
  const latestApplication = live ? liveView!.application : demoApplication;

  const [modalOpen, setModalOpen] = useState(false);
  const [appHandles, setAppHandles] = useState({ ...EMPTY_HANDLES });
  const [appLink, setAppLink] = useState('');
  const [appFollowers, setAppFollowers] = useState('');
  const [appCode, setAppCode] = useState('');
  const [appError, setAppError] = useState<string | null>(null);

  const [editing, setEditing] = useState(false);
  const [draftCode, setDraftCode] = useState(partner?.code ?? '');
  const [redirectOld, setRedirectOld] = useState(true);
  const [editError, setEditError] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [busy, setBusy] = useState(false);
  const [liveAppCheck, setLiveAppCheck] = useState<LiveCreatorCodeCheck | null>(null);
  const [liveEditCheck, setLiveEditCheck] = useState<LiveCreatorCodeCheck | null>(null);
  const [claimCode, setClaimCode] = useState(() => {
    if (typeof window === 'undefined') return '';
    const params = new URLSearchParams(window.location.search);
    return normalizeCreatorCode(params.get('c') ?? params.get('creator') ?? '');
  });
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimMessage, setClaimMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!live || !appCode.trim()) {
      setLiveAppCheck(null);
      return undefined;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      validateCreatorCodeLive(appCode)
        .then((result) => {
          if (active) setLiveAppCheck(result);
        })
        .catch((error: unknown) => {
          if (active) {
            setLiveAppCheck({
              ok: false,
              available: false,
              normalized: normalizeCreatorCode(appCode),
              error: error instanceof Error ? error.message : 'Could not check availability.',
            });
          }
        });
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [live, appCode]);

  useEffect(() => {
    if (!live || !draftCode.trim()) {
      setLiveEditCheck(null);
      return undefined;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      validateCreatorCodeLive(draftCode)
        .then((result) => {
          if (active) setLiveEditCheck(result);
        })
        .catch((error: unknown) => {
          if (active) {
            setLiveEditCheck({
              ok: false,
              available: false,
              normalized: normalizeCreatorCode(draftCode),
              error: error instanceof Error ? error.message : 'Could not check availability.',
            });
          }
        });
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [live, draftCode]);

  useEffect(() => {
    if (partner && !editing) setDraftCode(partner.code);
  }, [partner, editing]);

  const demoAppCheck = validateCreatorCode(db, appCode, { forCreatorUserId: db.profile.id });
  const demoEditCheck = validateCreatorCode(db, draftCode, { forCreatorUserId: partner?.userId });
  const appCheck = live
    ? (liveAppCheck ?? {
        ok: false,
        available: false,
        normalized: normalizeCreatorCode(appCode),
        error: appCode.trim() ? 'Checking availability…' : 'Enter a creator code.',
      })
    : demoAppCheck;
  const editCheck = live
    ? (liveEditCheck ?? {
        ok: false,
        available: false,
        normalized: normalizeCreatorCode(draftCode),
        error: draftCode.trim() ? 'Checking availability…' : 'Enter a creator code.',
      })
    : demoEditCheck;
  const stats = live
    ? liveView!.stats
    : partner
      ? creatorDashboardStats(db, partner.userId)
      : null;
  const referred = live ? liveView!.referred : partner ? creatorReferredPlayers(db, partner.userId) : [];
  const blocked = live ? liveView!.blocked : partner ? creatorBlockedCommissions(db, partner.userId) : [];
  const partnerLink = partner ? creatorLink(partner.code) : '';

  const openApplication = () => {
    setAppHandles(latestApplication?.handles ? { ...latestApplication.handles } : { ...EMPTY_HANDLES });
    setAppLink(latestApplication?.primaryLink ?? '');
    setAppFollowers(latestApplication ? String(latestApplication.followerCount) : '');
    setAppCode(latestApplication?.requestedCode ?? '');
    setAppError(null);
    setModalOpen(true);
  };

  const submitApplication = async (event: React.FormEvent) => {
    event.preventDefault();
    setAppError(null);
    if (!appCheck.ok) {
      setAppError(appCheck.error ?? 'Choose an available creator code.');
      return;
    }
    setBusy(true);
    try {
      if (live) {
        const result = await applyCreatorPartnerLive({
          handles: appHandles,
          primaryLink: appLink,
          followerCount: Number(appFollowers) || 0,
          requestedCode: appCode,
        });
        await backend.refreshCreatorPortal();
        toast(result.message || 'Creator Partner application submitted for Owner/Manager review.', 'success');
      } else {
        const result = applyCreatorPartner({
          handles: appHandles,
          primaryLink: appLink,
          followerCount: Number(appFollowers) || 0,
          requestedCode: appCode,
        });
        if (!result.ok) {
          setAppError(result.error ?? 'Could not submit the application.');
          return;
        }
      }
      setModalOpen(false);
    } catch (error) {
      setAppError(error instanceof Error ? error.message : 'Could not submit the application.');
    } finally {
      setBusy(false);
    }
  };

  const startEdit = () => {
    if (!partner) return;
    setDraftCode(partner.code);
    setRedirectOld(true);
    setEditError(null);
    setEditing(true);
  };

  const saveCode = async (event: React.FormEvent) => {
    event.preventDefault();
    setEditError(null);
    if (!editCheck.ok) {
      setEditError(editCheck.error ?? 'Choose an available creator code.');
      return;
    }
    setBusy(true);
    try {
      if (live) {
        const result = await updateMyCreatorCodeLive(draftCode, redirectOld);
        await backend.refreshCreatorPortal();
        toast(result.message || `Creator code updated to ${result.new_code}.`, 'success');
      } else {
        const result = updateCreatorCode(draftCode, { redirectOldCode: redirectOld });
        if (!result.ok) {
          setEditError(result.error ?? 'Could not update the creator code.');
          return;
        }
      }
      setEditing(false);
    } catch (error) {
      setEditError(error instanceof Error ? error.message : 'Could not update the creator code.');
    } finally {
      setBusy(false);
    }
  };

  const claimReferral = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!live || !claimCode.trim()) return;
    setClaimBusy(true);
    setClaimMessage(null);
    try {
      const result = await claimCreatorReferralLive(claimCode.trim());
      setClaimMessage({
        tone: 'success',
        text: `Your account is linked to creator code ${result.resolved_code}. Their 2% commission credits automatically when your paid matches settle.`,
      });
      setClaimCode(result.resolved_code);
      toast(`Creator code ${result.resolved_code} linked to your account.`, 'success');
    } catch (error) {
      setClaimMessage({
        tone: 'error',
        text: error instanceof Error ? error.message : 'Could not link this creator code. Check the code and try again.',
      });
    } finally {
      setClaimBusy(false);
    }
  };

  const copyLink = async () => {
    if (!partnerLink) return;
    try {
      await navigator.clipboard.writeText(`https://${partnerLink}`);
      setCopiedLink(true);
      toast('Creator Partner link copied to clipboard.', 'success');
      window.setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      toast('Clipboard is blocked. Select and copy the link manually.', 'warn');
    }
  };

  return (
    <section className="creator-program glass-panel">
      <div className="creator-banner">
        <div className="creator-banner-main">
          <span className="eyebrow">
            <span className="creator-live-dot" /> CONTENT CREATOR PARTNER PROGRAM // DEDICATED 2% CASH
          </span>
          <h2>
            CREATE. CLIP. EARN <span className="grad-gold">2% CASH</span> ON EVERY SETTLED MATCH.
          </h2>
          <p>
            A dedicated program for streamers and content creators — separate from standard player referrals.
            Referred players are bound permanently to your creator account, and every settled paid H2H or
            Tournament entry they play credits a flat <strong>{CREATOR_COMMISSION_PCT}% cash commission</strong>{' '}
            straight into your <strong>Available Cash Balance</strong> with <strong>0x play-through</strong>.
            Spend it on entries or withdraw it 1:1 at any time.
          </p>
        </div>
        <div className="creator-banner-badge">
          <BadgeCheck size={16} />
          <span>{CREATOR_PARTNER_BADGE}</span>
        </div>
      </div>

      {live && !partner && (
        <form className="creator-claim-card" onSubmit={claimReferral}>
          <div className="creator-claim-copy">
            <strong>
              <Link2 size={14} /> Were you invited by a Creator Partner?
            </strong>
            <span>
              Enter their creator code (or open their <code>vanta.gg/c/CODE</code> link) to link your account
              permanently. The creator earns 2% cash only when your paid H2H or Tournament entry settles.
            </span>
          </div>
          <div className="creator-claim-controls">
            <input
              value={claimCode}
              onChange={(event) => setClaimCode(normalizeCreatorCode(event.target.value))}
              placeholder="CREATORCODE"
              maxLength={20}
              aria-label="Creator partner code"
              spellCheck={false}
            />
            <button type="submit" className="btn btn-primary btn-sm" disabled={claimBusy || !claimCode.trim()}>
              {claimBusy ? 'Linking…' : 'Link Creator Code'}
            </button>
          </div>
          {claimMessage && (
            <p className={`creator-claim-msg ${claimMessage.tone === 'error' ? 'is-error' : 'is-success'}`}>
              {claimMessage.tone === 'error' ? <XCircle size={13} /> : <CheckCircle2 size={13} />} {claimMessage.text}
            </p>
          )}
        </form>
      )}

      {partner && stats ? (
        <div className="creator-dashboard">
          <div className="creator-dash-head">
            <div>
              <span className="eyebrow">CREATOR PARTNER DASHBOARD</span>
              <h3>
                @{partner.username}{' '}
                <span className={`creator-status-pill ${partner.status}`}>
                  {partner.status === 'active' ? <ShieldCheck size={12} /> : <ShieldAlert size={12} />}
                  {partner.status === 'active' ? 'ACTIVE' : 'PAUSED'}
                </span>
              </h3>
              <p className="creator-exact-badge">
                <Sparkles size={13} /> {CREATOR_PARTNER_BADGE}
              </p>
            </div>
            <div className="creator-quick-actions">
              <button type="button" className="btn btn-primary btn-sm" onClick={openWithdraw}>
                <Wallet size={15} /> Withdraw Cash
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate('/play')}>
                <Swords size={15} /> Enter Match
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate('/tournaments')}>
                <Trophy size={15} /> Tournaments
              </button>
            </div>
          </div>

          {partner.status === 'paused' && (
            <p className="creator-paused-note">
              <ShieldAlert size={14} /> Your creator code is paused by staff. Your referred players stay linked and
              your existing Available Cash is untouched, but new 2% commission credits are blocked until
              Owner/Manager reactivates your code.
            </p>
          )}

          <div className="creator-link-card">
            <div className="creator-link-copy">
              <span className="eyebrow">YOUR CUSTOM PARTNER LINK &amp; PROMO CODE</span>
              <div className="creator-link-row">
                <Link2 size={16} />
                <code className="creator-link-value">{partnerLink}</code>
              </div>
              <em>
                Referred players are permanently bound to <b>creator_user_id: {partner.userId}</b> — changing your
                code never loses existing attribution.
              </em>
            </div>
            <div className="creator-link-actions">
              <button type="button" className="btn btn-primary btn-sm" onClick={copyLink}>
                {copiedLink ? <CheckCircle2 size={15} /> : <Copy size={15} />}
                {copiedLink ? 'Copied' : 'Copy link'}
              </button>
              <CopyButton value={partner.code} label={`Code · ${partner.code}`} compact={false} />
              {!editing && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={startEdit}>
                  <Edit3 size={15} /> Edit Code
                </button>
              )}
            </div>
          </div>

          {editing && (
            <form className="creator-edit-code" onSubmit={saveCode}>
              <div className="creator-edit-head">
                <div>
                  <span className="eyebrow">EDIT CUSTOM AFFILIATE CODE</span>
                  <strong>
                    Choose a new code · old code {partner.code} will be {redirectOld ? 'redirected' : 'retired & released'}
                  </strong>
                </div>
                <button type="button" className="creator-icon-btn" onClick={() => setEditing(false)} aria-label="Close code editor">
                  <X size={16} />
                </button>
              </div>
              <div className="creator-edit-grid">
                <label className="creator-field">
                  <span>NEW CREATOR CODE</span>
                  <div className="creator-code-input">
                    <span>vanta.gg/c/</span>
                    <input
                      value={draftCode}
                      onChange={(event) => setDraftCode(normalizeCreatorCode(event.target.value))}
                      placeholder="CREATORNAME"
                      maxLength={20}
                      autoFocus
                    />
                  </div>
                  <em className={editCheck.ok ? 'ok' : 'bad'}>
                    {editCheck.ok ? (
                      <>
                        <CheckCircle2 size={12} /> Available · {creatorLink(editCheck.normalized)}
                      </>
                    ) : (
                      <>
                        <XCircle size={12} /> {editCheck.error}
                      </>
                    )}
                  </em>
                  <small>Uppercase letters, numbers, underscores or dashes · 3–20 characters · unique vs creator &amp; standard referral codes.</small>
                </label>
                <div className="creator-edit-rules">
                  <label className="creator-check">
                    <input
                      type="checkbox"
                      checked={redirectOld}
                      onChange={(event) => setRedirectOld(event.target.checked)}
                    />
                    <span>
                      Redirect old code <b>{partner.code}</b> to <b>{editCheck.ok ? editCheck.normalized : 'new code'}</b>
                      <em>Unchecked: old code is retired and released for reuse.</em>
                    </span>
                  </label>
                  <ul>
                    <li><CheckCircle2 size={13} /> All referred players stay permanently linked to creator_user_id.</li>
                    <li><CheckCircle2 size={13} /> Existing referrals keep generating 2% match-end commissions.</li>
                    <li><CheckCircle2 size={13} /> Active code, link, dashboard, Staff Console table &amp; Audit Log update immediately.</li>
                    <li><CheckCircle2 size={13} /> Audit Log records old code, new code and timestamp.</li>
                  </ul>
                </div>
              </div>
              {editError && <p className="creator-form-error"><XCircle size={13} /> {editError}</p>}
              <div className="creator-edit-actions">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !editCheck.ok}>
                  <Save size={15} /> {busy ? 'Saving…' : 'Save new code'}
                </button>
              </div>
            </form>
          )}

          <div className="creator-kpi-grid">
            <article className="creator-kpi">
              <span><Users size={14} /> TOTAL REFERRED PLAYERS</span>
              <strong>{stats.totalReferredPlayers}</strong>
              <em>Permanently linked to creator_user_id</em>
            </article>
            <article className="creator-kpi">
              <span><Swords size={14} /> REFERRED MATCHES SETTLED</span>
              <strong>{stats.referredMatchesSettled}</strong>
              <em>H2H + Tournament · paid entries</em>
            </article>
            <article className="creator-kpi highlight">
              <span><Sparkles size={14} /> TOTAL 2% COMMISSION EARNED</span>
              <strong className="gold">{money(stats.totalCommissionEarned)}</strong>
              <em>On {money(stats.totalVolume)} referred entry volume</em>
            </article>
            <article className="creator-kpi">
              <span><Wallet size={14} /> CURRENT AVAILABLE CASH BALANCE</span>
              <strong className="emerald">{money(stats.availableCash)}</strong>
              <em>Usable for matches OR instant withdrawal · 0x play-through</em>
            </article>
            <article className="creator-kpi">
              <span><BadgeCheck size={14} /> TOTAL PAID OUT</span>
              <strong>{money(stats.totalPaidOut)}</strong>
              <em>Completed withdrawal payouts</em>
            </article>
          </div>

          <div className="creator-lower-grid">
            <div className="creator-feed-card">
              <div className="creator-card-head">
                <div>
                  <span className="eyebrow">RECENT COMMISSION FEED // AUTOMATIC MATCH-END CREDITS</span>
                  <h4>Creator 2% Match Commission • 0x Play-Through</h4>
                </div>
                <span className="ledger-count">
                  <Radio size={12} /> {stats.feed.length} settled
                </span>
              </div>
              <div className="creator-feed-table">
                <div className="creator-feed-row creator-feed-head">
                  <span>GAME</span>
                  <span>MATCH ID</span>
                  <span>ENTRY AMOUNT</span>
                  <span>+2% CREDITED TO AVAILABLE CASH</span>
                  <span>TIMESTAMP</span>
                </div>
                {stats.feed.slice(0, 12).map((item) => (
                  <div className="creator-feed-row" key={item.id}>
                    <span className="creator-feed-game">
                      <strong>{item.game}</strong>
                      <em>
                        {item.source === 'h2h' ? 'H2H' : 'Tournament'} · {item.referredUsername}
                      </em>
                    </span>
                    <code className="creator-feed-match">{item.matchId}</code>
                    <span>{money(item.base)}</span>
                    <strong className="creator-feed-credit">+{money(item.amount)}</strong>
                    <span className="creator-feed-time" title={formatDateTime(item.createdAt)}>
                      {relativeTime(item.createdAt)}
                    </span>
                  </div>
                ))}
                {stats.feed.length === 0 && (
                  <div className="creator-feed-empty">
                    <Clock size={20} />
                    <span>
                      No settled referred matches yet. When a referred player&apos;s paid H2H or Tournament entry
                      settles with a valid winner, their 2% commission appears here and lands in Available Cash
                      automatically.
                    </span>
                  </div>
                )}
              </div>
              <div className="creator-feed-foot">
                <span>
                  <ShieldCheck size={13} /> Credited automatically at settlement (blind submission / AI grace closed
                  with a valid winner) · never on cancelled or refunded lobbies.
                </span>
                {stats.blockedCount > 0 && (
                  <span className="creator-feed-blocked">
                    <ShieldAlert size={13} /> {stats.blockedCount} blocked attempt{stats.blockedCount === 1 ? '' : 's'}
                    {blocked[0]?.reason ? ` · ${blocked[0].reason.replace(/_/g, ' ').toLowerCase()}` : ''}
                  </span>
                )}
              </div>
            </div>

            <aside className="creator-side-card">
              <div className="creator-card-head">
                <div>
                  <span className="eyebrow">REFERRED PLAYERS // PERMANENT ATTRIBUTION</span>
                  <h4>Your creator roster</h4>
                </div>
              </div>
              <div className="creator-referred-list">
                {referred.slice(0, 8).map((player) => {
                  const flagged = player.ipFlagged || player.deviceFlagged || player.selfReferralFlagged;
                  return (
                    <div className="creator-referred-row" key={player.id}>
                      <span className="creator-referred-avatar">{player.username.slice(0, 1).toUpperCase()}</span>
                      <div>
                        <strong>{player.username}</strong>
                        <em>
                          Joined {formatDate(player.joinedAt)} · code at signup {player.codeAtSignup} ·{' '}
                          {player.paidH2h + player.paidTournaments} settled
                        </em>
                      </div>
                      <div className="creator-referred-right">
                        <strong>{money(player.commissionEarned)}</strong>
                        {flagged ? (
                          <span className="creator-flag bad"><Ban size={11} /> BLOCKED</span>
                        ) : (
                          <span className="creator-flag ok"><CheckCircle2 size={11} /> LINKED</span>
                        )}
                      </div>
                    </div>
                  );
                })}
                {referred.length === 0 && (
                  <div className="creator-feed-empty compact">
                    <Users size={20} />
                    <span>No referred players yet. Share your custom link to bind players to your creator account.</span>
                  </div>
                )}
              </div>
              <div className="creator-side-note">
                <ShieldAlert size={14} />
                <span>
                  Anti-fraud guardrails automatically block self-referrals, matching device fingerprints/IPs, and
                  overturned or cheater-forfeited matches.
                </span>
              </div>
            </aside>
          </div>

          {partner.codeHistory.length > 0 && (
            <div className="creator-history">
              <span className="eyebrow">CODE HISTORY</span>
              <div className="creator-history-list">
                {partner.codeHistory.map((entry) => (
                  <span key={`${entry.code}-${entry.retiredAt}`} className="creator-history-chip">
                    <b>{entry.code}</b> retired {formatDate(entry.retiredAt)} ·{' '}
                    {entry.redirectedTo ? `redirects → ${entry.redirectedTo}` : 'released'}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : latestApplication?.status === 'Pending' ? (
        <div className="creator-apply-card is-pending">
          <div className="creator-apply-icon"><Clock size={24} /></div>
          <div>
            <span className="eyebrow">APPLICATION PENDING // OWNER / MANAGER REVIEW</span>
            <h3>Your Creator Partner application is in review</h3>
            <p>
              Submitted as <b>@{latestApplication.username}</b> for code{' '}
              <b>{latestApplication.requestedCode}</b> ({creatorLink(latestApplication.requestedCode)}) on{' '}
              {formatDateTime(latestApplication.submittedAt)}. Owner or Manager will approve, reject, or assign an
              initial custom code in Staff Console → Team &amp; HR → Creator Affiliates.
            </p>
            <div className="creator-apply-meta">
              <span><Users size={13} /> {latestApplication.followerCount.toLocaleString()} followers</span>
              <span><ExternalLink size={13} /> {latestApplication.primaryLink}</span>
              <span><BadgeCheck size={13} /> {CREATOR_PARTNER_BADGE}</span>
            </div>
          </div>
        </div>
      ) : (
        <div className="creator-apply-card">
          <div className="creator-apply-icon"><Sparkles size={24} /></div>
          <div className="creator-apply-main">
            <span className="eyebrow">STREAMERS &amp; CONTENT CREATORS // APPLY FOR PARTNER STATUS</span>
            <h3>Apply for Creator Partner Status</h3>
            <p>
              Approved Creator Partners get a dedicated dashboard, a custom link and promo code they can update at
              any time, and flat <b>2% cash commission</b> on every settled paid H2H or Tournament entry by their
              referred players — credited straight to <b>Available Cash</b> with <b>0x play-through</b> and
              withdrawable 1:1.
            </p>
            {latestApplication?.status === 'Rejected' && (
              <p className="creator-rejected-note">
                <XCircle size={14} /> Your previous application for {latestApplication.requestedCode} was rejected
                {latestApplication.reviewNote ? `: ${latestApplication.reviewNote}` : '.'} You can update your
                details and apply again.
              </p>
            )}
            <div className="creator-perks">
              <span><CheckCircle2 size={13} /> Custom affiliate code + <code>vanta.gg/c/CREATORNAME</code></span>
              <span><CheckCircle2 size={13} /> 2% per settled match · 0x play-through</span>
              <span><CheckCircle2 size={13} /> Credited to Available Cash · play or withdraw 1:1</span>
              <span><CheckCircle2 size={13} /> Safe code updates · referrals stay bound to your account</span>
            </div>
            <button type="button" className="btn btn-primary btn-lg" onClick={openApplication}>
              <Sparkles size={17} /> Apply for Creator Partner Status <ArrowRight size={16} />
            </button>
          </div>
        </div>
      )}

      {modalOpen && (
        <div
          className="creator-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setModalOpen(false);
          }}
        >
          <form
            className="creator-modal"
            role="dialog"
            aria-modal="true"
            aria-label="Apply for Creator Partner Status"
            onSubmit={submitApplication}
          >
            <div className="creator-modal-head">
              <div>
                <span className="eyebrow">CONTENT CREATOR PARTNER PROGRAM</span>
                <h3>Apply for Creator Partner Status</h3>
                <p>Submits to Staff Console for Owner/Manager approval. All fields are required.</p>
              </div>
              <button type="button" className="creator-icon-btn" onClick={() => setModalOpen(false)} aria-label="Close application">
                <X size={17} />
              </button>
            </div>
            <div className="creator-modal-body">
              <div className="creator-modal-section">
                <span className="creator-modal-label">SOCIAL / STREAMING HANDLES</span>
                <div className="creator-handles-grid">
                  {(['twitch', 'youtube', 'tiktok', 'kick'] as const).map((platform) => (
                    <label className="creator-field" key={platform}>
                      <span>{platform === 'youtube' ? 'YOUTUBE' : platform.toUpperCase()}</span>
                      <input
                        value={appHandles[platform]}
                        onChange={(event) =>
                          setAppHandles((prev) => ({ ...prev, [platform]: event.target.value.replace(/^@+/, '') }))
                        }
                        placeholder={`@your${platform}`}
                        maxLength={60}
                      />
                    </label>
                  ))}
                </div>
                <small>Add at least one handle so staff can verify your channel.</small>
              </div>
              <div className="creator-modal-grid">
                <label className="creator-field">
                  <span>PRIMARY CHANNEL / CONTENT LINK</span>
                  <input
                    value={appLink}
                    onChange={(event) => setAppLink(event.target.value)}
                    placeholder="twitch.tv/yourchannel or youtube.com/@you"
                    maxLength={160}
                  />
                </label>
                <label className="creator-field">
                  <span>FOLLOWER COUNT</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={appFollowers}
                    onChange={(event) => setAppFollowers(event.target.value)}
                    placeholder="e.g. 25000"
                  />
                </label>
              </div>
              <label className="creator-field">
                <span>REQUESTED CUSTOM AFFILIATE CODE</span>
                <div className="creator-code-input">
                  <span>vanta.gg/c/</span>
                  <input
                    value={appCode}
                    onChange={(event) => setAppCode(normalizeCreatorCode(event.target.value))}
                    placeholder="CREATORNAME"
                    maxLength={20}
                  />
                </div>
                <em className={appCode ? (appCheck.ok ? 'ok' : 'bad') : ''}>
                  {!appCode ? (
                    'Real-time availability check · uppercase letters, numbers, underscores or dashes · 3–20 chars.'
                  ) : appCheck.ok ? (
                    <>
                      <CheckCircle2 size={12} /> Available · {creatorLink(appCheck.normalized)}
                    </>
                  ) : (
                    <>
                      <XCircle size={12} /> {appCheck.error}
                    </>
                  )}
                </em>
                <small>Checked live against all creator codes, redirects, pending applications, standard referral codes, and reserved/profane words.</small>
              </label>
              <div className="creator-modal-terms">
                <BadgeCheck size={14} />
                <span>{CREATOR_PARTNER_BADGE}</span>
              </div>
              {appError && <p className="creator-form-error"><XCircle size={13} /> {appError}</p>}
            </div>
            <div className="creator-modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setModalOpen(false)}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy || !appCheck.ok}>
                <Sparkles size={15} /> {busy ? 'Submitting…' : 'Submit application for review'}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
