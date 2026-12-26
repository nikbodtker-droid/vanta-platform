import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  BadgeCheck,
  Ban,
  CheckCircle2,
  Clock,
  Coins,
  Copy,
  Crown,
  Edit3,
  Gift,
  History,
  Link2,
  Lock,
  Radio,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Swords,
  TrendingUp,
  Trophy,
  UserPlus,
  Users,
  Wallet,
  X,
  XCircle,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import type {
  CreatorCodeHistoryEntry,
  CreatorCommission,
  CreatorPartner,
  CreatorReferredPlayer,
  CreatorSocialHandles,
} from '../types';
import { affiliateEarningsSummary, affiliateProgress, referralLink } from '../lib/monetization';
import { pctLabel } from '../lib/fees';
import { formatDate, formatDateTime, money, relativeTime } from '../lib/format';
import { Badge, CopyButton, ProgressBar } from '../components/ui';
import {
  CREATOR_COMPLIMENTARY_VIP_PLAN,
  FREE_UNLOCKED_REFERRAL_BADGE,
  VIP_REFERRAL_BADGE,
  creatorBlockedCommissions,
  creatorDashboardStats,
  creatorLedgerLabel,
  creatorLink,
  creatorPartnerBadge,
  creatorRateBadgeLabel,
  creatorRecentCommissions,
  creatorReferredPlayers,
  normalizeCreatorCode,
  referralTierForUser,
  validateCreatorCode,
  type CreatorDashboardStats,
  type ReferralTier,
} from '../lib/creatorProgram';
import {
  applyCreatorPartnerLive,
  updateMyCreatorCodeLive,
  validateCreatorCodeLive,
  type LiveCreatorCommission,
  type LiveCreatorPartner,
  type LiveCreatorPortal,
  type LiveCreatorReferral,
} from '../lib/backend';

const EMPTY_HANDLES: CreatorSocialHandles = { twitch: '', youtube: '', tiktok: '', kick: '' };

function policyBadge(tier: ReferralTier, rate: number): string {
  if (tier === 'creator_partner') return creatorPartnerBadge(rate);
  if (tier === 'vip') return VIP_REFERRAL_BADGE;
  if (tier === 'free_unlocked') return FREE_UNLOCKED_REFERRAL_BADGE;
  return 'LOCKED · COMPLETE 10 SETTLED H2H MATCHES OR 10 SETTLED TOURNAMENT ENTRIES TO UNLOCK';
}

function livePartnerView(p: LiveCreatorPartner): CreatorPartner {
  return {
    userId: p.user_id,
    username: p.username,
    code: p.code,
    status: p.status === 'paused' ? 'paused' : 'active',
    handles: { twitch: '', youtube: '', tiktok: '', kick: '', ...(p.handles ?? {}) },
    primaryLink: p.primary_link ?? '',
    followerCount: Number(p.follower_count) || 0,
    approvedAt: Date.parse(p.approved_at) || Date.now(),
    approvedBy: p.approved_by || 'VANTA Staff',
    codeHistory: (p.code_history ?? []).map((h) => ({
      code: h.code,
      retiredAt: Date.parse(h.retired_at) || Date.now(),
      changedBy: h.changed_by || 'system',
      reason: h.reason || 'Creator code update',
      redirectedTo: h.redirected_to ?? null,
    })),
    payoutPct: Number(p.payout_pct) > 0 ? Number(p.payout_pct) : 2,
    complimentaryVip: p.complimentary_vip !== false,
  };
}

function liveCommissionView(c: LiveCreatorCommission): CreatorCommission {
  const source = c.source === 'tournament' ? 'tournament' : 'h2h';
  const amount = Number(c.amount) || 0;
  const base = Number(c.base) || 0;
  return {
    id: c.id,
    creatorUserId: c.creator_user_id,
    creatorCodeAtSettlement: c.creator_code_at_settlement,
    referredUserId: c.referred_user_id,
    referredUsername: c.referred_username,
    source,
    game: c.game,
    matchId: c.match_id,
    reference: c.reference,
    base,
    amount,
    commissionPct: Number(c.commission_pct) || undefined,
    bucket: 'available_cash',
    playThrough: 0,
    status: c.status === 'Blocked' ? 'Blocked' : 'Credited',
    reason: c.reason ?? undefined,
    label: c.label || creatorLedgerLabel(2),
    createdAt: Date.parse(c.created_at) || Date.now(),
    eventKey: c.event_key,
  };
}

