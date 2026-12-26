import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  FileImage,
  Gavel,
  Loader2,
  Lock,
  MessageSquare,
  Radio,
  RefreshCw,
  ShieldAlert,
  TriangleAlert,
  UserCheck,
  Video,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { activeStaffRole, can } from '../lib/rbac';
import { formatDateTime, money, relativeTime } from '../lib/format';
import type { AntiCheatFlag } from '../types';
import { Avatar } from '../components/ui';
import { EmptyState, Panel, ReasonDialog, StatusPill, type AdmTone } from './AdminUi';
import {
  applyAiVerdict,
  buildAntiCheatQueue,
  claimDisputeCase,
  errorMessage,
  fetchAiDisputeConsoleData,
  heartbeatDisputeCase,
  isMigrationError,
  previewAiVerdict,
  releaseDisputeCase,
  staffIssueStrike,
  staffResolveHostStallCase,
  staffResolveSettlement,
  staffReviewSignal,
  staffTakeoverDisputeCase,
  twitchChannelLink,
  twitchEmbedForVod,
  type AiConsoleData,
  type AiDisputeItem,
  type AiParty,
  type AiSlot,
  type AiVerdictPreview,
  type AntiCheatSignalRow,
  type CaseLockInfo,
  type EvidenceArtifactView,
  type QueueEntry,
} from '../lib/staffAiCases';
import { subscribeDisputeCases } from '../lib/finalPolish';

type CaseFilter = 'queue' | 'closed' | 'all';

type DialogState =
  | { kind: 'verdict'; item: AiDisputeItem; preview: AiVerdictPreview }
  | { kind: 'award'; item: AiDisputeItem; slot: AiSlot }
  | { kind: 'signal'; signal: AntiCheatSignalRow; status: 'confirmed' | 'dismissed' | 'resolved' }
  | { kind: 'strike'; item: AiDisputeItem; slot: AiSlot }
  | { kind: 'takeover'; item: AiDisputeItem }
  | null;

const CASE_STATUS: Record<string, { label: string; tone: AdmTone }> = {
  open: { label: 'OPEN', tone: 'amber' },
  under_review: { label: 'UNDER REVIEW', tone: 'cyan' },
  escalated: { label: 'ESCALATED', tone: 'violet' },
  resolved: { label: 'RESOLVED', tone: 'emerald' },
  voided: { label: 'VOIDED', tone: 'cyan' },
};

function isActiveCase(item: AiDisputeItem): boolean {
  return item.caseRow.status === 'open' || item.caseRow.status === 'under_review' || item.caseRow.status === 'escalated';
}

function pct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  return `${Math.round(Number(value) * 100)}%`;
}

function n(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return Number(value).toLocaleString('en-US');
}

function shortCase(id: string): string {
  return `#${id.slice(0, 8).toUpperCase()}`;
}

function awardName(item: AiDisputeItem, slot: AiSlot): string {
  const name = slot === 'player1' ? item.playerA.username : item.playerB.username;
  return item.teamSize >= 2 ? `Team ${slot === 'player1' ? 'A' : 'B'} (${name})` : name;
}

function teamSplitSummary(item: AiDisputeItem): string {
  if (item.teamPaymentMode === 'split_entry') {
    return `Equal net share across ${item.teamSize} registered members`;
  }
  const entries = Object.entries(item.teamSplit ?? {})
    .filter(([key, value]) =>
      !['captain', 'captainSharePct', 'captain_share_pct', 'teammates'].includes(key) &&
      value !== null && value !== '' && Number.isFinite(Number(value)),
    )
    .map(([key, value]) => {
      const label = /^teammate\d+$/i.test(key)
        ? `Teammate ${key.replace(/\D/g, '')}`
        : /^teammate/i.test(key)
          ? 'Teammate share'
          : 'Teammate';
      return `${label} ${Number(value)}%`;
    });
  return entries.length > 0 ? `${entries.join(' · ')} · Captain remainder` : 'Captain keeps 100%';
}

function formatLockRemaining(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
}

function timeMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function FlagChip({ entry }: { entry: QueueEntry }) {
  const danger =
    entry.type === 'stream_offline' ||
    entry.type === 'deleted_vod' ||
    entry.type === 'vod_disabled' ||
    entry.type === 'clip_missing' ||
    entry.type === 'duplicate_device' ||
    entry.type === 'false_report' ||
    entry.type === 'hud_mismatch';
  return (
    <span className={`ai-dc-chip ${danger ? 'danger' : entry.type === 'new_account' ? 'warn' : 'info'}`}>
      <TriangleAlert size={11} />
      {entry.label}
    </span>
  );
}

function EvidenceLocker({
  side,
  party,
  artifacts,
  deletedVod,
}: {
  side: 'A' | 'B';
  party: AiParty;
  artifacts: EvidenceArtifactView[];
  deletedVod: boolean;
}) {
  const accent = side === 'A' ? '#ff4655' : '#e5a93b';
  const own = artifacts.filter((a) => (side === 'A' ? a.player_slot === 'player1' || a.player_slot === null : a.player_slot === 'player2'));
  const pngs = own.filter((a) => a.kind === 'png');
  const videos = own.filter((a) => a.kind === 'mp4');
  const others = own.filter((a) => a.kind === 'other' || a.kind === 'clip');

  return (
    <div className="adm-shots ai-dc-shots">
      <span className="field-label">
        <FileImage size={13} /> UPLOADED SCREENSHOTS // CASE EVIDENCE ({own.length})
      </span>
      {own.length === 0 && (
        <span className="adm-shots-empty">
          No server-side Evidence Locker artifacts for {party.username} yet. The AI Vision Worker stores the cropped scoreboard PNG
          and 10 s ring-buffer MP4 at the end of the match so proof survives a deleted Twitch VOD (404).
        </span>
      )}

      {pngs.length > 0 && (
        <div className="ai-dc-evidence-block">
          <span className="ai-dc-evidence-label">
            <ShieldAlert size={12} /> AI-CAPTURED CROPPED SCOREBOARD PNG · GAMERTAG ROW HIGHLIGHTED
          </span>
          <div className="ai-dc-shot-grid">
            {pngs.map((artifact) => (
              <figure key={artifact.id} className="ai-dc-shot-card">
                {artifact.signed_url ? (
                  <div className="ai-dc-shot-frame">
                    <img
                      src={artifact.signed_url}
                      alt={`AI-captured scoreboard proof for ${party.username}`}
                      loading="lazy"
                    />
                    {artifact.highlight && (
                      <span
                        className="ai-dc-gamertag-highlight"
                        style={{
                          left: `${artifact.highlight.left}%`,
                          top: `${artifact.highlight.top}%`,
                          width: `${artifact.highlight.width}%`,
                          height: `${artifact.highlight.height}%`,
                          ['--hl-accent' as string]: accent,
                        }}
                      >
                        <i>GAMERTAG ROW</i>
                      </span>
                    )}
                  </div>
                ) : (
                  <div className="ai-dc-shot-missing">
                    <FileImage size={20} /> Evidence object is not available (purged or Storage policy).
                  </div>
                )}
                <figcaption>
                  <strong>{artifact.label || 'Scoreboard PNG'}</strong>
                  <span>
                    {artifact.source === 'player_upload' ? 'Player upload' : 'AI Evidence Locker'} ·{' '}
                    {artifact.storage_bucket || 'vision-evidence'}/{artifact.storage_path || '—'}
                    {artifact.purge_after ? ` · retained until ${formatDateTime(timeMs(artifact.purge_after))}` : ''}
                  </span>
                </figcaption>
              </figure>
            ))}
          </div>
        </div>
      )}

      {videos.length > 0 && (
        <div className="ai-dc-evidence-block">
          <span className="ai-dc-evidence-label">
            <Radio size={12} /> 10-SECOND 60 FPS RING-BUFFER MP4 (SERVER-SIDE PROOF)
          </span>
          <div className="ai-dc-video-grid">
            {videos.map((artifact) => (
              <figure key={artifact.id} className="ai-dc-video-card">
                {artifact.signed_url ? (
                  <video
                    controls
                    playsInline
                    muted
                    loop
                    preload="metadata"
                    src={artifact.signed_url}
                    aria-label={`Ring-buffer match clip for ${party.username}`}
                  />
                ) : (
                  <div className="ai-dc-shot-missing">
                    <Video size={20} /> Clip object is not available (purged or Storage policy).
                  </div>
                )}
                <figcaption>
                  <strong>{artifact.label || '10 s ring-buffer clip'}</strong>
                  <span>
                    {artifact.video_seconds ? `${Math.round(Number(artifact.video_seconds))} s` : '10 s'} · 60 FPS ring buffer ·{' '}
                    {artifact.mime_type || 'video/mp4'}
                  </span>
                </figcaption>
              </figure>
            ))}
          </div>
        </div>
      )}

      {others.length > 0 && (
        <div className="ai-dc-evidence-extra">
          {others.map((artifact) => (
            <a
              key={artifact.id}
              className="ai-dc-artifact-link"
              href={artifact.signed_url || artifact.url || '#'}
              target="_blank"
              rel="noreferrer"
            >
              <Video size={12} /> {artifact.label || artifact.twitch_clip_id || artifact.artifact_type}
              {artifact.twitch_clip_id ? ` · clip ${artifact.twitch_clip_id}` : ''} <ArrowUpRight size={12} />
            </a>
          ))}
        </div>
      )}

      {deletedVod && side === 'A' && (
        <span className="ai-dc-deleted-note">
          <AlertTriangle size={12} /> Deleted VOD (404) recorded — the server-side Evidence Locker PNG/MP4 above stays
          available to staff even when the player removes their Twitch VOD.
        </span>
      )}
    </div>
  );
}

