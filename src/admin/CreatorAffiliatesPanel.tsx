import { useCallback, useEffect, useState } from 'react';
import {
  BadgeCheck,
  CheckCircle2,
  Clock,
  Edit3,
  ExternalLink,
  History,
  PauseCircle,
  PlayCircle,
  ShieldAlert,
  Sparkles,
  UserPlus,
  Users,
  Wallet,
  X,
  XCircle,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import type {
  CreatorApplicationStatus,
  CreatorPartner,
  CreatorPartnerApplication,
  CreatorSocialHandles,
  StaffRole,
} from '../types';
import {
  fetchStaffCreatorAffiliates,
  staffReviewCreatorApplicationLive,
  staffSetCreatorPartnerStatusLive,
  staffUpsertCreatorPartnerLive,
  staffValidateCreatorCodeLive,
  type LiveCreatorApplication,
  type LiveCreatorCodeCheck,
  type LiveCreatorPartner,
  type LiveStaffCreatorAffiliates,
} from '../lib/backend';
import { can } from '../lib/rbac';
import {
  CREATOR_PARTNER_BADGE,
  type CreatorAccountOption,
  type CreatorAffiliateStaffRow,
  creatorAccountOptions,
  creatorAffiliateStaffRows,
  creatorCodeHistoryForStaff,
  creatorDashboardStats,
  creatorLink,
  normalizeCreatorCode,
  validateCreatorCode,
  creatorBlockedCommissions,
  creatorReferredPlayers,
} from '../lib/creatorProgram';
import { formatDateTime, money } from '../lib/format';
import { EmptyState, Panel, ReasonDialog, StatCard, StatusPill } from './AdminUi';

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

function liveHistoryFor(data: LiveStaffCreatorAffiliates | null, userId: string) {
  return (data?.code_history ?? [])
    .filter((row) => row.creator_user_id === userId)
    .map((row) => ({
      oldCode: row.old_code,
      newCode: row.redirect_to ?? '(released)',
      timestamp: Date.parse(row.changed_at) || 0,
      changedBy: row.changed_by || 'system',
      reason: row.reason || 'Creator code update',
      redirectTo: row.redirect_to ?? null,
    }));
}

type CreatorDialog =
  | { kind: 'approve'; app: CreatorPartnerApplication; code: string; reason: string; error: string }
  | { kind: 'reject'; app: CreatorPartnerApplication; reason: string; error: string }
  | {
      kind: 'edit';
      partner: CreatorPartner;
      code: string;
      redirectOld: boolean;
      reason: string;
      error: string;
    }
  | { kind: 'promote'; userId: string; code: string; reason: string; error: string }
  | null;

export function CreatorAffiliatesPanel({ role }: { role?: StaffRole } = {}) {
  const {
    db,
    allowed,
    toast,
    reviewCreatorApplication,
    upsertCreatorPartner,
    setCreatorPartnerStatus,
  } = useApp();
  const backend = useBackend();
  const live = backend.ready && backend.signedIn;
  const canManage = role ? can(role, 'payouts.review') : allowed('payouts.review');
  const [dialog, setDialog] = useState<CreatorDialog>(null);
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const [statusTarget, setStatusTarget] = useState<{ partner: CreatorPartner; next: 'active' | 'paused' } | null>(null);
  const [filter, setFilter] = useState<'pending' | 'partners' | 'all'>('all');
  const [liveData, setLiveData] = useState<LiveStaffCreatorAffiliates | null>(null);
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [liveDialogCheck, setLiveDialogCheck] = useState<{ key: string; check: LiveCreatorCodeCheck } | null>(null);
  const reloadLive = useCallback(() => setReloadTick((tick) => tick + 1), []);

  useEffect(() => {
    if (!live || !canManage) return undefined;
    let active = true;
    setLiveLoading(true);
    fetchStaffCreatorAffiliates()
      .then((data) => {
        if (!active) return;
        setLiveData(data);
        setLiveError(null);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setLiveError(error instanceof Error ? error.message : 'Could not load live Creator Affiliates.');
      })
      .finally(() => {
        if (active) setLiveLoading(false);
      });
    return () => {
      active = false;
    };
  }, [live, canManage, reloadTick]);

  const program = db.creatorProgram;
  const applications = live
    ? (liveData?.applications ?? []).map(liveApplicationToView)
    : [...(program?.applications ?? [])].sort((a, b) => b.submittedAt - a.submittedAt);
  const pendingApps = applications.filter((item) => item.status === 'Pending');
  const rows: CreatorAffiliateStaffRow[] = live
    ? (liveData?.partners ?? []).map((partner) => ({
        partner: livePartnerToView(partner),
        referredPlayers: Number(partner.referred_players) || 0,
        totalVolume: Number(partner.total_volume) || 0,
        commissionEarned: Number(partner.commission_earned) || 0,
        totalPaidOut: Number(partner.total_paid_out) || 0,
        blockedCount: Number(partner.blocked_count) || 0,
      }))
    : creatorAffiliateStaffRows(db);
  const accountOptions: CreatorAccountOption[] = live
    ? (liveData?.account_options ?? []).map((account) => ({
        userId: account.user_id,
        username: account.username,
        isCreator: Boolean(account.is_creator),
        code: account.code ?? undefined,
      }))
    : creatorAccountOptions(db);
  const historyForPartner = (partner: CreatorPartner) =>
    live ? liveHistoryFor(liveData, partner.userId) : creatorCodeHistoryForStaff(db, partner);
  const totalVolume = rows.reduce((sum, row) => sum + row.totalVolume, 0);
  const totalCommission = rows.reduce((sum, row) => sum + row.commissionEarned, 0);
  const activeCount = rows.filter((row) => row.partner.status === 'active').length;
  const pausedCount = rows.filter((row) => row.partner.status === 'paused').length;

  const openPromote = () => {
    const first = accountOptions.find((item) => !item.isCreator) ?? accountOptions[0];
    setDialog({ kind: 'promote', userId: first?.userId ?? '', code: '', reason: '', error: '' });
  };

  const checkCode = dialog && dialog.kind !== 'reject' ? dialog.code : '';
  const checkFor =
    dialog?.kind === 'approve'
      ? dialog.app.applicantUserId
      : dialog?.kind === 'edit'
        ? dialog.partner.userId
        : dialog?.kind === 'promote'
          ? dialog.userId || null
          : null;
  const checkAppId = dialog?.kind === 'approve' ? dialog.app.id : null;
  const checkAllow = dialog?.kind === 'edit';
  const checkKey = `${checkCode}|${checkFor ?? ''}|${checkAppId ?? ''}|${checkAllow ? '1' : '0'}`;

  useEffect(() => {
    if (!live || !checkCode.trim()) {
      setLiveDialogCheck(null);
      return undefined;
    }
    setLiveDialogCheck(null);
    let active = true;
    const timer = window.setTimeout(() => {
      staffValidateCreatorCodeLive(checkCode, checkFor, checkAppId, checkAllow)
        .then((check) => {
          if (active) setLiveDialogCheck({ key: checkKey, check });
        })
        .catch((error: unknown) => {
          if (active) {
            setLiveDialogCheck({
              key: checkKey,
              check: {
                ok: false,
                available: false,
                normalized: checkCode.toUpperCase(),
                error: error instanceof Error ? error.message : 'Could not check availability.',
              },
            });
          }
        });
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, checkKey]);

  const pendingCheck: LiveCreatorCodeCheck = {
    ok: false,
    available: false,
    normalized: checkCode.toUpperCase(),
    error: checkCode.trim() ? 'Checking availability…' : 'Enter a creator code.',
  };
  const liveCheck = liveDialogCheck?.key === checkKey ? liveDialogCheck.check : null;
  const approveCheck = dialog?.kind === 'approve'
    ? live
      ? (liveCheck ?? pendingCheck)
      : validateCreatorCode(db, dialog.code, {
          forCreatorUserId: dialog.app.applicantUserId,
          applicationId: dialog.app.id,
        })
    : null;
  const editCheck = dialog?.kind === 'edit'
    ? live
      ? (liveCheck ?? pendingCheck)
      : validateCreatorCode(db, dialog.code, {
          forCreatorUserId: dialog.partner.userId,
          allowUnchanged: true,
        })
    : null;
  const promoteCheck = dialog?.kind === 'promote'
    ? live
      ? (liveCheck ?? pendingCheck)
      : validateCreatorCode(db, dialog.code, { forCreatorUserId: dialog.userId || undefined })
    : null;

  const submitDialog = async () => {
    if (!dialog) return;
    const reason = dialog.reason.trim();
    if (reason.length < 4) {
      setDialog({ ...dialog, error: 'Add a short reason (4+ characters). It is saved in the audit log.' });
      return;
    }
    try {
      if (live) {
        if (dialog.kind === 'approve') {
          if (!approveCheck?.ok) {
            setDialog({ ...dialog, error: approveCheck?.error ?? 'Choose an available creator code.' });
            return;
          }
          const result = await staffReviewCreatorApplicationLive(dialog.app.id, 'Approved', dialog.code, reason);
          toast(
            `@${dialog.app.username} approved as Creator Partner · code ${result.assigned_code ?? dialog.code}.`,
            'success',
          );
          reloadLive();
        } else if (dialog.kind === 'reject') {
          await staffReviewCreatorApplicationLive(dialog.app.id, 'Rejected', null, reason);
          toast(`Rejected @${dialog.app.username}'s Creator Partner application.`, 'success');
          reloadLive();
        } else if (dialog.kind === 'edit') {
          if (!editCheck?.ok) {
            setDialog({ ...dialog, error: editCheck?.error ?? 'Choose an available creator code.' });
            return;
          }
          const result = await staffUpsertCreatorPartnerLive(
            dialog.partner.userId,
            dialog.code,
            reason,
            dialog.redirectOld,
          );
          toast(
            result.unchanged
              ? `@${dialog.partner.username} keeps code ${dialog.partner.code}.`
              : `@${dialog.partner.username} creator code updated from ${result.old_code ?? dialog.partner.code} to ${result.new_code ?? dialog.code}.`,
            'success',
          );
          reloadLive();
        } else {
          if (!dialog.userId) {
            setDialog({ ...dialog, error: 'Choose an account to promote.' });
            return;
          }
          if (!promoteCheck?.ok) {
            setDialog({ ...dialog, error: promoteCheck?.error ?? 'Choose an available creator code.' });
            return;
          }
          const account = accountOptions.find((item) => item.userId === dialog.userId);
          await staffUpsertCreatorPartnerLive(dialog.userId, dialog.code, reason, true);
          toast(`Promoted @${account?.username ?? 'account'} to Creator Partner with code ${dialog.code}.`, 'success');
          reloadLive();
        }
        setDialog(null);
        return;
      }

      if (dialog.kind === 'approve') {
        if (!approveCheck?.ok) {
          setDialog({ ...dialog, error: approveCheck?.error ?? 'Choose an available creator code.' });
          return;
        }
        const result = reviewCreatorApplication(dialog.app.id, 'Approved', {
          code: dialog.code,
          reason,
        });
        if (!result.ok) {
          setDialog({ ...dialog, error: result.error ?? 'Could not approve the application.' });
          return;
        }
        setDialog(null);
        return;
      }
      if (dialog.kind === 'reject') {
        const result = reviewCreatorApplication(dialog.app.id, 'Rejected', { reason });
        if (!result.ok) {
          setDialog({ ...dialog, error: result.error ?? 'Could not reject the application.' });
          return;
        }
        setDialog(null);
        return;
      }
      if (dialog.kind === 'edit') {
        if (!editCheck?.ok) {
          setDialog({ ...dialog, error: editCheck?.error ?? 'Choose an available creator code.' });
          return;
        }
        const result = upsertCreatorPartner(
          {
            userId: dialog.partner.userId,
            username: dialog.partner.username,
            code: dialog.code,
            redirectOldCode: dialog.redirectOld,
          },
          reason,
        );
        if (!result.ok) {
          setDialog({ ...dialog, error: result.error ?? 'Could not update the creator code.' });
          return;
        }
        setDialog(null);
        return;
      }
      if (dialog.kind === 'promote') {
        if (!dialog.userId) {
          setDialog({ ...dialog, error: 'Choose an account to promote.' });
          return;
        }
        if (!promoteCheck?.ok) {
          setDialog({ ...dialog, error: promoteCheck?.error ?? 'Choose an available creator code.' });
          return;
        }
        const account = accountOptions.find((item) => item.userId === dialog.userId);
        const result = upsertCreatorPartner(
          { userId: dialog.userId, username: account?.username, code: dialog.code },
          reason,
        );
        if (!result.ok) {
          setDialog({ ...dialog, error: result.error ?? 'Could not promote the account.' });
          return;
        }
        setDialog(null);
      }
    } catch (error) {
      setDialog({ ...dialog, error: error instanceof Error ? error.message : 'Creator Affiliate action failed. Try again.' });
    }
  };

  return (
    <div className="creator-admin">
      <Panel
        eyebrow="CREATOR AFFILIATES // CONTENT CREATOR PARTNER PROGRAM"
        title="Creator Affiliates"
        subtitle="Owner / Manager management for creator applications, custom affiliate codes, Active/Paused status, code history and total volume. Standard player referral rules are unchanged."
        actions={
          canManage ? (
            <button type="button" className="btn btn-primary btn-sm" onClick={openPromote}>
              <UserPlus size={15} /> Promote Account to Creator Partner
            </button>
          ) : (
            <StatusPill tone="amber">OWNER / MANAGER ONLY</StatusPill>
          )
        }
      >
        {!canManage ? (
          <EmptyState
            icon={ShieldAlert}
            title="Creator Affiliate management requires Owner or Manager access."
            hint="RBAC permissions are unchanged: this panel uses the existing payouts.review permission."
          />
        ) : (
          <>
            <div className="creator-badge-line">
              <BadgeCheck size={15} /> {CREATOR_PARTNER_BADGE}
            </div>
            {live && liveError && (
              <p className="creator-form-error">
                <XCircle size={13} /> {liveError}
              </p>
            )}
            {live && liveLoading && !liveData && (
              <p className="creator-admin-sub">Loading live Creator Affiliates from Supabase…</p>
            )}
            <div className="adm-stat-grid four creator-admin-stats">
              <StatCard
                label="PENDING APPLICATIONS"
                value={pendingApps.length}
                sub="Waiting for Owner / Manager review"
                tone={pendingApps.length ? 'amber' : 'emerald'}
                icon={Clock}
              />
              <StatCard
                label="ACTIVE CREATOR PARTNERS"
                value={activeCount}
                sub={`${pausedCount} paused · 2% cash, 0x play-through`}
                tone="emerald"
                icon={BadgeCheck}
              />
              <StatCard
                label="TOTAL CREATOR VOLUME"
                value={money(totalVolume)}
                sub="Referred paid entry volume settled"
                tone="cyan"
                icon={Sparkles}
              />
              <StatCard
                label="2% COMMISSIONS CREDITED"
                value={money(totalCommission)}
                sub="Credited to Available Cash"
                tone="violet"
                icon={Wallet}
              />
            </div>

            <div className="adm-chip-row creator-admin-filter" role="tablist" aria-label="Creator affiliate view filter">
              {(
                [
                  ['all', `All (${applications.length + rows.length})`],
                  ['pending', `Applications (${pendingApps.length})`],
                  ['partners', `Partners (${rows.length})`],
                ] as Array<['all' | 'pending' | 'partners', string]>
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={filter === id}
                  className={`adm-chip ${filter === id ? 'active' : ''}`}
                  onClick={() => setFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          </>
        )}
      </Panel>

      {canManage && (filter === 'all' || filter === 'pending') && (
        <Panel
          eyebrow="APPLICATION QUEUE // APPROVE OR REJECT"
          title={`Creator Partner applications (${pendingApps.length} pending)`}
          subtitle="Approve with an editable initial custom code, or reject with an audit reason. Requested codes are checked live against all creator codes, redirects, pending applications and standard referral codes."
        >
          {pendingApps.length === 0 ? (
            <EmptyState icon={CheckCircle2} title="No pending creator applications." hint="New applications from Refer & Earn appear here." />
          ) : (
            <div className="creator-admin-apps">
              {pendingApps.map((app) => {
                const check = live
                  ? { ok: true, error: undefined as string | undefined }
                  : validateCreatorCode(db, app.requestedCode, {
                      forCreatorUserId: app.applicantUserId,
                      applicationId: app.id,
                    });
                return (
                  <article key={app.id} className="creator-admin-app">
                    <div className="creator-admin-app-head">
                      <div>
                        <strong>@{app.username}</strong>
                        <span>
                          {app.applicantUserId} · submitted {formatDateTime(app.submittedAt)}
                        </span>
                      </div>
                      <StatusPill tone="amber">PENDING REVIEW</StatusPill>
                    </div>
                    <div className="creator-admin-app-grid">
                      <div>
                        <span>HANDLES</span>
                        <p>
                          {(['twitch', 'youtube', 'tiktok', 'kick'] as const)
                            .filter((platform) => app.handles[platform])
                            .map((platform) => `${platform}: @${app.handles[platform]}`)
                            .join(' · ') || '—'}
                        </p>
                      </div>
                      <div>
                        <span>PRIMARY LINK</span>
                        <p>
                          <ExternalLink size={12} /> {app.primaryLink}
                        </p>
                      </div>
                      <div>
                        <span>FOLLOWERS</span>
                        <p>{app.followerCount.toLocaleString()}</p>
                      </div>
                      <div>
                        <span>REQUESTED CODE</span>
                        <p>
                          <code>{creatorLink(app.requestedCode)}</code>{' '}
                          <em className={check.ok ? 'ok' : 'bad'}>
                            {live ? 'CHECKED LIVE ON APPROVAL' : check.ok ? 'AVAILABLE' : check.error}
                          </em>
                        </p>
                      </div>
                    </div>
                    <div className="creator-admin-app-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() =>
                          setDialog({
                            kind: 'approve',
                            app,
                            code: app.requestedCode,
                            reason: '',
                            error: '',
                          })
                        }
                      >
                        <CheckCircle2 size={14} /> Approve &amp; assign code
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm adm-btn-danger-ghost"
                        onClick={() => setDialog({ kind: 'reject', app, reason: '', error: '' })}
                      >
                        <XCircle size={14} /> Reject
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </Panel>
      )}

      {canManage && (filter === 'all' || filter === 'partners') && (
        <Panel
          eyebrow="CREATOR PARTNER TABLE // ACTIVE, PAUSED, CODE HISTORY & VOLUME"
          title={`${rows.length} Creator Partner${rows.length === 1 ? '' : 's'}`}
          subtitle="Referred players bind permanently to creator_user_id. Editing a code updates the link, dashboard, this table and the Audit Log immediately without losing attribution."
        >
          {rows.length === 0 ? (
            <EmptyState icon={Users} title="No Creator Partners yet." hint="Approve a pending application or promote any account." />
          ) : (
            <div className="creator-admin-table-wrap">
              <div className="creator-admin-table">
                <div className="creator-admin-row creator-admin-head">
                  <span>CREATOR PARTNER</span>
                  <span>CUSTOM CODE / LINK</span>
                  <span>STATUS</span>
                  <span>REFERRED PLAYERS</span>
                  <span>TOTAL VOLUME</span>
                  <span>2% EARNED</span>
                  <span>PAID OUT</span>
                  <span>ACTIONS</span>
                </div>
                {rows.map((row) => {
                  const { partner } = row;
                  const history = historyForPartner(partner);
                  const stats = live
                    ? {
                        totalReferredPlayers: row.referredPlayers,
                        referredMatchesSettled: (liveData?.commissions ?? []).filter(
                          (item) => item.creator_user_id === partner.userId && item.status === 'Credited',
                        ).length,
                      }
                    : creatorDashboardStats(db, partner.userId);
                  const referred = live
                    ? (liveData?.referrals ?? []).filter((item) => item.creator_user_id === partner.userId)
                    : creatorReferredPlayers(db, partner.userId);
                  const blocked = live
                    ? (liveData?.commissions ?? []).filter(
                        (item) => item.creator_user_id === partner.userId && item.status === 'Blocked',
                      )
                    : creatorBlockedCommissions(db, partner.userId);
                  const openHistory = historyFor === partner.userId;
                  return (
                    <div key={partner.userId} className="creator-admin-entry">
                      <div className="creator-admin-row">
                        <div className="creator-admin-who">
                          <strong>@{partner.username}</strong>
                          <span>{partner.userId}</span>
                          {partner.status === 'paused' && (
                            <em className="creator-admin-paused">PAUSED · NEW CREDITS BLOCKED</em>
                          )}
                        </div>
                        <div className="creator-admin-code">
                          <code>{creatorLink(partner.code)}</code>
                          <span>
                            Code <b>{partner.code}</b> · {stats.totalReferredPlayers} referred · {stats.referredMatchesSettled}{' '}
                            settled
                          </span>
                        </div>
                        <div>
                          <StatusPill tone={partner.status === 'active' ? 'emerald' : 'amber'}>
                            {partner.status === 'active' ? 'ACTIVE' : 'PAUSED'}
                          </StatusPill>
                        </div>
                        <div>
                          <strong>{row.referredPlayers}</strong>
                          {blocked.length > 0 && <em className="creator-admin-flag">{blocked.length} blocked</em>}
                        </div>
                        <div>
                          <strong>{money(row.totalVolume)}</strong>
                          <em className="creator-admin-sub">{referred.length} linked</em>
                        </div>
                        <div>
                          <strong className="emerald">{money(row.commissionEarned)}</strong>
                          <em className="creator-admin-sub">0x play-through</em>
                        </div>
                        <div>
                          <strong>{money(row.totalPaidOut)}</strong>
                        </div>
                        <div className="creator-admin-actions">
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() =>
                              setDialog({
                                kind: 'edit',
                                partner,
                                code: partner.code,
                                redirectOld: true,
                                reason: '',
                                error: '',
                              })
                            }
                          >
                            <Edit3 size={13} /> Edit Code
                          </button>
                          <button
                            type="button"
                            className={`btn btn-ghost btn-sm ${partner.status === 'active' ? 'adm-btn-danger-ghost' : ''}`}
                            onClick={() =>
                              setStatusTarget({
                                partner,
                                next: partner.status === 'active' ? 'paused' : 'active',
                              })
                            }
                          >
                            {partner.status === 'active' ? <PauseCircle size={13} /> : <PlayCircle size={13} />}
                            {partner.status === 'active' ? 'Pause' : 'Activate'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => setHistoryFor(openHistory ? null : partner.userId)}
                          >
                            <History size={13} /> History ({history.length})
                          </button>
                        </div>
                      </div>
                      {openHistory && (
                        <div className="creator-admin-history">
                          <span className="eyebrow">PREVIOUS CODE HISTORY // @{partner.username}</span>
                          {history.length === 0 ? (
                            <p>No previous code changes recorded. Current code {partner.code} is the original code.</p>
                          ) : (
                            <div className="creator-admin-history-list">
                              {history.map((entry, index) => (
                                <div key={`${entry.oldCode}-${entry.timestamp}-${index}`} className="creator-admin-history-row">
                                  <div>
                                    <strong>{entry.oldCode}</strong>
                                    <ArrowGlyph /> <strong>{entry.newCode}</strong>
                                  </div>
                                  <span>
                                    {formatDateTime(entry.timestamp)} · {entry.changedBy} · {entry.reason}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </Panel>
      )}

      {dialog && (
        <div
          className="creator-modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setDialog(null);
          }}
        >
          <div className="creator-modal creator-admin-modal" role="dialog" aria-modal="true">
            <div className="creator-modal-head">
              <div>
                <span className="eyebrow">
                  {dialog.kind === 'approve'
                    ? 'APPROVE CREATOR PARTNER APPLICATION'
                    : dialog.kind === 'reject'
                      ? 'REJECT CREATOR PARTNER APPLICATION'
                      : dialog.kind === 'edit'
                        ? 'EDIT CREATOR AFFILIATE CODE'
                        : 'MANUALLY PROMOTE ACCOUNT TO CREATOR PARTNER'}
                </span>
                <h3>
                  {dialog.kind === 'approve'
                    ? `Approve @${dialog.app.username}`
                    : dialog.kind === 'reject'
                      ? `Reject @${dialog.app.username}`
                      : dialog.kind === 'edit'
                        ? `Edit code for @${dialog.partner.username}`
                        : 'Promote any account'}
                </h3>
              </div>
              <button type="button" className="creator-icon-btn" onClick={() => setDialog(null)} aria-label="Close dialog">
                <X size={17} />
              </button>
            </div>
            <div className="creator-modal-body">
              {dialog.kind === 'approve' && (
                <>
                  <div className="creator-admin-summary">
                    <span>Applicant</span>
                    <strong>@{dialog.app.username}</strong>
                    <span>Requested code</span>
                    <strong>{dialog.app.requestedCode}</strong>
                    <span>Followers</span>
                    <strong>{dialog.app.followerCount.toLocaleString()}</strong>
                    <span>Primary link</span>
                    <strong>{dialog.app.primaryLink}</strong>
                  </div>
                  <label className="creator-field">
                    <span>INITIAL CUSTOM AFFILIATE CODE (EDITABLE)</span>
                    <div className="creator-code-input">
                      <span>vanta.gg/c/</span>
                      <input
                        value={dialog.code}
                        onChange={(event) =>
                          setDialog({ ...dialog, code: normalizeCreatorCode(event.target.value), error: '' })
                        }
                        maxLength={20}
                        autoFocus
                      />
                    </div>
                    <em className={approveCheck?.ok ? 'ok' : 'bad'}>
                      {approveCheck?.ok ? (
                        <>
                          <CheckCircle2 size={12} /> Available · {creatorLink(approveCheck.normalized)}
                        </>
                      ) : (
                        <>
                          <XCircle size={12} /> {approveCheck?.error}
                        </>
                      )}
                    </em>
                  </label>
                </>
              )}
              {dialog.kind === 'reject' && (
                <p className="creator-admin-reject-note">
                  Rejecting <b>@{dialog.app.username}</b>&apos;s application for {dialog.app.requestedCode}. The
                  applicant can update details and reapply from Refer &amp; Earn.
                </p>
              )}
              {dialog.kind === 'edit' && (
                <>
                  <div className="creator-admin-summary">
                    <span>Creator</span>
                    <strong>@{dialog.partner.username} · {dialog.partner.userId}</strong>
                    <span>Current code</span>
                    <strong>{dialog.partner.code}</strong>
                    <span>Referred players</span>
                    <strong>
                      {live
                        ? (rows.find((row) => row.partner.userId === dialog.partner.userId)?.referredPlayers ?? 0)
                        : statsCount(db, dialog.partner.userId)}{' '}
                      permanently linked to creator_user_id
                    </strong>
                  </div>
                  <label className="creator-field">
                    <span>NEW CUSTOM AFFILIATE CODE</span>
                    <div className="creator-code-input">
                      <span>vanta.gg/c/</span>
                      <input
                        value={dialog.code}
                        onChange={(event) =>
                          setDialog({ ...dialog, code: normalizeCreatorCode(event.target.value), error: '' })
                        }
                        maxLength={20}
                        autoFocus
                      />
                    </div>
                    <em className={editCheck?.ok ? 'ok' : 'bad'}>
                      {editCheck?.ok ? (
                        editCheck.unchanged ? (
                          <>Current code · {creatorLink(editCheck.normalized)}</>
                        ) : (
                          <>
                            <CheckCircle2 size={12} /> Available · {creatorLink(editCheck.normalized)}
                          </>
                        )
                      ) : (
                        <>
                          <XCircle size={12} /> {editCheck?.error}
                        </>
                      )}
                    </em>
                  </label>
                  <label className="creator-check">
                    <input
                      type="checkbox"
                      checked={dialog.redirectOld && !editCheck?.unchanged}
                      disabled={Boolean(editCheck?.unchanged)}
                      onChange={(event) => setDialog({ ...dialog, redirectOld: event.target.checked })}
                    />
                    <span>
                      Redirect old code <b>{dialog.partner.code}</b> to the new code
                      <em>Unchecked: old code is retired and released. Either way, previous referrals stay permanently bound to creator_user_id.</em>
                    </span>
                  </label>
                </>
              )}
              {dialog.kind === 'promote' && (
                <>
                  <label className="creator-field">
                    <span>ACCOUNT TO PROMOTE</span>
                    <select
                      className="field-input"
                      value={dialog.userId}
                      onChange={(event) => setDialog({ ...dialog, userId: event.target.value, error: '' })}
                    >
                      {accountOptions.map((account) => (
                        <option key={account.userId} value={account.userId}>
                          @{account.username} · {account.userId}
                          {account.isCreator ? ` · Creator Partner (${account.code})` : ''}
                        </option>
                      ))}
                    </select>
                    <small>Promoting an existing Creator Partner lets you edit their custom code from here.</small>
                  </label>
                  <label className="creator-field">
                    <span>INITIAL / UPDATED CUSTOM AFFILIATE CODE</span>
                    <div className="creator-code-input">
                      <span>vanta.gg/c/</span>
                      <input
                        value={dialog.code}
                        onChange={(event) =>
                          setDialog({ ...dialog, code: normalizeCreatorCode(event.target.value), error: '' })
                        }
                        placeholder="CREATORNAME"
                        maxLength={20}
                      />
                    </div>
                    <em className={promoteCheck?.ok ? 'ok' : 'bad'}>
                      {!dialog.code ? (
                        'Uppercase letters, numbers, underscores or dashes · 3–20 chars.'
                      ) : promoteCheck?.ok ? (
                        <>
                          <CheckCircle2 size={12} /> Available · {creatorLink(promoteCheck.normalized)}
                        </>
                      ) : (
                        <>
                          <XCircle size={12} /> {promoteCheck?.error}
                        </>
                      )}
                    </em>
                  </label>
                </>
              )}
              <label className="creator-field">
                <span>AUDIT REASON *</span>
                <textarea
                  rows={3}
                  value={dialog.reason}
                  onChange={(event) => setDialog({ ...dialog, reason: event.target.value, error: '' })}
                  placeholder="Why is this Creator Affiliate action being taken? Written to the Audit Log."
                />
              </label>
              {dialog.error && (
                <p className="creator-form-error">
                  <XCircle size={13} /> {dialog.error}
                </p>
              )}
            </div>
            <div className="creator-modal-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setDialog(null)}>
                Cancel
              </button>
              <button
                type="button"
                className={`btn ${dialog.kind === 'reject' ? 'btn-danger' : 'btn-primary'}`}
                onClick={submitDialog}
                disabled={
                  (dialog.kind === 'approve' && !approveCheck?.ok) ||
                  (dialog.kind === 'edit' && !editCheck?.ok) ||
                  (dialog.kind === 'promote' && !promoteCheck?.ok)
                }
              >
                {dialog.kind === 'approve'
                  ? 'Approve Creator Partner'
                  : dialog.kind === 'reject'
                    ? 'Reject Application'
                    : dialog.kind === 'edit'
                      ? 'Save & Audit Code Change'
                      : 'Promote to Creator Partner'}
              </button>
            </div>
          </div>
        </div>
      )}

      <ReasonDialog
        open={statusTarget !== null}
        title={
          statusTarget
            ? statusTarget.next === 'paused'
              ? `Pause @${statusTarget.partner.username}'s creator code ${statusTarget.partner.code}?`
              : `Activate @${statusTarget.partner.username}'s creator code ${statusTarget.partner.code}?`
            : 'Update creator code status'
        }
        description={
          statusTarget
            ? statusTarget.next === 'paused'
              ? 'New 2% commission credits are blocked with CREATOR_PAUSED until reactivation. Existing referrals and Available Cash stay intact.'
              : 'The creator code becomes active again and new 2% commission credits resume automatically at match settlement.'
            : ''
        }
        confirmLabel={statusTarget?.next === 'paused' ? 'Pause creator code' : 'Activate creator code'}
        tone={statusTarget?.next === 'paused' ? 'danger' : 'primary'}
        onConfirm={async (reason) => {
          if (!statusTarget) return null;
          if (live) {
            try {
              await staffSetCreatorPartnerStatusLive(statusTarget.partner.userId, statusTarget.next, reason);
              toast(
                statusTarget.next === 'paused'
                  ? `@${statusTarget.partner.username}'s creator code ${statusTarget.partner.code} is paused.`
                  : `@${statusTarget.partner.username}'s creator code ${statusTarget.partner.code} is active.`,
                'success',
              );
              reloadLive();
              return null;
            } catch (error) {
              return error instanceof Error ? error.message : 'Could not update the creator code status.';
            }
          }
          const result = setCreatorPartnerStatus(statusTarget.partner.userId, statusTarget.next, reason);
          return result.ok ? null : result.error ?? 'Could not update the creator code status.';
        }}
        onClose={() => setStatusTarget(null)}
      />
    </div>
  );
}

function statsCount(db: Parameters<typeof creatorReferredPlayers>[0], userId: string): number {
  return creatorDashboardStats(db, userId).totalReferredPlayers;
}

function ArrowGlyph() {
  return <span aria-hidden="true">→</span>;
}