function liveReferralView(r: LiveCreatorReferral): CreatorReferredPlayer {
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

function liveStatsView(portal: LiveCreatorPortal, feed: CreatorCommission[]): CreatorDashboardStats {
  return {
    totalReferredPlayers: portal.stats.total_referred_players,
    referredMatchesSettled: portal.stats.referred_matches_settled,
    totalCommissionEarned: portal.stats.total_commission_earned,
    availableCash: portal.stats.available_cash,
    totalPaidOut: portal.stats.total_paid_out,
    totalVolume: portal.stats.total_volume,
    blockedCount: portal.stats.blocked_count,
    feed,
  };
}

/**
 * Unified adaptive referral page. One single referral system per account:
 *  - Content Creator Partner: instant unlock, Complimentary Creator VIP, custom rate, Available Cash 0x play-through.
 *  - Standard VIP: instant unlock, standard rate, Play Credits (play-through required to withdraw).
 *  - Free tier: locked until 10 settled H2H OR 10 settled tournament entries, then Play Credits.
 */
export function ReferPage() {
  const { db, openWithdraw, openVip, toast, applyCreatorPartner, updateCreatorCode } = useApp();
  const backend = useBackend();
  const live = backend.ready && backend.signedIn;
  const now = Date.now();
  const plan = db.monetization;
  const progress = affiliateProgress(db);
  const demoState = referralTierForUser(db, db.profile.id);
  const livePartner = live ? backend.creatorPortal?.partner ?? null : null;
  const livePortal = live ? backend.creatorPortal : null;
  const liveVip = Boolean(livePortal?.vip_active ?? false);
  const liveH2h = Number(livePortal?.settled_h2h ?? progress.paidH2h) || 0;
  const liveTournaments = Number(livePortal?.settled_tournaments ?? progress.paidTournaments) || 0;

  const tier: ReferralTier = live
    ? livePartner?.status === 'active'
      ? 'creator_partner'
      : liveVip
        ? 'vip'
        : liveH2h >= 10 || liveTournaments >= 10
          ? 'free_unlocked'
          : 'free_locked'
    : demoState.tier;
  const isCreator = tier === 'creator_partner';
  const isVip = tier === 'vip' || isCreator;
  const unlocked = tier !== 'free_locked';

  const partner: CreatorPartner | null = live
    ? livePartner
      ? livePartnerView(livePartner)
      : null
    : demoState.partner;
  const payoutPct = isCreator
    ? live && livePartner
      ? Number(livePartner.payout_pct) > 0
        ? Number(livePartner.payout_pct)
        : 2
      : demoState.payoutPct
    : Number(plan.affiliateCommissionPct) || 0;
  const rateLabel = creatorRateBadgeLabel(payoutPct);
  const badge = policyBadge(tier, payoutPct);

  const liveCreatorFeed = livePortal ? livePortal.commissions.map(liveCommissionView) : [];
  const liveCreatorReferrals = livePortal ? livePortal.referrals.map(liveReferralView) : [];
  const stats: CreatorDashboardStats | null = isCreator
    ? live && livePortal && partner
      ? liveStatsView(livePortal, liveCreatorFeed.filter((c) => c.status === 'Credited'))
      : partner
        ? creatorDashboardStats(db, partner.userId)
        : null
    : null;
  const creatorReferrals: CreatorReferredPlayer[] = isCreator
    ? live
      ? liveCreatorReferrals
      : partner
        ? creatorReferredPlayers(db, partner.userId)
        : []
    : [];
  const creatorFeed: CreatorCommission[] = isCreator
    ? live
      ? liveCreatorFeed
      : partner
        ? [...creatorRecentCommissions(db, partner.userId), ...creatorBlockedCommissions(db, partner.userId)].sort(
            (a, b) => b.createdAt - a.createdAt,
          )
        : []
    : [];
  const stdStats = affiliateEarningsSummary(db, now);
  const stdLedger = [...stdStats.credited, ...stdStats.blocked].sort((a, b) => b.createdAt - a.createdAt);
  const stdFriends = db.affiliate.friends;
  const rosterCount = isCreator ? creatorReferrals.length : stdFriends.length;
  const stdLink = referralLink(db.affiliate.referralCode);
  const linkValue = isCreator && partner ? creatorLink(partner.code) : stdLink;
  const codeValue = isCreator && partner ? partner.code : db.affiliate.referralCode;
  const codeHistory: CreatorCodeHistoryEntry[] = isCreator && partner ? partner.codeHistory ?? [] : [];

  // Live creator code editor state.
  const [editing, setEditing] = useState(false);
  const [draftCode, setDraftCode] = useState('');
  const [redirectOld, setRedirectOld] = useState(true);
  const [editError, setEditError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [liveCheck, setLiveCheck] = useState<{ ok: boolean; available: boolean; normalized: string; error?: string } | null>(null);

  // Non-creator application form (kept compact inside the same unified page).
  const [applyOpen, setApplyOpen] = useState(false);
  const [appHandles, setAppHandles] = useState<CreatorSocialHandles>({ ...EMPTY_HANDLES });
  const [appLink, setAppLink] = useState('');
  const [appFollowers, setAppFollowers] = useState('');
  const [appCode, setAppCode] = useState('');
  const [appError, setAppError] = useState<string | null>(null);

  const demoCheck = validateCreatorCode(db, draftCode, { forCreatorUserId: partner?.userId });
  const editCheck =
    live && draftCode.trim()
      ? liveCheck ?? { ok: false, available: false, normalized: normalizeCreatorCode(draftCode), error: 'Checking availability…' }
      : demoCheck;
  const applyCheck = live
    ? { ok: /^[A-Z0-9_-]{3,20}$/.test(appCode), error: 'Use 3–20 uppercase letters, numbers, underscores or dashes.' }
    : validateCreatorCode(db, appCode, { forCreatorUserId: db.profile.id });

  const checkLiveDraft = (value: string) => {
    const normalized = normalizeCreatorCode(value);
    setDraftCode(normalized);
    setLiveCheck(null);
    if (!live || !normalized) return;
    window.setTimeout(() => {
      validateCreatorCodeLive(normalized)
        .then((result) => setLiveCheck(result))
        .catch((error: unknown) =>
          setLiveCheck({
            ok: false,
            available: false,
            normalized,
            error: error instanceof Error ? error.message : 'Could not check availability.',
          }),
        );
    }, 220);
  };

  const startEdit = () => {
    if (!partner) return;
    setDraftCode(partner.code);
    setRedirectOld(true);
    setEditError(null);
    setLiveCheck(null);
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
        toast(`Creator code updated to ${normalizeCreatorCode(draftCode)}. Referred players stay linked.`, 'success');
      }
      setEditing(false);
    } catch (error) {
      setEditError(error instanceof Error ? error.message : 'Could not update the creator code.');
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async () => {
    if (!unlocked) return;
    try {
      await navigator.clipboard.writeText(`https://${linkValue}`);
      setCopied(true);
      toast('Referral link copied to clipboard.', 'success');
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast('Clipboard is blocked. Select and copy the link manually.', 'warn');
    }
  };

  const submitApplication = async (event: React.FormEvent) => {
    event.preventDefault();
    setAppError(null);
    if (!applyCheck.ok) {
      setAppError(applyCheck.error ?? 'Choose an available creator code.');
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
        toast(result.message || 'Application submitted for Owner/Manager review.', 'success');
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
        toast('Creator Partner application submitted for Owner/Manager review.', 'success');
      }
      setApplyOpen(false);
    } catch (error) {
      setAppError(error instanceof Error ? error.message : 'Could not submit the application.');
    } finally {
      setBusy(false);
    }
  };

  const headline = isCreator
    ? `CREATE. CLIP. EARN ${rateLabel}% CASH ON EVERY SETTLED MATCH.`
    : tier === 'vip'
      ? `YOUR LINK IS UNLOCKED. EARN ${pctLabel(payoutPct)} IN PLAY CREDITS.`
      : tier === 'free_unlocked'
        ? `YOUR LINK IS UNLOCKED. EARN ${pctLabel(payoutPct)} IN PLAY CREDITS.`
        : 'UNLOCK YOUR REFERRAL LINK AT 10 SETTLED MATCHES.';

  const heroCopy = isCreator
    ? `Referred players are permanently bound to your creator_user_id. Every settled paid H2H or Tournament entry credits ${rateLabel}% straight into your Available Cash Balance with 0x play-through — spend it on entries or withdraw it 1:1 at any time.`
    : tier === 'vip'
      ? `Your VIP membership unlocks your referral link instantly. Every settled paid H2H or Tournament entry by a friend you referred credits ${pctLabel(payoutPct)} to Play Credits (Bonus Balance). Play Credits require play-through in paid matches before winnings can be withdrawn — they are never directly withdrawable as unplayed cash.`
      : tier === 'free_unlocked'
        ? `You unlocked your referral link with 10 settled matches. Every settled paid H2H or Tournament entry by a friend you referred credits ${pctLabel(payoutPct)} to Play Credits (Bonus Balance). Play Credits require play-through in paid matches before winnings can be withdrawn.`
        : `Complete at least 10 settled paid H2H matches OR 10 settled paid tournament entries to unlock your referral link and promo code. Until then, your link and code stay locked.`;

  return (
    <div className="page refer-page">
      <div className="container">
        <header className="refer-head">
          <div>
            <span className="eyebrow">
              <span className="live-dot" /> AFFILIATE // REFER &amp; EARN
            </span>
            <div className={`creator-banner-badge unified-tier-pill tier-${tier}`}>
              {isCreator ? <Crown size={15} /> : isVip ? <BadgeCheck size={15} /> : unlocked ? <ShieldCheck size={15} /> : <Lock size={15} />}
              <span>{badge}</span>
            </div>
            <h1>{headline}</h1>
            <p>{heroCopy}</p>
          </div>
          <div className="refer-head-actions">
            {isCreator ? (
              <>
                <button type="button" className="btn btn-primary btn-lg" onClick={openWithdraw}>
                  <Wallet size={16} /> Withdraw Cash
                </button>
                <Link to="/play" className="btn btn-ghost btn-lg">
                  <Swords size={16} /> Enter Match
                </Link>
              </>
            ) : isVip ? (
              <button type="button" className="btn btn-ghost btn-lg" onClick={openVip}>
                <Crown size={16} /> {db.membership.plan || plan.tierName} active
              </button>
            ) : (
              <button type="button" className="btn btn-primary btn-lg" onClick={() => setApplyOpen(true)}>
                <Sparkles size={16} /> Apply for Creator Partner
              </button>
            )}
          </div>
        </header>

        {/* ---------------- Free-tier 10/10 progress banner ---------------- */}
        {tier === 'free_locked' && (
          <section className="glass-panel unified-progress-banner">
            <div className="unified-progress-head">
              <div>
                <span className="eyebrow">
                  <Lock size={12} /> FREE-TIER UNLOCK GATE
                </span>
                <h2>Your referral link is locked until you reach 10 / 10</h2>
                <p>
                  Finish either milestone below. Free-entry tournaments and incomplete matches never count.
                  Once either bar reaches 10 / 10, your link unlocks and rewards credit to Play Credits
                  (play-through required to withdraw).
                </p>
              </div>
              <span className="refer-lock-pill closed">
                <Lock size={14} /> LOCKED
              </span>
            </div>
            <div className="refer-progress-list">
              <div className={`refer-progress-row ${liveH2h >= 10 ? 'done' : ''}`}>
                <div className="refer-progress-top">
                  <span className="refer-progress-name">
                    <Swords size={15} /> Settled H2H Matches: <strong>{Math.min(10, liveH2h)} / 10</strong>
                  </span>
                  <span className="refer-progress-pct">{Math.min(100, Math.round((liveH2h / 10) * 100))}%</span>
                </div>
                <ProgressBar value={Math.min(100, (liveH2h / 10) * 100)} tone="cyan" height={9} glow />
              </div>
              <div className="refer-progress-or" aria-hidden="true">
                <span>OR</span>
              </div>
              <div className={`refer-progress-row ${liveTournaments >= 10 ? 'done' : ''}`}>
                <div className="refer-progress-top">
                  <span className="refer-progress-name">
                    <Trophy size={15} /> Settled Tournament Entries: <strong>{Math.min(10, liveTournaments)} / 10</strong>
                  </span>
                  <span className="refer-progress-pct">{Math.min(100, Math.round((liveTournaments / 10) * 100))}%</span>
                </div>
                <ProgressBar value={Math.min(100, (liveTournaments / 10) * 100)} tone="emerald" height={9} glow />
              </div>
            </div>
            <div className="creator-quick-actions unified-quick-actions">
              <Link to="/play" className="btn btn-primary btn-sm">
                <Swords size={15} /> ENTER H2H MATCH
              </Link>
              <Link to="/tournaments" className="btn btn-ghost btn-sm">
                <Trophy size={15} /> BROWSE TOURNAMENTS
              </Link>
            </div>
          </section>
        )}

        {/* ---------------- Unified link / code bar ---------------- */}
        <section className={`creator-link-card unified-link-card ${unlocked ? 'open' : 'locked'}`}>
          <div className="creator-link-copy">
            <span className="eyebrow">
              <Link2 size={12} /> {isCreator ? 'YOUR CUSTOM PARTNER LINK & PROMO CODE' : progress.vipInstant || isVip ? 'YOUR REFERRAL LINK & PROMO CODE' : 'YOUR STANDARD REFERRAL LINK & PROMO CODE'}
            </span>
            <div className="creator-link-row">
              {unlocked ? <Link2 size={16} /> : <Lock size={16} />}
              <code className="creator-link-value">
                {unlocked ? linkValue : 'Locked · reach 10 / 10 H2H matches or 10 / 10 tournament entries'}
              </code>
            </div>
            <em>
              {isCreator ? (
                <>
                  Referred players stay permanently bound to <b>creator_user_id: {partner?.userId ?? db.profile.id}</b> — changing your code never breaks existing referrals or historical payouts.
                </>
              ) : tier === 'free_locked' ? (
                <>Your referral code stays hidden until either milestone reaches 10 / 10. Progress is saved automatically.</>
              ) : (
                <>Rewards credit to <b>Play Credits (Bonus Balance)</b> · play-through in paid matches required before winnings can be withdrawn.</>
              )}
            </em>
          </div>
          <div className="creator-link-actions">
            {unlocked ? (
              <>
                <button type="button" className="btn btn-primary btn-sm" onClick={copyLink}>
                  {copied ? <CheckCircle2 size={15} /> : <Copy size={15} />} {copied ? 'Copied' : 'Copy Link'}
                </button>
                <CopyButton value={codeValue} label={`Code · ${codeValue}`} compact={false} />
                {isCreator && !editing && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={startEdit}>
                    <Edit3 size={15} /> Edit Code
                  </button>
                )}
              </>
            ) : (
              <span className="refer-link-locked-tag">
                <Lock size={13} /> Code {codeValue.replace(/.(?=.{3})/g, '•')}
              </span>
            )}
          </div>
        </section>

        {isCreator && editing && (
          <form className="creator-edit-code glass-panel" onSubmit={saveCode}>
            <div className="creator-edit-head">
              <div>
                <span className="eyebrow">EDIT CUSTOM AFFILIATE CODE</span>
                <strong>Changing your code never changes creator_user_id attribution.</strong>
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
                    onChange={(event) => (live ? checkLiveDraft(event.target.value) : setDraftCode(normalizeCreatorCode(event.target.value)))}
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
              </label>
              <div className="creator-edit-rules">
                <label className="creator-check">
                  <input type="checkbox" checked={redirectOld} onChange={(event) => setRedirectOld(event.target.checked)} />
                  <span>
                    Redirect old code <b>{partner?.code}</b> to <b>{editCheck.ok ? editCheck.normalized : 'new code'}</b>
                    <em>Unchecked: old code is retired and released for reuse.</em>
                  </span>
                </label>
              </div>
            </div>
            {editError && (
              <p className="creator-form-error">
                <XCircle size={13} /> {editError}
              </p>
            )}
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

        {/* ---------------- 4-stat KPI strip ---------------- */}
        <div className="creator-kpi-grid unified-kpi-grid">
          {isCreator && stats ? (
            <>
              <article className="creator-kpi">
                <span>
                  <Users size={14} /> REFERRED PLAYERS
                </span>
                <strong>{stats.totalReferredPlayers}</strong>
                <em>Bound permanently to creator_user_id</em>
              </article>
              <article className="creator-kpi">
                <span>
                  <Swords size={14} /> SETTLED REFERRED MATCHES
                </span>
                <strong>{stats.referredMatchesSettled}</strong>
                <em>Paid H2H + Tournament entries</em>
              </article>
              <article className="creator-kpi highlight">
                <span>
                  <Sparkles size={14} /> TOTAL CASH EARNED · {rateLabel}% PER MATCH
                </span>
                <strong className="gold">{money(stats.totalCommissionEarned)}</strong>
                <em>On {money(stats.totalVolume)} referred entry volume</em>
              </article>
              <article className="creator-kpi">
                <span>
                  <Wallet size={14} /> AVAILABLE CASH BALANCE
                </span>
                <strong className="emerald">{money(stats.availableCash)}</strong>
                <em>0x play-through · entries OR instant 1:1 withdrawal</em>
              </article>
            </>
          ) : (
            <>
              <article className="creator-kpi">
                <span>
                  <Users size={14} /> REFERRED PLAYERS
                </span>
                <strong>{stdFriends.length}</strong>
                <em>Friends permanently linked to your code</em>
              </article>
              <article className="creator-kpi">
                <span>
                  <Swords size={14} /> SETTLED REFERRED MATCHES
                </span>
                <strong>{stdStats.credited.length}</strong>
                <em>Paid H2H + Tournament entries</em>
              </article>
              <article className="creator-kpi highlight">
                <span>
                  <Sparkles size={14} /> TOTAL COMMISSION EARNED
                </span>
                <strong className="gold">{money(stdStats.allTime)}</strong>
                <em>
                  {tier === 'free_locked' ? 'Unlocks at 10 / 10 settled matches' : `${pctLabel(payoutPct)} standard referral rate`}
                </em>
              </article>
              <article className="creator-kpi">
                <span>
                  <Coins size={14} /> PLAY CREDITS REWARD BALANCE
                </span>
                <strong className="emerald">{money(unlocked ? db.wallet.playCredits : 0)}</strong>
                <em>
                  {unlocked ? 'Play-through in paid matches required to withdraw' : 'Locked until 10 / 10 milestone'}
                </em>
              </article>
            </>
          )}
        </div>

        <div className="creator-lower-grid unified-lower-grid">
          {/* ---------------- Recent commission feed ---------------- */}
          <div className="creator-feed-card glass-panel">
            <div className="creator-card-head">
              <div>
                <span className="eyebrow">
                  <Radio size={12} /> RECENT COMMISSION FEED // AUTOMATIC SETTLEMENT CREDITS
                </span>
                <h4>
                  {isCreator
                    ? creatorLedgerLabel(payoutPct)
                    : unlocked
                      ? `Affiliate ${pctLabel(payoutPct)} Commission · Play Credits (Play-Through Required)`
                      : 'Commission feed unlocks at 10 / 10'}
                </h4>
              </div>
              <span className="ledger-count">
                <Clock size={12} /> {isCreator ? creatorFeed.length : stdLedger.length} events
              </span>
            </div>
            {isCreator ? (
              <div className="creator-feed-table">
                <div className="creator-feed-row creator-feed-head">
                  <span>GAME</span>
                  <span>MATCH ID</span>
                  <span>ENTRY AMOUNT</span>
                  <span>+{rateLabel}% AVAILABLE CASH</span>
                  <span>TIMESTAMP</span>
                </div>
                {creatorFeed.slice(0, 12).map((item) => (
                  <div className={`creator-feed-row ${item.status === 'Blocked' ? 'is-blocked' : ''}`} key={item.id}>
                    <span className="creator-feed-game">
                      <strong>{item.game || 'VANTA Match'}</strong>
                      <em>
                        {item.source === 'h2h' ? 'H2H' : 'Tournament'} · {item.referredUsername}
                        {item.status === 'Blocked' ? ' · BLOCKED' : ''}
                      </em>
                    </span>
                    <code className="creator-feed-match">{item.matchId}</code>
                    <span>{money(item.base)}</span>
                    <strong className="creator-feed-credit">
                      {item.status === 'Blocked' ? money(0) : `+${money(item.amount)}`}
                    </strong>
                    <span className="creator-feed-time" title={formatDateTime(item.createdAt)}>
                      {relativeTime(item.createdAt)}
                    </span>
                  </div>
                ))}
                {creatorFeed.length === 0 && (
                  <div className="creator-feed-empty">
                    <Gift size={20} />
                    <span>
                      No commission activity yet. When a referred player&apos;s paid H2H or Tournament entry settles, your{' '}
                      {rateLabel}% cash commission appears here and lands in Available Cash automatically.
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <div className="creator-feed-table">
                <div className="creator-feed-row creator-feed-head">
                  <span>FRIEND / EVENT</span>
                  <span>REFERENCE</span>
                  <span>BASE</span>
                  <span>+{pctLabel(payoutPct)} PLAY CREDITS</span>
                  <span>TIMESTAMP</span>
                </div>
                {stdLedger.slice(0, 12).map((item) => (
                  <div className={`creator-feed-row ${item.status === 'Blocked' ? 'is-blocked' : ''}`} key={item.id}>
                    <span className="creator-feed-game">
                      <strong>{item.friendName}</strong>
                      <em>
                        {item.source === 'h2h' ? 'Paid H2H' : 'Paid Tournament'}
                        {item.status === 'Blocked' ? ' · BLOCKED' : ''}
                      </em>
                    </span>
                    <code className="creator-feed-match">{item.reference}</code>
                    <span>{money(item.base)}</span>
                    <strong className="creator-feed-credit">
                      {item.status === 'Blocked' ? money(0) : `+${money(item.amount)}`}
                    </strong>
                    <span className="creator-feed-time" title={formatDateTime(item.createdAt)}>
                      {relativeTime(item.createdAt)}
                    </span>
                  </div>
                ))}
                {stdLedger.length === 0 && (
                  <div className="creator-feed-empty">
                    <Gift size={20} />
                    <span>
                      {unlocked
                        ? 'No commission activity yet. It appears here automatically when a referred friend finishes a paid match or paid tournament.'
                        : 'Unlock your referral link first at 10 / 10 H2H matches or 10 / 10 tournament entries.'}
                    </span>
                  </div>
                )}
              </div>
            )}
            <div className="creator-feed-foot">
              <span>
                <ShieldCheck size={13} /> Credited automatically at settlement · never on cancelled, refunded or overturned lobbies.
              </span>
            </div>
          </div>

          {/* ---------------- Tier rules / status ---------------- */}
          <aside className="glass-panel unified-tier-rules">
            <span className="eyebrow">
              <ShieldCheck size={12} /> YOUR ACTIVE REFERRAL TIER
            </span>
            <h4>
              {isCreator
                ? 'Creator Partner · Instant unlock'
                : tier === 'vip'
                  ? `${plan.tierName} · Instant unlock`
                  : tier === 'free_unlocked'
                    ? 'Free tier · Unlocked at 10 / 10'
                    : 'Free tier · Locked'}
            </h4>
            <ul className="refer-rule-list">
              <li>
                <Lock size={14} />
                <span>
                  <strong>Unlock requirement:</strong>{' '}
                  {isCreator
                    ? 'Instant · 0 matches required · Complimentary Creator VIP ($0.00).'
                    : tier === 'vip'
                      ? 'Instant · 0 matches required · active VIP subscription.'
                      : liveH2h >= 10 || liveTournaments >= 10
                        ? 'Unlocked · 10 settled H2H matches or 10 settled tournament entries reached.'
                        : `${Math.min(10, liveH2h)} / 10 H2H matches OR ${Math.min(10, liveTournaments)} / 10 tournament entries.`}
                </span>
              </li>
              <li>
                <Wallet size={14} />
                <span>
                  <strong>Payout &amp; play-through:</strong>{' '}
                  {isCreator ? (
                    <>
                      {rateLabel}% of each referred player&apos;s paid entry, credited to <b>Available Cash Balance</b> with{' '}
                      <b>0x play-through</b> (usable for entries OR instant 1:1 withdrawal).
                    </>
                  ) : (
                    <>
                      {pctLabel(payoutPct)} of each referred player&apos;s paid entry, credited to{' '}
                      <b>Play Credits (Bonus Balance)</b>. Play-through in paid matches is required before winnings can be
                      withdrawn — never directly withdrawable as unplayed cash.
                    </>
                  )}
                </span>
              </li>
              <li>
                <BadgeCheck size={14} />
                <span>
                  <strong>VIP status:</strong>{' '}
                  {isCreator
                    ? `${CREATOR_COMPLIMENTARY_VIP_PLAN} · $0.00 subscription charge · free monthly VIP withdrawal perk.`
                    : isVip
                      ? `${db.membership.plan || plan.tierName} active.`
                      : `Standard account · upgrade to ${plan.tierName} for instant unlock.`}
                </span>
              </li>
              <li>
                <History size={14} />
                <span>
                  <strong>Funding:</strong> Creator Partner rates (0.5%–10.0%) are paid strictly out of VANTA&apos;s 10% platform fee; standard free-account and VIP referral rules stay separate.
                </span>
              </li>
            </ul>
          </aside>
        </div>

        {/* ---------------- Referred players roster ---------------- */}
        <section className="glass-panel refer-friends unified-roster">
          <div className="refer-section-head">
            <div>
              <span className="eyebrow">
                <Users size={12} /> REFERRED PLAYERS ROSTER // PERMANENT ATTRIBUTION
              </span>
              <h2>Your referred players</h2>
              <p>
                {isCreator
                  ? `Each player below stays permanently bound to creator_user_id ${partner?.userId ?? ''}. Changing your promo code or payout rate never breaks existing referrals or historical payouts.`
                  : unlocked
                    ? 'Each friend who joins with your link is listed here. Rewards credit to Play Credits when their paid match settles.'
                    : 'Your roster appears after your link unlocks at 10 settled H2H matches or 10 settled tournament entries.'}
              </p>
            </div>
            <span className="ledger-count">
              <Users size={13} /> {rosterCount} referred
            </span>
          </div>

          {rosterCount === 0 ? (
            <div className="refer-empty">
              <Users size={20} />{' '}
              {unlocked ? 'No referred players yet. Share your unlocked link to start earning.' : 'Your referral link is still locked at 10 / 10.'}
            </div>
          ) : (
            <div className={`refer-friends-grid${rosterCount >= 4 ? ' is-row' : ''}`}>
              {isCreator
                ? creatorReferrals.map((ref) => (
                    <article key={ref.id} className="refer-friend-card">
                      <div className="refer-friend-top">
                        <span className="refer-friend-avatar" aria-hidden="true">
                          {ref.username.slice(0, 1)}
                        </span>
                        <div>
                          <strong>{ref.username}</strong>
                          <span>
                            <UserPlus size={12} /> Joined {formatDate(ref.joinedAt)} · code {ref.codeAtSignup}
                          </span>
                        </div>
                      </div>
                      <div className="refer-friend-earnings">
                        <div>
                          <span>PAID H2H</span>
                          <strong>{ref.paidH2h}</strong>
                        </div>
                        <div>
                          <span>PAID TOURNAMENTS</span>
                          <strong>{ref.paidTournaments}</strong>
                        </div>
                        <div>
                          <span>COMMISSION EARNED</span>
                          <strong className="gold">{money(ref.commissionEarned)}</strong>
                        </div>
                      </div>
                      <div className="refer-friend-rules">
                        <span>
                          <Link2 size={13} /> Bound to creator_user_id {ref.creatorUserId}
                        </span>
                        {(ref.ipFlagged || ref.deviceFlagged || ref.selfReferralFlagged) && (
                          <span className="blocked">
                            <Ban size={13} /> Flagged · commissions blocked
                          </span>
                        )}
                      </div>
                    </article>
                  ))
                : stdFriends.map((friend) => (
                    <article key={friend.id} className="refer-friend-card">
                      <div className="refer-friend-top">
                        <span className="refer-friend-avatar" aria-hidden="true">
                          {friend.username.slice(0, 1)}
                        </span>
                        <div>
                          <strong>{friend.username}</strong>
                          <span>
                            <UserPlus size={12} /> Joined {formatDate(friend.joinedAt)} · {friend.paidH2h} paid H2H · {friend.paidTournaments} paid tournament
                            {friend.paidTournaments === 1 ? '' : 's'}
                          </span>
                        </div>
                      </div>
                      <div className="refer-friend-earnings">
                        <div>
                          <span>ALL-TIME EARNINGS</span>
                          <strong className="gold">{money(friend.commissionEarned)}</strong>
                        </div>
                        <div>
                          <span>PAID H2H</span>
                          <strong>{friend.paidH2h}</strong>
                        </div>
                        <div>
                          <span>PAID TOURNAMENTS</span>
                          <strong>{friend.paidTournaments}</strong>
                        </div>
                      </div>
                      <div className="refer-friend-rules">
                        <span>
                          <Coins size={13} /> Rewards credit to Play Credits (play-through required)
                        </span>
                        {friend.ipFlagged && (
                          <span className="blocked">
                            <Ban size={13} /> Same IP / device · commissions blocked
                          </span>
                        )}
                      </div>
                    </article>
                  ))}
            </div>
          )}
        </section>

        {/* ---------------- Code history bar ---------------- */}
        <section className="glass-panel unified-code-history">
          <div className="creator-card-head">
            <div>
              <span className="eyebrow">
                <History size={12} /> CODE HISTORY
              </span>
              <h4>{isCreator ? `Current code · ${partner?.code ?? '—'}` : `Current code · ${db.affiliate.referralCode}`}</h4>
            </div>
            <span className="ledger-count">{codeHistory.length} previous codes</span>
          </div>
          {isCreator && codeHistory.length > 0 ? (
            <div className="unified-code-history-list">
              {codeHistory.map((entry, index) => (
                <div key={`${entry.code}-${entry.retiredAt}-${index}`} className="unified-code-history-row">
                  <code>{entry.code}</code>
                  <span>
                    {entry.redirectedTo ? (
                      <>
                        Redirected <code>{entry.redirectedTo}</code>
                      </>
                    ) : (
                      'Retired & released'
                    )}
                  </span>
                  <em>
                    {formatDateTime(entry.retiredAt)} · {entry.changedBy} · {entry.reason}
                  </em>
                </div>
              ))}
            </div>
          ) : (
            <p className="pi-muted unified-code-history-empty">
              {isCreator
                ? 'No previous codes. Your first custom code is still active.'
                : 'Standard referral codes are permanent and separate from Creator Partner promo codes.'}
            </p>
          )}
        </section>

        {/* ---------------- Anti-fraud notice ---------------- */}
        <section className="glass-panel unified-antifraud">
          <ShieldAlert size={16} />
          <div>
            <strong>Anti-fraud notice</strong>
            <span>
              Self-referrals, same-IP signups, shared-device fingerprints, free-entry tournaments and overturned or
              cheater-forfeited matches never earn commission. Blocked attempts are logged and pay $0.
            </span>
          </div>
          {!isCreator && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setApplyOpen(true)}>
              <Sparkles size={14} /> Apply for Creator Partner
            </button>
          )}
        </section>
      </div>

      {/* ---------------- Compact Creator Partner application modal ---------------- */}
      {applyOpen && (
        <div className="modal-backdrop" role="presentation" onClick={() => setApplyOpen(false)}>
          <form className="creator-modal unified-apply-modal" onClick={(event) => event.stopPropagation()} onSubmit={submitApplication}>
            <div className="creator-modal-head">
              <div>
                <span className="eyebrow">CREATOR PARTNER APPLICATION</span>
                <h3>Apply for the Creator Partner program</h3>
                <p>Owner/Manager review approves your custom code, Complimentary Creator VIP and agreed payout rate.</p>
              </div>
              <button type="button" className="creator-icon-btn" onClick={() => setApplyOpen(false)} aria-label="Close application">
                <X size={16} />
              </button>
            </div>
            <div className="creator-modal-body">
              <div className="creator-handles-grid">
                {(['twitch', 'youtube', 'tiktok', 'kick'] as const).map((key) => (
                  <label key={key} className="creator-field">
                    <span>{key.toUpperCase()}</span>
                    <input
                      value={appHandles[key]}
                      onChange={(event) => setAppHandles((prev) => ({ ...prev, [key]: event.target.value }))}
                      placeholder={`@your${key}handle`}
                      maxLength={60}
                    />
                  </label>
                ))}
              </div>
              <div className="creator-modal-grid">
                <label className="creator-field">
                  <span>PRIMARY CHANNEL / CONTENT LINK</span>
                  <input value={appLink} onChange={(event) => setAppLink(event.target.value)} placeholder="twitch.tv/yourchannel" maxLength={160} />
                </label>
                <label className="creator-field">
                  <span>FOLLOWER COUNT</span>
                  <input type="number" min={0} step={1} value={appFollowers} onChange={(event) => setAppFollowers(event.target.value)} placeholder="e.g. 25000" />
                </label>
              </div>
              <label className="creator-field">
                <span>REQUESTED CUSTOM AFFILIATE CODE</span>
                <div className="creator-code-input">
                  <span>vanta.gg/c/</span>
                  <input value={appCode} onChange={(event) => setAppCode(normalizeCreatorCode(event.target.value))} placeholder="CREATORNAME" maxLength={20} />
                </div>
                <em className={appCode ? (applyCheck.ok ? 'ok' : 'bad') : ''}>
                  {!appCode ? (
                    'Uppercase letters, numbers, underscores or dashes · 3–20 characters.'
                  ) : applyCheck.ok ? (
                    <>
                      <CheckCircle2 size={12} /> Available · {creatorLink(appCode)}
                    </>
                  ) : (
                    <>
                      <XCircle size={12} /> {applyCheck.error}
                    </>
                  )}
                </em>
              </label>
              {appError && (
                <p className="creator-form-error">
                  <XCircle size={13} /> {appError}
                </p>
              )}
            </div>
            <div className="creator-modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setApplyOpen(false)}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy || !applyCheck.ok}>
                <Sparkles size={15} /> {busy ? 'Submitting…' : 'Submit application for review'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