function SidePanel({
  side,
  party,
  item,
  artifacts,
}: {
  side: 'A' | 'B';
  party: AiParty;
  item: AiDisputeItem;
  artifacts: EvidenceArtifactView[];
}) {
  const accent = side === 'A' ? '#ff4655' : '#e5a93b';
  const embed = twitchEmbedForVod(party.vodUrl, party.vodStart);
  const channelUrl = twitchChannelLink(party.twitchLogin);
  const sideSignals = item.signals.filter((s) => (side === 'A' ? s.player_slot === 'player1' : s.player_slot === 'player2'));

  return (
    <div className={`adm-evidence-col side-${side.toLowerCase()} ai-dc-side`}>
      <header className="adm-evidence-head">
        <Avatar name={party.username} accent={accent} size={40} />
        <div className="adm-evidence-who">
          <span className="eyebrow">{item.teamSize >= 2 ? `TEAM ${side} · CAPTAIN` : `PLAYER ${side}`}</span>
          <strong>{party.username}</strong>
          <em>
            Gamertag <b>{party.gamertag}</b>
            {party.twitchLogin ? ` · twitch.tv/${party.twitchLogin}` : ''}
          </em>
          {channelUrl && (
            <a className="adm-evidence-twitch" href={channelUrl} target="_blank" rel="noreferrer">
              <Radio size={11} /> twitch.tv/{party.twitchLogin}
            </a>
          )}
        </div>
        {item.teamSize >= 2 && party.squad.length > 0 && (
          <div className="ai-dc-team-squad">
            <span className="eyebrow">REGISTERED SQUAD · {item.teamSize}v{item.teamSize}</span>
            {party.squad.map((member) => (
              <div key={`${member.userId ?? member.slot}-${member.gamertag}`} className="ai-dc-team-row">
                <b>{member.role.toUpperCase()}</b>
                <span>{member.username}</span>
                <em>{member.gamertag}</em>
                {member.twitchLogin && <em>twitch.tv/{member.twitchLogin}</em>}
              </div>
            ))}
          </div>
        )}
        <div className="adm-evidence-flags">
          {party.vodDisconnected && (
            <span className="ai-dc-chip danger">
              <TriangleAlert size={11} /> stream.offline
            </span>
          )}
          {sideSignals.slice(0, 2).map((signal) => (
            <span key={signal.id} className="ai-dc-chip danger">
              <TriangleAlert size={11} /> {signal.signal_type.replace(/_/g, ' ')}
            </span>
          ))}
        </div>
      </header>

      <div className="adm-vod-frame ai-dc-vod-frame">
        {embed ? (
          <iframe
            src={embed}
            title={`${party.username} Twitch VOD evidence`}
            allowFullScreen
            loading="lazy"
            referrerPolicy="origin"
          />
        ) : (
          <div className="adm-vod-fallback">
            <Video size={26} />
            <strong>
              {item.disputeDeletedVod ? 'Twitch VOD deleted (404)' : 'No embeddable Twitch VOD linked'}
            </strong>
            <span>
              {item.disputeDeletedVod
                ? 'The player VOD is gone. Use the server-side Evidence Locker PNG and 10 s MP4 below.'
                : 'The Twitch VOD link appears after VOD generation. The AI Evidence Locker proof below is always available.'}
            </span>
          </div>
        )}
        <span className="adm-vod-tag">
          <Radio size={12} /> VOD // {party.username}
        </span>
      </div>

      <div className="adm-vod-links">
        <span>
          Submitted VOD: <code>{party.vodUrl || 'none linked'}</code>
        </span>
        <span>
          Match timestamp: <strong>{party.vodStart || '—'}</strong>
        </span>
        {party.vodUrl && (
          <a href={party.vodUrl} target="_blank" rel="noreferrer" className="adm-inline-link">
            Open on Twitch <ArrowUpRight size={13} />
          </a>
        )}
      </div>

      <EvidenceLocker side={side} party={party} artifacts={artifacts} deletedVod={item.disputeDeletedVod} />
    </div>
  );
}

export function AiDisputeConsole({
  localFlags = [],
  focusCaseId = null,
  focusNonce = null,
}: {
  localFlags?: AntiCheatFlag[];
  focusCaseId?: string | null;
  focusNonce?: string | null;
}) {
  const { viewRole, toast, reviewFlag } = useApp();
  const backend = useBackend();
  const live = backend.ready && backend.signedIn;
  const backendRole = activeStaffRole(backend.profile);
  // Effective staff role: the live Supabase staff profile wins so a freshly
  // signed-in Owner/Manager/Support can act even while the demo role is 'player'.
  const effectiveRole = backendRole ?? (viewRole !== 'player' ? viewRole : null);
  const canResolveNow = Boolean(effectiveRole && can(effectiveRole, 'disputes.resolve'));
  const canTakeOver = effectiveRole === 'owner' || effectiveRole === 'manager';

  const [data, setData] = useState<AiConsoleData | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<CaseFilter>('queue');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busySignals, setBusySignals] = useState<Record<string, boolean>>({});
  const [lockInfo, setLockInfo] = useState<CaseLockInfo | null>(null);
  const [lockNow, setLockNow] = useState(() => Date.now());
  const heldCaseRef = useRef<string | null>(null);
  const seqRef = useRef(0);

  const load = useCallback(
    async (quiet = false) => {
      if (!live) return;
      const seq = ++seqRef.current;
      if (quiet) setRefreshing(true);
      else setLoading(true);
      try {
        const next = await fetchAiDisputeConsoleData();
        if (seq !== seqRef.current) return;
        setData(next);
        setError(null);
      } catch (err) {
        if (seq !== seqRef.current) return;
        setError(errorMessage(err));
      } finally {
        if (seq === seqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [live],
  );

  useEffect(() => {
    if (!live) {
      setData(null);
      setError(null);
      return;
    }
    void load();
    const timer = window.setInterval(() => {
      void load(true);
    }, 12000);
    return () => window.clearInterval(timer);
  }, [live, load]);

  const activeCases = useMemo(() => (data ? data.cases.filter(isActiveCase) : []), [data]);
  const closedCases = useMemo(() => (data ? data.cases.filter((item) => !isActiveCase(item)) : []), [data]);
  const filtered = useMemo(() => {
    if (!data) return [];
    const source = filter === 'queue' ? activeCases : filter === 'closed' ? closedCases : data.cases;
    return [...source].sort((a, b) => timeMs(b.caseRow.created_at) - timeMs(a.caseRow.created_at));
  }, [data, filter, activeCases, closedCases]);

  const selected = useMemo(() => {
    if (filtered.length === 0) return null;
    if (filter === 'all' && selectedId) return data?.cases.find((item) => item.caseRow.id === selectedId) ?? filtered[0];
    return filtered.find((item) => item.caseRow.id === selectedId) ?? filtered[0];
  }, [filtered, selectedId, filter, data]);

  const selectedActiveCaseId = selected && isActiveCase(selected) ? selected.caseRow.id : null;
  const activeLock = lockInfo && (!lockInfo.case_id || lockInfo.case_id === selectedActiveCaseId) ? lockInfo : null;
  const lockedByOther = Boolean(activeLock?.lock_active && !activeLock.locked_by_me);
  const lockedByMe = Boolean(activeLock?.lock_active && activeLock.locked_by_me);
  const lockRemaining = activeLock?.claim_expires_at
    ? Math.max(0, Math.floor((Date.parse(activeLock.claim_expires_at) - lockNow) / 1000))
    : Math.max(0, activeLock?.lock_seconds_remaining ?? 0);
  const lockedByName = activeLock?.claimed_by_username || 'Staff';
  const canAwardSelected = Boolean(
    selected?.settlement &&
      (selected.settlement.status === 'DISPUTED' || selected.caseRow.case_type === 'host_stall_review'),
  );

  // Notification clicks land on /admin?tab=disputes&case=<id>: jump to that case
  // (the claim effect below then locks it for this staff member).
  useEffect(() => {
    if (!live || !focusCaseId) return;
    setFilter('all');
    setSelectedId(focusCaseId);
  }, [live, focusCaseId, focusNonce]);

  // Open case -> auto-claim/lock for 10 minutes; release when switching cases or leaving.
  useEffect(() => {
    if (!live || !selectedActiveCaseId) {
      setLockInfo(null);
      return;
    }
    let cancelled = false;
    const previous = heldCaseRef.current;
    if (previous && previous !== selectedActiveCaseId) {
      heldCaseRef.current = null;
      void releaseDisputeCase(previous).catch(() => undefined);
    }
    setLockInfo((prev) => (prev && prev.case_id && prev.case_id !== selectedActiveCaseId ? null : prev));
    void (async () => {
      try {
        const info = await claimDisputeCase(selectedActiveCaseId);
        const withId: CaseLockInfo = { ...info, case_id: info.case_id ?? selectedActiveCaseId };
        if (cancelled) {
          if (withId.lock_active && withId.locked_by_me) {
            void releaseDisputeCase(selectedActiveCaseId).catch(() => undefined);
          }
          return;
        }
        setLockInfo(withId);
        if (withId.lock_active && withId.locked_by_me) heldCaseRef.current = selectedActiveCaseId;
      } catch {
        // Locking is advisory: if the RPC fails the case still opens read-only.
        if (!cancelled) setLockInfo(null);
      }
    })();
    return () => {
      cancelled = true;
      if (heldCaseRef.current === selectedActiveCaseId) {
        heldCaseRef.current = null;
        void releaseDisputeCase(selectedActiveCaseId).catch(() => undefined);
      }
    };
  }, [live, selectedActiveCaseId]);

  // Release the held lock when the tab closes (10-minute inactivity auto-release is server-side).
  useEffect(() => {
    const releaseHeld = () => {
      const caseId = heldCaseRef.current;
      if (!caseId) return;
      heldCaseRef.current = null;
      void releaseDisputeCase(caseId).catch(() => undefined);
    };
    window.addEventListener('pagehide', releaseHeld);
    window.addEventListener('beforeunload', releaseHeld);
    return () => {
      window.removeEventListener('pagehide', releaseHeld);
      window.removeEventListener('beforeunload', releaseHeld);
    };
  }, []);

  // Heartbeat while the tab is open: extends the lock by another 10 minutes.
  useEffect(() => {
    if (!live || !selectedActiveCaseId || !lockedByMe) return;
    let cancelled = false;
    const beat = async () => {
      try {
        const info = await heartbeatDisputeCase(selectedActiveCaseId);
        if (!cancelled) setLockInfo({ ...info, case_id: info.case_id ?? selectedActiveCaseId });
      } catch {
        // The next lock sync / manual refresh shows the current holder.
      }
    };
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void beat();
    }, 60000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void beat();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [live, selectedActiveCaseId, lockedByMe]);

  // Live case list: new disputes, claims/releases/resolutions by other staff.
  useEffect(() => {
    if (!live) return;
    return subscribeDisputeCases(() => {
      void load(true);
    });
  }, [live, load]);

  // Keep the lock badge live from the fetched dispute_cases row (claimed_by + expiry).
  useEffect(() => {
    if (!selectedActiveCaseId) return;
    const item = data?.cases.find((entry) => entry.caseRow.id === selectedActiveCaseId);
    const row = item?.caseRow;
    if (!row) return;
    setLockInfo((prev) => {
      if (prev && prev.case_id && prev.case_id !== selectedActiveCaseId) return prev;
      const active = Boolean(
        row.claimed_by && row.claim_expires_at && Date.parse(row.claim_expires_at) > Date.now(),
      );
      if (!active) {
        if (!prev) return prev;
        if (!prev.lock_active) return prev;
        return { ...prev, lock_active: false, locked_by_me: false, claimed_by: null, claimed_by_username: null };
      }
      const isMe = row.claimed_by === backend.user?.id;
      const username = (row.claimed_by && data?.usernames[row.claimed_by]) || prev?.claimed_by_username || 'Staff';
      if (
        prev &&
        prev.case_id === selectedActiveCaseId &&
        prev.lock_active === true &&
        prev.locked_by_me === isMe &&
        prev.claimed_by === row.claimed_by &&
        prev.claim_expires_at === row.claim_expires_at &&
        prev.claimed_by_username === username
      ) {
        return prev;
      }
      return {
        case_id: selectedActiveCaseId,
        status: row.status,
        claimed_by: row.claimed_by ?? null,
        claimed_by_username: username,
        claimed_at: row.claimed_at ?? null,
        claim_expires_at: row.claim_expires_at ?? null,
        lock_active: true,
        locked_by_me: isMe,
        lock_seconds_remaining: Math.max(0, Math.floor((Date.parse(row.claim_expires_at ?? '') - Date.now()) / 1000)),
      };
    });
  }, [data, selectedActiveCaseId, backend.user?.id]);

  // Tick the lock countdown badge once per second while a lock is active.
  useEffect(() => {
    if (!activeLock?.lock_active) return;
    setLockNow(Date.now());
    const timer = window.setInterval(() => setLockNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activeLock?.lock_active, activeLock?.claim_expires_at]);

  const preview = useMemo(() => (selected ? previewAiVerdict(selected) : null), [selected]);
  const queue = useMemo(() => {
    const merged = data ? buildAntiCheatQueue(data, localFlags) : buildAntiCheatQueue({ cases: [], signals: [], strikes: [], artifacts: [], usernames: {}, loadedAt: 0 }, localFlags);
    return merged;
  }, [data, localFlags]);
  const openQueueCount = queue.filter((entry) => !entry.resolved).length;

  const handleConfirm = async (reason: string): Promise<string | null> => {
    if (!dialog) return null;
    try {
      if (dialog.kind === 'verdict' && dialog.item.settlement) {
        const result = await applyAiVerdict(
          dialog.item.settlement.id,
          reason || `AI Fact-Checker verdict applied from Disputes & Anti-Cheat (${dialog.preview.headline}).`,
        );
        const message = `AI verdict applied: ${result.winner_username || dialog.preview.winnerLabel} wins${
          result.strike_issued ? ` · false-report strike issued${result.liar_username ? ` to ${result.liar_username}` : ''}` : ' · no strike'
        }${result.audit_log_id ? ` · Audit Log #${result.audit_log_id}` : ''}.`;
        setNotice(message);
        toast(message, 'success');
      } else if (dialog.kind === 'award' && dialog.item.settlement) {
        if (dialog.item.caseRow.case_type === 'host_stall_review') {
          await staffResolveHostStallCase(dialog.item.caseRow.id, dialog.slot, reason);
        } else {
          await staffResolveSettlement(dialog.item.settlement.id, dialog.slot, reason);
        }
        const winner = awardName(dialog.item, dialog.slot);
        const message = dialog.item.teamSize >= 2
          ? `Manual staff resolution saved: ${winner} winning team ID passed to team payout. Settlement completed, case closed and Audit Log updated.`
          : `Manual staff resolution saved: ${winner} wins. Settlement completed, case closed and Audit Log updated.`;
        setNotice(message);
        toast(message, 'success');
      } else if (dialog.kind === 'signal') {
        const result = await staffReviewSignal(dialog.signal.id, dialog.status, reason);
        const message = `Anti-cheat signal marked ${String(result.status ?? dialog.status)}. Audit Log updated.`;
        setNotice(message);
        toast(message, 'success');
      } else if (dialog.kind === 'strike') {
        const player = dialog.slot === 'player1' ? dialog.item.playerA : dialog.item.playerB;
        if (!player.id) return 'This player profile is missing, so a strike cannot be issued.';
        const result = await staffIssueStrike(dialog.item.caseRow.id, player.id, reason);
        const message = `False-report strike issued to ${player.username}${result.audit_log_id ? ` · Audit Log #${result.audit_log_id}` : ''}.`;
        setNotice(message);
        toast(message, 'success');
      } else if (dialog.kind === 'takeover') {
        const caseId = dialog.item.caseRow.id;
        const result = await staffTakeoverDisputeCase(caseId, reason);
        heldCaseRef.current = caseId;
        setLockInfo({ ...result, case_id: caseId });
        const message = `Case ${shortCase(caseId)} taken over by ${result.taken_over_by_username || 'you'}${
          result.audit_log_id ? ` · Audit Log #${result.audit_log_id}` : ''
        }. The 10-minute review lock is now yours.`;
        setNotice(message);
        toast(message, 'success');
      }
      setDialog(null);
      await load(true);
      return null;
    } catch (err) {
      return errorMessage(err);
    }
  };

  const reviewLocalFlag = async (flagId: string) => {
    setBusySignals((prev) => ({ ...prev, [flagId]: true }));
    try {
      reviewFlag(flagId, true);
      toast('Local anti-cheat signal resolved.', 'info');
    } finally {
      setBusySignals((prev) => ({ ...prev, [flagId]: false }));
    }
  };

  if (!live) {
    return (
      <Panel
        eyebrow="AI FACT-CHECKER DISPUTES // LIVE BACKEND"
        title="Disputes & Anti-Cheat AI Console"
        subtitle="Sign in with an active Support, Manager or Owner account to load real AI dispute cases, blind submissions, Evidence Locker files, 1-click verdicts and the live anti-cheat queue."
        actions={<StatusPill tone="cyan">SIGN-IN REQUIRED</StatusPill>}
        className="ai-dc-signin-panel"
      >
        <p className="ai-dc-signin-note">
          The Staff Console keeps the local demo queue below. The live AI console reads Supabase tables (
          <code>dispute_cases</code>, <code>match_settlements</code>, <code>blind_submissions</code>,{' '}
          <code>ai_evidence_artifacts</code>, <code>anti_cheat_signals</code>, <code>player_dispute_strikes</code>) with your
          staff role and writes every verdict/strike to the existing Audit Log.
        </p>
      </Panel>
    );
  }

  const dialogOpen = dialog !== null;
  const dialogTitle =
    dialog?.kind === 'verdict'
      ? 'Apply AI Fact-Checker verdict'
      : dialog?.kind === 'award'
        ? `Award win to ${awardName(dialog.item, dialog.slot)}`
        : dialog?.kind === 'signal'
          ? `${dialog.status === 'confirmed' ? 'Confirm' : dialog.status === 'dismissed' ? 'Dismiss' : 'Resolve'} anti-cheat signal`
          : dialog?.kind === 'strike'
            ? `Issue false-report strike to ${dialog.slot === 'player1' ? dialog.item.playerA.username : dialog.item.playerB.username}`
            : dialog?.kind === 'takeover'
              ? `Take Over Case ${shortCase(dialog.item.caseRow.id)}`
              : '';
  const dialogDescription =
    dialog?.kind === 'verdict' && dialog.preview
      ? `${dialog.preview.headline}. This awards the win, settles H2H escrow or advances the tournament bracket, issues a false-report strike when the lying player is detected, closes the case and writes to the Audit Log.`
      : dialog?.kind === 'award'
        ? dialog.item.teamSize >= 2
          ? `Manual staff override without an automatic strike. ${awardName(dialog.item, dialog.slot)} wins; the Winning Team ID is passed to the team payout split (${dialog.item.teamPaymentModeLabel}), the match settles or the bracket advances and the case closes.`
          : `Manual staff override without an automatic strike. ${awardName(dialog.item, dialog.slot)} wins; the H2H match pays out or the tournament bracket advances and the case closes.`
        : dialog?.kind === 'signal'
          ? `Signal: ${dialog.signal.signal_type.replace(/_/g, ' ')} — ${dialog.signal.detail}`
          : dialog?.kind === 'strike'
            ? 'Adds an active false_report strike (1 point) to this player and writes to the existing Audit Log.'
            : dialog?.kind === 'takeover'
              ? `This case is currently In Review by ${lockedByName}. Manager/Owner takeover reassigns the 10-minute review lock to you and writes a DISPUTE_CASE_TAKEOVER entry to the Audit Log.`
              : undefined;

  return (
    <div className="ai-dc">
      <Panel
        eyebrow="AI FACT-CHECKER DISPUTES // LIVE SUPABASE"
        title="Disputes & Anti-Cheat AI Console"
        subtitle="Real H2H and Bracket Tournament disputes from the AI referee pipeline: 3-way blind-submission fact-check vs AI OCR, server-side Evidence Locker proof (cropped PNG + 10 s 60 FPS MP4) and the live anti-cheat queue."
        actions={
          <div className="ai-dc-head-actions">
            <StatusPill tone={openQueueCount ? 'amber' : 'emerald'}>{openQueueCount} OPEN SIGNALS</StatusPill>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void load(true)}
              disabled={refreshing || loading}
            >
              {refreshing ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} Refresh
            </button>
          </div>
        }
        className="ai-dc-top-panel"
      >
        {error && (
          <div className="ai-dc-alert" role="alert">
            <AlertTriangle size={15} />
            <div>
              <strong>{isMigrationError(error) ? 'Database migration required' : 'Could not load AI dispute data'}</strong>
              <span>{error}</span>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load()}>
              Retry
            </button>
          </div>
        )}
        {notice && (
          <div className="ai-dc-notice" role="status">
            <CheckCircle2 size={15} />
            <span>{notice}</span>
            <button type="button" className="ai-dc-notice-x" onClick={() => setNotice(null)} aria-label="Dismiss notice">
              ×
            </button>
          </div>
        )}

        <div className="adm-queue-bar ai-dc-queue-bar">
          <div className="adm-chip-row" role="tablist" aria-label="AI dispute queue filter">
            {(
              [
                ['queue', `Active queue (${activeCases.length})`],
                ['closed', `Resolved (${closedCases.length})`],
                ['all', `All (${data?.cases.length ?? 0})`],
              ] as Array<[CaseFilter, string]>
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
          <span className="adm-hint">
            {data ? `Updated ${new Date(data.loadedAt).toLocaleTimeString('en-US', { hour12: false })}` : 'Loading…'} ·{' '}
            {activeCases.length} active case{activeCases.length === 1 ? '' : 's'} · H2H + Bracket Tournament
          </span>
        </div>

        {loading && !data ? (
          <div className="ai-dc-loading">
            <Loader2 size={18} className="spin" /> Loading real AI dispute cases, settlements, submissions and evidence…
          </div>
        ) : !data || data.cases.length === 0 ? (
          <EmptyState
            icon={Gavel}
            title="No AI dispute cases yet."
            hint="Cases appear here automatically when blind submissions conflict, AI confidence is below 92%, a stream.offline disconnect fires, or a player disputes from the match room. The anti-cheat queue below stays live."
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={CheckCircle2}
            title={filter === 'closed' ? 'No resolved disputes yet.' : 'Nothing in the active queue.'}
            hint="Switch to All to review closed cases and previous AI verdicts."
          />
        ) : (
          <div className="adm-dispute-layout ai-dc-layout">
            <aside className="adm-case-list" role="listbox" aria-label="AI dispute cases">
              {filtered.map((item) => {
                const meta = CASE_STATUS[item.caseRow.status] ?? CASE_STATUS.open;
                const active = selected?.caseRow.id === item.caseRow.id;
                const flagCount = item.signals.filter((s) => s.status === 'open').length + item.strikes.length;
                return (
                  <button
                    key={item.caseRow.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`adm-case-item ${active ? 'active' : ''}`}
                    onClick={() => setSelectedId(item.caseRow.id)}
                  >
                    <div className="adm-case-item-top">
                      <StatusPill tone={meta.tone}>{meta.label}</StatusPill>
                      <em>{relativeTime(timeMs(item.caseRow.created_at))}</em>
                    </div>
                    <strong>
                      {item.playerA.username} <i>vs</i> {item.playerB.username}
                    </strong>
                    <span className="adm-case-item-sub">
                      {shortCase(item.caseRow.id)} · {item.gameTitle} · {item.formatLabel}
                    </span>
                    <span className="ai-dc-case-sub">
                      {item.caseRow.case_type.replace(/_/g, ' ')}
                      {item.caseRow.priority === 'high' || item.caseRow.priority === 'urgent' ? ` · ${item.caseRow.priority.toUpperCase()}` : ''}
                    </span>
                    <div className="adm-case-item-foot">
                      <span>{item.pot !== null ? `Prize pool ${money(item.pot)}` : 'Settlement pending'}</span>
                      {flagCount > 0 && (
                        <span className="adm-flag-count">
                          <TriangleAlert size={11} /> {flagCount} flag{flagCount === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </aside>

            {selected && preview && (
              <div className="adm-case-detail ai-dc-detail">
                <Panel
                  eyebrow={`CASE ${shortCase(selected.caseRow.id)} // ${selected.gameTitle.toUpperCase()} · ${selected.formatLabel}`}
                  title={`${selected.playerA.username} vs ${selected.playerB.username}`}
                  actions={
                    <div className="ai-dc-case-actions">
                      {lockedByOther && (
                        <span className="ai-dc-lock-badge locked-other" role="status">
                          <Lock size={12} /> In Review by {lockedByName}
                          <em>{formatLockRemaining(lockRemaining)}</em>
                        </span>
                      )}
                      {lockedByMe && (
                        <span className="ai-dc-lock-badge mine" role="status">
                          <UserCheck size={12} /> In Review by You ({lockedByName})
                          <em>{formatLockRemaining(lockRemaining)}</em>
                        </span>
                      )}
                      <StatusPill tone={(CASE_STATUS[selected.caseRow.status] ?? CASE_STATUS.open).tone}>
                        {(CASE_STATUS[selected.caseRow.status] ?? CASE_STATUS.open).label}
                      </StatusPill>
                      {lockedByOther && canTakeOver && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm ai-dc-takeover-btn"
                          onClick={() => setDialog({ kind: 'takeover', item: selected })}
                          title="Manager/Owner override — reassigns the case lock to you and logs the takeover to the Audit Log"
                        >
                          <Lock size={13} /> Take Over Case
                        </button>
                      )}
                    </div>
                  }
                  className="adm-case-panel ai-dc-case-panel"
                >
                  <div className="adm-case-facts">
                    <div>
                      <span>OPENED</span>
                      <strong>{formatDateTime(timeMs(selected.caseRow.created_at))}</strong>
                    </div>
                    <div>
                      <span>MODE</span>
                      <strong>{selected.settlement?.match_type === 'TOURNAMENT' || selected.caseRow.tournament_match_id ? 'Bracket Tournament' : 'H2H Matchup'}</strong>
                    </div>
                    <div>
                      <span>{selected.entryFee !== null ? 'ENTRY FEE' : 'DISPUTED PRIZE POOL'}</span>
                      <strong>
                        {selected.entryFee !== null
                          ? selected.teamSize >= 2
                            ? selected.teamPaymentMode === 'split_entry'
                              ? `${money(selected.entryFee)} each · ${selected.teamSize} individual shares`
                              : `${money(selected.entryFee * selected.teamSize)} team entry · captain pays`
                            : `${money(selected.entryFee)} each`
                          : selected.pot !== null
                            ? money(selected.pot)
                            : '—'}
                      </strong>
                    </div>
                    {selected.teamSize >= 2 && (
                      <div>
                        <span>TEAM PAYOUT MODE</span>
                        <strong>{selected.teamPaymentModeLabel}</strong>
                      </div>
                    )}
                    {selected.teamSize >= 2 && (
                      <div>
                        <span>TEAM SPLIT</span>
                        <strong>{teamSplitSummary(selected)}</strong>
                      </div>
                    )}
                    {selected.teamSize >= 2 && (
                      <div>
                        <span>WINNING TEAM</span>
                        <strong>
                          {selected.winningTeamSide
                            ? `Team ${selected.winningTeamSide} · ${selected.winningTeamName}`
                            : selected.settlement?.status === 'COMPLETED'
                              ? 'Settled by Winning Team ID'
                              : 'Pending settlement'}
                        </strong>
                      </div>
                    )}
                    <div>
                      <span>AI OCR CONFIDENCE</span>
                      <strong>{pct(selected.settlement?.ai_confidence ?? selected.caseRow.ai_confidence)}</strong>
                    </div>
                    <div>
                      <span>SETTLEMENT</span>
                      <strong>{selected.settlement ? selected.settlement.status : 'Not linked'}</strong>
                    </div>
                    <div>
                      <span>ESCROW</span>
                      <strong>{selected.settlement ? (selected.settlement.escrow_locked ? 'LOCKED' : 'RELEASED') : '—'}</strong>
                    </div>
                  </div>

                  <div className="adm-case-reason">
                    <span className="eyebrow">DISPUTE REASON</span>
                    <strong>
                      {selected.caseRow.reason} · {selected.caseRow.case_type.replace(/_/g, ' ').toUpperCase()}
                    </strong>
                    <p>
                      {selected.caseRow.details ||
                        (selected.caseRow.tournament_match_id
                          ? `Bracket tournament dispute on match ${selected.caseRow.tournament_match_id}. Applying a winner advances the tournament bracket.`
                          : 'Head-to-head dispute. Applying a winner settles the locked escrow and completes the match.')}
                    </p>
                    <span className="adm-linked-note">
                      <ShieldAlert size={13} />{' '}
                      {selected.settlement
                        ? `Settlement ${selected.settlement.id.slice(0, 8)} · round ${selected.settlement.round_no} · tie-break ${selected.settlement.tie_breaker_kind.replace('_', ' ')} · primary metric ${selected.settlement.primary_label}.`
                        : 'No settlement row is linked yet; manual resolution buttons stay disabled until the settlement exists.'}
                    </span>
                  </div>

                  {(selected.caseRow.status === 'resolved' || selected.caseRow.status === 'voided') && (
                    <div className="adm-resolution-banner">
                      <CheckCircle2 size={18} />
                      <div>
                        <strong>
                          {selected.caseRow.resolution === 'award_player_a'
                            ? selected.teamSize >= 2
                              ? `Team A (${selected.playerA.username}) awarded the win`
                              : `${selected.playerA.username} awarded the win`
                            : selected.caseRow.resolution === 'award_player_b'
                              ? selected.teamSize >= 2
                                ? `Team B (${selected.playerB.username}) awarded the win`
                                : `${selected.playerB.username} awarded the win`
                              : selected.caseRow.resolution === 'void'
                                ? 'Case voided'
                                : `Resolution: ${selected.caseRow.resolution || 'closed'}`}
                        </strong>
                        <span>
                          {selected.caseRow.resolution_note || 'No note recorded.'}
                          {selected.caseRow.resolved_by ? ` · resolved by staff ${selected.caseRow.resolved_by.slice(0, 8)}` : ''}
                          {selected.caseRow.resolved_at ? ` · ${formatDateTime(timeMs(selected.caseRow.resolved_at))}` : ''}
                        </span>
                      </div>
                    </div>
                  )}
                </Panel>

                {/* ---------------- AI Fact-Checker Verdict Banner ---------------- */}
                <section className={`ai-dc-verdict ${preview.available ? 'is-ready' : 'is-blocked'}`} aria-label="AI Fact-Checker verdict banner">
                  <header className="ai-dc-verdict-head">
                    <div>
                      <span className="eyebrow">AI FACT-CHECKER VERDICT // 3-WAY COMPARISON</span>
                      <h3>
                        {preview.headline}
                        {preview.rule === 'AI_VERDICT_DAMAGE' ? ' · damage tie-breaker' : ''}
                      </h3>
                      <p>{preview.available ? preview.detail : preview.reason}</p>
                    </div>
                    <div className="ai-dc-verdict-actions">
                      <StatusPill tone={preview.available ? 'emerald' : 'amber'}>
                        {preview.available ? 'AI VERDICT READY' : 'MANUAL REVIEW'}
                      </StatusPill>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm ai-dc-apply-btn"
                        disabled={!preview.available || !canResolveNow || lockedByOther || !selected.settlement || !isActiveCase(selected)}
                        onClick={() => setDialog({ kind: 'verdict', item: selected, preview })}
                        title={
                          lockedByOther
                            ? `In Review by ${lockedByName} — take over the case (Manager/Owner) or wait for the 10-minute lock to release`
                            : !canResolveNow
                              ? 'Your role does not have disputes.resolve permission'
                              : !preview.available
                                ? preview.reason
                                : 'Award the win, settle escrow/advance bracket, strike the liar, close the case and write the Audit Log'
                        }
                      >
                        <Gavel size={14} /> 1-Click Apply AI Verdict
                      </button>
                    </div>
                  </header>

                  <div className="ai-dc-compare-grid">
                    <div className="ai-dc-compare-col p1">
                      <span className="ai-dc-compare-tag">
                        {selected.teamSize >= 2 ? `TEAM A (${selected.teamSize}v${selected.teamSize}) · CAPTAIN BLIND SUBMISSION` : 'P1 BLIND SUBMISSION'}
                      </span>
                      <strong>
                        {selected.playerA.username}
                        {selected.submissions.primary.player1 && preview.p1AgreesWithAi ? (
                          <CheckCircle2 size={14} className="ai-dc-match-ok" />
                        ) : selected.submissions.primary.player1 ? (
                          <AlertTriangle size={14} className="ai-dc-match-bad" />
                        ) : null}
                      </strong>
                      {selected.submissions.primary.player1 ? (
                        <>
                          <code>
                            {n(selected.submissions.primary.player1.claim_1)} – {n(selected.submissions.primary.player1.claim_2)}
                          </code>
                          <em>
                            Reported {selected.playerA.username} {selected.submissions.primary.player1.claim_1} –{' '}
                            {selected.submissions.primary.player1.claim_2} {selected.playerB.username} ·{' '}
                            {selected.submissions.primary.player1.submitted_at
                              ? formatDateTime(timeMs(selected.submissions.primary.player1.submitted_at))
                              : '—'}
                          </em>
                          {selected.submissions.primary.player1.claim_1 !== null && selected.submissions.primary.player1.claim_2 !== null && (
                            <span className={`ai-dc-agree-pill ${selected.submissions.primary.player1.claim_1 >= selected.submissions.primary.player1.claim_2 ? 'win' : 'loss'}`}>
                              claims {selected.submissions.primary.player1.claim_1 > selected.submissions.primary.player1.claim_2 ? `${selected.playerA.username} win` : selected.submissions.primary.player1.claim_1 === selected.submissions.primary.player1.claim_2 ? 'tie' : `${selected.playerB.username} win`}
                            </span>
                          )}
                        </>
                      ) : (
                        <em>No primary blind submission from Player 1.</em>
                      )}
                    </div>

                    <div className="ai-dc-compare-col p2">
                      <span className="ai-dc-compare-tag">
                        {selected.teamSize >= 2 ? `TEAM B (${selected.teamSize}v${selected.teamSize}) · CAPTAIN BLIND SUBMISSION` : 'P2 BLIND SUBMISSION'}
                      </span>
                      <strong>
                        {selected.playerB.username}
                        {selected.submissions.primary.player2 && preview.p2AgreesWithAi ? (
                          <CheckCircle2 size={14} className="ai-dc-match-ok" />
                        ) : selected.submissions.primary.player2 ? (
                          <AlertTriangle size={14} className="ai-dc-match-bad" />
                        ) : null}
                      </strong>
                      {selected.submissions.primary.player2 ? (
                        <>
                          <code>
                            {n(selected.submissions.primary.player2.claim_1)} – {n(selected.submissions.primary.player2.claim_2)}
                          </code>
                          <em>
                            Reported {selected.playerA.username} {selected.submissions.primary.player2.claim_1} –{' '}
                            {selected.submissions.primary.player2.claim_2} {selected.playerB.username} ·{' '}
                            {selected.submissions.primary.player2.submitted_at
                              ? formatDateTime(timeMs(selected.submissions.primary.player2.submitted_at))
                              : '—'}
                          </em>
                          {selected.submissions.primary.player2.claim_1 !== null && selected.submissions.primary.player2.claim_2 !== null && (
                            <span className={`ai-dc-agree-pill ${selected.submissions.primary.player2.claim_2 >= selected.submissions.primary.player2.claim_1 ? 'win' : 'loss'}`}>
                              claims {selected.submissions.primary.player2.claim_2 > selected.submissions.primary.player2.claim_1 ? `${selected.playerB.username} win` : selected.submissions.primary.player2.claim_1 === selected.submissions.primary.player2.claim_2 ? 'tie' : `${selected.playerA.username} win`}
                            </span>
                          )}
                        </>
                      ) : (
                        <em>No primary blind submission from Player 2.</em>
                      )}
                    </div>

                    <div className="ai-dc-compare-col ai">
                      <span className="ai-dc-compare-tag">
                        {selected.teamSize >= 2 ? 'AI SQUAD-TOTAL OCR READING + CONFIDENCE' : 'AI OCR READING + CONFIDENCE'}
                      </span>
                      <strong>
                        {selected.settlement ? `AI Vision · ${selected.settlement.primary_label}` : 'AI Vision pending'}
                        {selected.settlement && selected.settlement.ai_confidence !== null && (
                          <span className={`ai-dc-conf-pill ${(selected.settlement.ai_confidence ?? 0) >= 0.92 ? 'ok' : 'low'}`}>
                            {pct(selected.settlement.ai_confidence)}
                          </span>
                        )}
                      </strong>
                      {selected.settlement ? (
                        <>
                          <code>
                            {n(selected.settlement.ai_1_primary)} – {n(selected.settlement.ai_2_primary)}
                          </code>
                          <em>
                            {selected.playerA.username} {n(selected.settlement.ai_1_primary)} – {n(selected.settlement.ai_2_primary)}{' '}
                            {selected.playerB.username} · status {selected.settlement.status} · round {selected.settlement.round_no}
                          </em>
                          <div className="ai-dc-conf-bar" aria-hidden="true">
                            <i style={{ width: `${Math.max(0, Math.min(100, Math.round((selected.settlement.ai_confidence ?? 0) * 100)))}%` }} />
                          </div>
                          <span className="ai-dc-conf-legend">
                            2-of-3 threshold 92% · AI-only threshold 95% · settlement escrow {selected.settlement.escrow_locked ? 'LOCKED' : 'RELEASED'}
                          </span>
                        </>
                      ) : (
                        <em>The AI Vision Worker has not opened a settlement for this case yet.</em>
                      )}
                    </div>
                  </div>

                  {(selected.settlement?.tie_breaker_kind === 'battle_damage' || selected.settlement?.tie_breaker_kind === 'sports') && (
                    <div className="ai-dc-tiebreak-row">
                      <span className="ai-dc-compare-tag">
                        TIE-BREAKER // {selected.settlement?.tie_breaker_kind === 'battle_damage' ? 'TOTAL MATCH DAMAGE' : 'SPORTS OVERTIME REPLAY'}
                      </span>
                      {selected.settlement?.tie_breaker_kind === 'battle_damage' ? (
                        <div className="ai-dc-tiebreak-grid">
                          <div>
                            <span>{selected.teamSize >= 2 ? 'TEAM A CAPTAIN DAMAGE SUBMISSION' : 'P1 DAMAGE SUBMISSION'}</span>
                            <strong>{n(selected.submissions.damage.player1?.claim_damage)}</strong>
                            <em>{selected.submissions.damage.player1 ? selected.playerA.username : 'No damage entry'}</em>
                          </div>
                          <div>
                            <span>{selected.teamSize >= 2 ? 'TEAM B CAPTAIN DAMAGE SUBMISSION' : 'P2 DAMAGE SUBMISSION'}</span>
                            <strong>{n(selected.submissions.damage.player2?.claim_damage)}</strong>
                            <em>{selected.submissions.damage.player2 ? selected.playerB.username : 'No damage entry'}</em>
                          </div>
                          <div className="ai">
                            <span>AI DAMAGE READING</span>
                            <strong>
                              {n(selected.settlement.ai_1_damage)} – {n(selected.settlement.ai_2_damage)}
                              <span className="ai-dc-conf-pill">{pct(selected.settlement.ai_damage_confidence ?? selected.settlement.ai_confidence)}</span>
                            </strong>
                            <em>
                              {selected.playerA.username} vs {selected.playerB.username} · threshold 92%
                            </em>
                          </div>
                        </div>
                      ) : (
                        <em>
                          Tied primary scores in this sports title route to OVERTIME_REPLAY (round {(selected.settlement?.round_no ?? 0) + 1}); no single winner can be applied by the AI verdict button.
                        </em>
                      )}
                    </div>
                  )}
                </section>

                <div className="adm-evidence-grid ai-dc-evidence-grid">
                  <SidePanel side="A" party={selected.playerA} item={selected} artifacts={selected.artifacts} />
                  <SidePanel side="B" party={selected.playerB} item={selected} artifacts={selected.artifacts} />
                </div>

                <div className="adm-detail-grid">
                  <div className="glass-panel adm-subpanel">
                    <span className="eyebrow">
                      <MessageSquare size={12} /> MATCH CHAT LOG
                    </span>
                    <div className="adm-chat">
                      {selected.messages.length === 0 && <span className="adm-shots-empty">No chat messages logged.</span>}
                      {selected.messages.map((message) => (
                        <div key={message.id} className={`adm-chat-row from-${message.sender}`}>
                          <span className="adm-chat-meta">
                            <strong>{message.senderName}</strong>
                            <em>
                              {message.sender === 'system'
                                ? 'System'
                                : message.sender === 'support'
                                  ? 'Support'
                                  : `Player ${message.sender === 'player_a' ? 'A' : 'B'}`}{' '}
                              · {formatDateTime(timeMs(message.at))}
                            </em>
                          </span>
                          <p>{message.body}</p>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="glass-panel adm-subpanel">
                    <span className="eyebrow">
                      <TriangleAlert size={12} /> LINKED ANTI-CHEAT FLAGS &amp; STRIKES
                    </span>
                    {selected.signals.length === 0 && selected.strikes.length === 0 && selected.legacyFlagged.length === 0 ? (
                      <span className="adm-shots-empty">No anti-cheat flags or strikes linked to this case.</span>
                    ) : (
                      <div className="adm-linked-flags">
                        {selected.signals.map((signal) => (
                          <div key={signal.id} className={`adm-linked-flag ${signal.status !== 'open' ? 'resolved' : ''}`}>
                            <div>
                              <span className="ai-dc-chip danger">
                                <TriangleAlert size={11} /> {signal.signal_type.replace(/_/g, ' ')}
                              </span>
                              <strong>{(signal.player_id && data?.usernames[signal.player_id]) || signal.player_slot || 'Match signal'}</strong>
                              <span>{signal.detail}</span>
                              <em>
                                {signal.source} · {relativeTime(timeMs(signal.created_at))} · severity {signal.severity}
                                {signal.resolution_note ? ` · ${signal.resolution_note}` : ''}
                              </em>
                            </div>
                            {signal.status === 'open' && canResolveNow ? (
                              <div className="ai-dc-flag-actions">
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  disabled={lockedByOther}
                                  title={lockedByOther ? `In Review by ${lockedByName}` : undefined}
                                  onClick={() => setDialog({ kind: 'signal', signal, status: 'confirmed' })}
                                >
                                  Confirm
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  disabled={lockedByOther}
                                  title={lockedByOther ? `In Review by ${lockedByName}` : undefined}
                                  onClick={() => setDialog({ kind: 'signal', signal, status: 'dismissed' })}
                                >
                                  Dismiss
                                </button>
                              </div>
                            ) : (
                              <StatusPill tone={signal.status === 'open' ? 'amber' : 'emerald'}>
                                {signal.status.toUpperCase()}
                              </StatusPill>
                            )}
                          </div>
                        ))}
                        {selected.strikes.map((strike) => (
                          <div key={strike.id} className={`adm-linked-flag ${strike.status !== 'active' ? 'resolved' : ''}`}>
                            <div>
                              <span className="ai-dc-chip danger">
                                <Gavel size={11} /> {strike.strike_type.replace(/_/g, ' ')} strike · {strike.points} pt
                              </span>
                              <strong>{(data?.usernames[strike.player_id]) || 'Player'}</strong>
                              <span>{strike.reason}</span>
                              <em>issued {relativeTime(timeMs(strike.created_at))}</em>
                            </div>
                            <StatusPill tone={strike.status === 'active' ? 'crimson' : 'emerald'}>
                              {strike.status.toUpperCase()}
                            </StatusPill>
                          </div>
                        ))}
                        {selected.legacyFlagged
                          .filter((f) => !selected.signals.some((s) => s.signal_type === f))
                          .map((flag) => (
                            <div key={flag} className="adm-linked-flag">
                              <div>
                                <span className="ai-dc-chip warn">
                                  <TriangleAlert size={11} /> {flag.replace(/_/g, ' ')}
                                </span>
                                <strong>Legacy flagged signal</strong>
                                <span>Carried from the original dispute report.</span>
                              </div>
                            </div>
                          ))}
                      </div>
                    )}
                  </div>
                </div>

                {lockedByOther && (
                  <div className="ai-dc-lock-banner" role="status">
                    <Lock size={15} />
                    <div>
                      <strong>
                        In Review by {lockedByName}
                        <em>{formatLockRemaining(lockRemaining)} remaining</em>
                      </strong>
                      <span>
                        Resolution buttons are disabled while another staff member holds this case. The lock auto-releases
                        after 10 minutes of inactivity
                        {canTakeOver
                          ? '. Manager/Owner can use Take Over Case (logged to the Audit Log).'
                          : '. Ask a Manager or Owner to take over if it is urgent.'}
                      </span>
                    </div>
                  </div>
                )}
                {lockedByMe && (
                  <div className="ai-dc-lock-banner mine" role="status">
                    <UserCheck size={15} />
                    <div>
                      <strong>
                        In Review by You ({lockedByName})
                        <em>lock refreshes every 60 s · {formatLockRemaining(lockRemaining)} remaining</em>
                      </strong>
                      <span>You claimed this case. A heartbeat keeps the 10-minute lock alive while this tab stays open.</span>
                    </div>
                  </div>
                )}
                <div className="glass-panel adm-action-bar ai-dc-action-bar">
                  <div>
                    <span className="eyebrow">RESOLUTION + STRIKE</span>
                    <strong>
                      {isActiveCase(selected)
                        ? lockedByOther
                          ? `Locked — In Review by ${lockedByName}`
                          : 'Rule on this AI fact-check case'
                        : 'Case closed'}
                    </strong>
                    <em>
                      {lockedByOther
                        ? canTakeOver
                          ? 'Take Over Case reassigns the review lock to you and writes the override to the Audit Log. Every decision is audit-logged.'
                          : 'Another staff member is reviewing this case. Resolution buttons unlock when they release it or the 10-minute lock expires.'
                        : canResolveNow
                          ? 'Every decision writes before/after state, actor, role, reason and timestamp to the staff Audit Log. Manual awards do not issue a strike; the 1-click AI verdict issues a false-report strike to the liar automatically.'
                          : 'Your role can view cases but not resolve them. Support/Manager/Owner with disputes.resolve can act.'}
                    </em>
                  </div>
                  {isActiveCase(selected) && canResolveNow && selected.settlement && canAwardSelected && (
                    <div className="adm-action-buttons adm-dispute-actions ai-dc-actions">
                      <button
                        type="button"
                        className="btn btn-emerald-outline btn-sm"
                        disabled={lockedByOther}
                        title={lockedByOther ? `In Review by ${lockedByName}` : undefined}
                        onClick={() => setDialog({ kind: 'award', item: selected, slot: 'player1' })}
                      >
                        <Gavel size={14} /> Award Match to Player/Team A — {awardName(selected, 'player1')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-emerald-outline btn-sm"
                        disabled={lockedByOther}
                        title={lockedByOther ? `In Review by ${lockedByName}` : undefined}
                        onClick={() => setDialog({ kind: 'award', item: selected, slot: 'player2' })}
                      >
                        <Gavel size={14} /> Award Match to Player/Team B — {awardName(selected, 'player2')}
                      </button>
                      {selected.playerA.id && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm ai-dc-strike-btn"
                          disabled={lockedByOther}
                          title={lockedByOther ? `In Review by ${lockedByName}` : undefined}
                          onClick={() => setDialog({ kind: 'strike', item: selected, slot: 'player1' })}
                        >
                          <ShieldAlert size={14} /> False-Report Strike → {selected.playerA.username}
                        </button>
                      )}
                      {selected.playerB.id && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm ai-dc-strike-btn"
                          disabled={lockedByOther}
                          title={lockedByOther ? `In Review by ${lockedByName}` : undefined}
                          onClick={() => setDialog({ kind: 'strike', item: selected, slot: 'player2' })}
                        >
                          <ShieldAlert size={14} /> False-Report Strike → {selected.playerB.username}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </Panel>

      <Panel
        eyebrow="ANTI-CHEAT SIGNALS // LIVE EVENTSUB + HELIX + AI VISION + STRIKES"
        title="Anti-Cheat Queue"
        subtitle="Live stream.offline events, Deleted VOD (404) checks, POST /helix/clips records and false-report strikes from the AI referee pipeline — plus the existing Duplicate device and New-account warning signals."
        actions={<StatusPill tone={openQueueCount ? 'amber' : 'emerald'}>{openQueueCount} OPEN</StatusPill>}
        className="adm-flags-panel ai-dc-flags-panel"
      >
        {queue.length === 0 ? (
          <EmptyState icon={Radio} title="No anti-cheat signals." hint="Signals appear as Twitch EventSub, Helix and AI Vision checks fire." />
        ) : (
          <div className="adm-flag-list">
            {queue.map((entry) => (
              <div key={entry.id} className={`adm-flag-row ${entry.resolved ? 'resolved' : ''}`}>
                <div className="adm-flag-main">
                  <FlagChip entry={entry} />
                  <strong>{entry.username}</strong>
                  <span>{entry.detail}</span>
                  <em>
                    {entry.sourceLabel} · {relativeTime(entry.createdAt)}
                    {entry.severity ? ` · severity ${entry.severity}` : ''}
                    {entry.caseId ? ` · case ${shortCase(entry.caseId)}` : ''}
                  </em>
                </div>
                <div className="adm-flag-actions">
                  {entry.url && (
                    <a href={entry.url} target="_blank" rel="noreferrer" className="btn btn-ghost btn-sm">
                      View clip <ArrowUpRight size={13} />
                    </a>
                  )}
                  {entry.realSignalId && !entry.resolved && canResolveNow && (
                    <>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          const signal = data?.signals.find((s) => s.id === entry.realSignalId);
                          if (signal) setDialog({ kind: 'signal', signal, status: 'confirmed' });
                        }}
                      >
                        Confirm
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          const signal = data?.signals.find((s) => s.id === entry.realSignalId);
                          if (signal) setDialog({ kind: 'signal', signal, status: 'dismissed' });
                        }}
                      >
                        Dismiss
                      </button>
                    </>
                  )}
                  {entry.localFlagId && !entry.resolved && canResolveNow && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={Boolean(busySignals[entry.localFlagId])}
                      onClick={() => void reviewLocalFlag(entry.localFlagId as string)}
                    >
                      Resolve
                    </button>
                  )}
                  {entry.resolved && <StatusPill tone="emerald">{entry.statusLabel || 'RESOLVED'}</StatusPill>}
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>

      <ReasonDialog
        open={dialogOpen}
        title={dialogTitle}
        description={dialogDescription}
        confirmLabel={
          dialog?.kind === 'verdict'
            ? 'Apply AI Verdict'
            : dialog?.kind === 'award'
              ? 'Confirm & finalize'
              : dialog?.kind === 'signal'
                ? `${dialog.status === 'confirmed' ? 'Confirm' : dialog.status === 'dismissed' ? 'Dismiss' : 'Resolve'} signal`
                : dialog?.kind === 'takeover'
                  ? 'Take Over Case'
                  : 'Issue false-report strike'
        }
        tone={dialog?.kind === 'strike' ? 'danger' : 'primary'}
        requireReason={dialog?.kind !== 'verdict'}
        placeholder={
          dialog?.kind === 'verdict'
            ? 'Optional note for the audit log (defaults to the AI Fact-Checker summary).'
            : dialog?.kind === 'strike'
              ? 'Why is this false-report strike being issued? Written to the audit log.'
              : dialog?.kind === 'takeover'
                ? 'Why are you taking over this case? Written to the Audit Log with the before/after lock state.'
                : 'Reason for this staff action (written to the audit log).'
        }
        onConfirm={handleConfirm}
        onClose={() => setDialog(null)}
      />
    </div>
  );
}
