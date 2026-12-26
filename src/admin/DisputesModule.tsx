import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Ban,
  CheckCircle2,
  ExternalLink,
  FileImage,
  Gavel,
  Lock,
  MessageSquare,
  Radio,
  RotateCcw,
  ShieldAlert,
  TriangleAlert,
  Video,
  Wallet,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import type {
  AntiCheatFlag,
  AntiCheatFlagType,
  DisputeCase,
  DisputeDrawerAction,
  DisputeParty,
  DisputeResolution,
  Enforcement,
} from '../types';
import { evidencePreviewUri } from '../lib/platform';
import { formatDateTime, money, relativeTime } from '../lib/format';
import { staffActor } from '../lib/staffOps';
import { twitchChannelUrl, twitchHandleFor } from '../lib/twitch';
import { ROLE_META } from '../lib/rbac';
import { Avatar, Modal, ModalClose } from '../components/ui';
import { computeDisputeAwardLedger, previewCheaterAction } from '../lib/disputeLedger';
import { EmptyState, Panel, ReasonDialog, StatusPill, type AdmTone } from './AdminUi';
import { DisputeResolveDrawer } from './DisputeResolveDrawer';
import { TwitchDisputeReview } from './TwitchDisputeReview';
import { AiDisputeConsole } from './AiDisputeConsole';

const FLAG_LABEL: Record<AntiCheatFlagType, string> = {
  stream_offline: 'Twitch stream.offline',
  deleted_vod: 'Deleted VOD',
  new_account: 'New-account warning',
  clip_created: 'Clip created',
  clip_missing: 'Clip missing',
  duplicate_device: 'Duplicate device',
};

const STATUS_META: Record<DisputeCase['status'], { label: string; tone: AdmTone }> = {
  open: { label: 'OPEN', tone: 'amber' },
  escalated: { label: 'ESCALATED TO MANAGER', tone: 'violet' },
  resolved: { label: 'RESOLVED', tone: 'emerald' },
  voided: { label: 'VOIDED · REFUNDED', tone: 'cyan' },
};

function twitchEmbed(url: string): string | null {
  if (typeof window === 'undefined' || !url) return null;
  const parent = window.location.hostname;
  const video = url.match(/videos\/(\d+)/);
  if (video) {
    return `https://player.twitch.tv/?video=${video[1]}&parent=${parent}&autoplay=false`;
  }
  const clip = url.match(/clips\.twitch\.tv\/([\w-]+)/) ?? url.match(/twitch\.tv\/\w+\/clip\/([\w-]+)/);
  if (clip) {
    return `https://clips.twitch.tv/embed?clip=${clip[1]}&parent=${parent}&autoplay=false`;
  }
  return null;
}

function FlagChip({ type }: { type: AntiCheatFlagType }) {
  const danger = type === 'stream_offline' || type === 'deleted_vod' || type === 'clip_missing' || type === 'duplicate_device';
  return (
    <span className={`adm-flag-chip ${danger ? 'danger' : 'warn'}`}>
      <TriangleAlert size={11} />
      {FLAG_LABEL[type]}
    </span>
  );
}

function EvidenceColumn({
  side,
  party,
  dispute,
  flags,
}: {
  side: 'A' | 'B';
  party: DisputeParty;
  dispute: DisputeCase;
  flags: AntiCheatFlag[];
}) {
  const accent = side === 'A' ? '#ff4655' : '#e5a93b';
  const safeUrl = party.vodUrl || dispute.vodUrl;
  const embed = twitchEmbed(safeUrl);
  const liveHandle = twitchHandleFor(party);
  const liveStreamUrl = twitchChannelUrl(liveHandle);
  const playerFlags = flags.filter(
    (flag) => !flag.resolved && flag.username.toLowerCase() === party.username.toLowerCase(),
  );
  const files = dispute.evidenceFiles;

  return (
    <div className={`adm-evidence-col side-${side.toLowerCase()}`}>
      <header className="adm-evidence-head">
        <Avatar name={party.username} accent={accent} size={40} />
        <div className="adm-evidence-who">
          <span className="eyebrow">PLAYER {side}</span>
          <strong>{party.username}</strong>
          <em>
            SR {party.sr} · Reported score {party.score ?? '—'}
            {party.accountAgeDays !== undefined ? ` · Account ${party.accountAgeDays}d old` : ''}
          </em>
          <a
            className="adm-evidence-twitch"
            href={liveStreamUrl}
            target="_blank"
            rel="noreferrer"
          >
            <Radio size={11} /> twitch.tv/{liveHandle}
          </a>
        </div>
        <div className="adm-evidence-flags">
          {playerFlags.map((flag) => (
            <FlagChip key={flag.id} type={flag.type} />
          ))}
        </div>
      </header>

      <div className="adm-vod-frame">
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
            <strong>No embeddable Twitch VOD</strong>
            <span>Open the submitted link in a new tab to review the footage.</span>
          </div>
        )}
        <span className="adm-vod-tag">
          <Radio size={12} /> VOD // {party.username}
        </span>
      </div>

      <div className="adm-vod-links">
        <span>
          Submitted VOD: <code>{safeUrl || 'none'}</code>
        </span>
        <span>
          Timestamp: <strong>{side === 'A' ? dispute.vodTimestamp : party.vodUrl ? dispute.vodTimestamp : '—'}</strong>
        </span>
        {safeUrl && (
          <a href={safeUrl} target="_blank" rel="noreferrer" className="adm-inline-link">
            Open on Twitch <ArrowUpRight size={13} />
          </a>
        )}
        <a
          href={liveStreamUrl}
          target="_blank"
          rel="noreferrer"
          className="btn btn-ghost btn-sm adm-open-live-btn"
        >
          <ExternalLink size={13} /> Open Live Stream ↗
        </a>
      </div>

      <div className="adm-shots">
        <span className="field-label">
          <FileImage size={13} /> UPLOADED SCREENSHOTS // CASE EVIDENCE ({files.length})
        </span>
        <div className="adm-shots-grid">
          {files.map((file) => (
            <figure key={file.name} className="adm-shot">
              <img
                src={evidencePreviewUri(file.name, `${party.username} · ${Math.max(1, Math.round(file.size / 1024))} KB`, accent)}
                alt={`Uploaded case proof for ${party.username}: ${file.name}`}
                loading="lazy"
              />
              <figcaption>{file.name}</figcaption>
            </figure>
          ))}
          {files.length === 0 && (
            <span className="adm-shots-empty">No screenshots attached to this case.</span>
          )}
        </div>
      </div>
    </div>
  );
}

type DialogState =
  | { kind: 'dispute'; dispute: DisputeCase; action: DisputeResolution | 'escalate' }
  | { kind: 'enforce'; flag: AntiCheatFlag; type: Enforcement['type'] }
  | null;

export function DisputesModule({
  focusCaseId = null,
  focusNonce = null,
}: {
  focusCaseId?: string | null;
  focusNonce?: string | null;
}) {
  const { db, viewRole, allowed, resolveDispute, confirmCheater, reviewFlag, issueEnforcement, claimLocalDispute } = useApp();
  const backend = useBackend();
  const liveBackend = backend.ready && backend.signedIn;
  const [filter, setFilter] = useState<'queue' | 'closed' | 'all'>('queue');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [drawer, setDrawer] = useState<{ disputeId: string; action: DisputeDrawerAction } | null>(null);
  const [cheater, setCheater] = useState<{ dispute: DisputeCase; side: 'A' | 'B' } | null>(null);
  const [cheaterReason, setCheaterReason] = useState('');
  const [cheaterError, setCheaterError] = useState('');
  const [cheaterBusy, setCheaterBusy] = useState(false);

  const openCheater = (dispute: DisputeCase) => {
    setCheater({ dispute, side: 'A' });
    setCheaterReason('');
    setCheaterError('');
    setCheaterBusy(false);
  };
  const submitCheater = () => {
    if (!cheater || cheaterBusy) return;
    if (cheaterReason.trim().length < 3) {
      setCheaterError('Add a short confirmation note (at least 3 characters). Every custody action is audited.');
      return;
    }
    setCheaterBusy(true);
    const result = confirmCheater(cheater.dispute.id, cheater.side, cheaterReason.trim());
    setCheaterBusy(false);
    if (!result.ok) {
      setCheaterError(result.error ?? 'The cheater confirmation failed.');
      return;
    }
    setCheater(null);
  };

  const disputes = useMemo(
    () =>
      [...db.disputes].sort((a, b) => {
        const rank = (item: DisputeCase) => (item.status === 'escalated' ? 0 : item.status === 'open' ? 1 : 2);
        return rank(a) - rank(b) || b.openedAt - a.openedAt;
      }),
    [db.disputes],
  );

  const activeQueue = disputes.filter((item) => item.status === 'open' || item.status === 'escalated');
  const closedList = disputes.filter((item) => item.status === 'resolved' || item.status === 'voided');
  const filtered = filter === 'queue' ? activeQueue : filter === 'closed' ? closedList : disputes;
  const selected = filtered.find((item) => item.id === selectedId) ?? filtered[0] ?? null;

  const flags = [...db.antiCheatFlags].sort(
    (a, b) => Number(a.resolved) - Number(b.resolved) || b.createdAt - a.createdAt,
  );
  const unresolvedFlags = flags.filter((flag) => !flag.resolved);

  const selectedFlags = selected
    ? db.antiCheatFlags.filter(
        (flag) =>
          flag.disputeId === selected.id ||
          (flag.matchId && flag.matchId === selected.matchId) ||
          (selected.flags.includes(flag.type) && flag.username.toLowerCase() === selected.playerA.username.toLowerCase()) ||
          (selected.flags.includes(flag.type) && flag.username.toLowerCase() === selected.playerB.username.toLowerCase()),
      )
    : [];

  const canResolveSelected =
    Boolean(selected) &&
    allowed('disputes.resolve') &&
    ((selected!.status === 'open' && viewRole !== 'player') ||
      (selected!.status === 'escalated' && (viewRole === 'manager' || viewRole === 'owner')));

  const drawerDispute = drawer ? disputes.find((item) => item.id === drawer.disputeId) ?? null : null;
  // A sandbox claim lock lasts 10 minutes. Only label the lock as "auto-claimed from the
  // staff card" when this visit came from that card and the active lock is held by me.
  const claimActive =
    Boolean(selected?.claimedBy) &&
    Boolean(selected?.claimedAt) &&
    (selected?.status === 'open' || selected?.status === 'escalated') &&
    Date.now() - (selected?.claimedAt ?? 0) < 10 * 60_000;
  const claimIsAuto =
    claimActive && focusCaseId === selected?.id && selected?.claimedBy === staffActor(db, db.viewRole).id;
  const canEscalate = Boolean(selected) && selected!.status === 'open' && allowed('disputes.escalate');
  const canEnforce = allowed('enforcement.manage');
  const canFlagAction = allowed('disputes.resolve') || canEnforce;
  const cheaterPreview = cheater ? previewCheaterAction(db, cheater.dispute, cheater.side) : null;

  // Staff-only dispute card jump link (/admin?tab=disputes&case=<id>&t=<nonce>):
  // open the exact sandbox case and auto-claim/lock it for the reviewing staff member.
  // (Live signed-in staff are handled by AiDisputeConsole's focus effect + claim RPC.)
  const lastFocusRef = useRef<string | null>(null);
  useEffect(() => {
    if (liveBackend || !focusCaseId) return;
    const nonceKey = `${focusCaseId}:${focusNonce ?? ''}`;
    if (lastFocusRef.current === nonceKey) return;
    if (!db.disputes.some((item) => item.id === focusCaseId)) return;
    lastFocusRef.current = nonceKey;
    setFilter('all');
    setSelectedId(focusCaseId);
    claimLocalDispute(focusCaseId);
    const timer = window.setTimeout(() => {
      document
        .querySelector(`[data-dispute-id="${focusCaseId}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [claimLocalDispute, db.disputes, focusCaseId, focusNonce, liveBackend]);

  // Signed-in live staff get the real Supabase AI dispute console (which keeps
  // the full layout: sidebar, case header, VOD viewers, chat, linked flags,
  // resolution + strike buttons and the bottom anti-cheat queue). The local
  // demo queue stays below when the backend is not live/signed in.
  if (liveBackend) {
    return (
      <div className="adm-disputes">
        <TwitchDisputeReview />
        <AiDisputeConsole localFlags={db.antiCheatFlags} focusCaseId={focusCaseId} focusNonce={focusNonce} />
      </div>
    );
  }

  if (disputes.length === 0) {
    return (
      <>
        <TwitchDisputeReview />
        <AiDisputeConsole localFlags={db.antiCheatFlags} focusCaseId={focusCaseId} focusNonce={focusNonce} />
        <Panel eyebrow="DISPUTE & ANTI-CHEAT QUEUE" title="No dispute cases yet">
          <EmptyState icon={Gavel} title="The queue is clear." hint="Disputed H2H matches appear here in real time." />
        </Panel>
      </>
    );
  }

  const dialogOpen = dialog !== null;
  const dialogTitle =
    dialog?.kind === 'dispute'
      ? dialog.dispute.tournamentId && !dialog.dispute.bracketMatchId
        ? 'Resolve tournament dispute report'
        : dialog.action === 'award_a'
          ? `Award Match to Player/Team A — ${dialog.dispute.playerA.username}`
          : dialog.action === 'award_b'
            ? `Award Match to Player/Team B — ${dialog.dispute.playerB.username}`
            : dialog.action === 'void_refund'
              ? 'Void match & refund both players'
              : 'Escalate dispute to Manager'
      : dialog?.kind === 'enforce'
        ? `${dialog.type === 'ban' ? 'Ban' : dialog.type === 'suspend' ? 'Suspend 7 days' : 'Warn'} ${dialog.flag.username}`
        : '';

  const dialogDescription =
    dialog?.kind === 'dispute'
      ? dialog.dispute.tournamentId && !dialog.dispute.bracketMatchId
        ? 'Closing this report resolves the tournament dispute. Bracket winners advance as soon as scores are confirmed.'
        : dialog.action === 'void_refund'
          ? `Both entries (${money(dialog.dispute.entryFee)} each) are refunded and the match is voided. Linked anti-cheat flags are resolved.`
          : dialog.action === 'escalate'
            ? 'The case moves to the Manager override queue. Support Agents cannot resolve an escalated case.'
            : (() => {
                const side = dialog.action === 'award_a' ? 'A' : 'B';
                const preview = computeDisputeAwardLedger(db, dialog.dispute, side);
                return `Award Match to Player/Team ${side}. ${preview.summary} ${preview.winnerIsUser ? 'Player Inspector “Max Eligible Right Now” updates immediately. ' : ''}The Audit Log records the exact ledger adjustment.`;
              })()
      : dialog?.kind === 'enforce'
        ? `Anti-cheat flag: ${dialog.flag.detail}`
        : '';

  const handleConfirm = (reason: string): string | null => {
    if (!dialog) return null;
    if (dialog.kind === 'dispute') {
      const result = resolveDispute(dialog.dispute.id, dialog.action, reason);
      return result.ok ? null : result.error ?? 'The action failed.';
    }
    const result = issueEnforcement(
      {
        username: dialog.flag.username,
        type: dialog.type,
        reason: `Anti-cheat flag: ${dialog.flag.detail}`,
        days: dialog.type === 'suspend' ? 7 : undefined,
      },
      reason,
    );
    return result.ok ? null : result.error ?? 'The enforcement failed.';
  };

  return (
    <div className="adm-disputes">
      <TwitchDisputeReview />
      <AiDisputeConsole localFlags={db.antiCheatFlags} focusCaseId={focusCaseId} focusNonce={focusNonce} />

      <div className="adm-queue-bar">
        <div className="adm-chip-row" role="tablist" aria-label="Dispute queue filter">
          {(
            [
              ['queue', `Active queue (${activeQueue.length})`],
              ['closed', `Resolved (${closedList.length})`],
              ['all', `All (${disputes.length})`],
            ] as Array<[typeof filter, string]>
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
          {unresolvedFlags.length} open anti-cheat flag{unresolvedFlags.length === 1 ? '' : 's'} · side-by-side VOD
          evidence, screenshots and chat logs
        </span>
      </div>

      {filtered.length === 0 ? (
        <Panel>
          <EmptyState
            icon={CheckCircle2}
            title={filter === 'closed' ? 'No resolved disputes yet.' : 'Nothing in the active queue.'}
            hint="Switch to All to review closed cases."
          />
        </Panel>
      ) : (
        <div className="adm-dispute-layout">
          <aside className="adm-case-list" role="listbox" aria-label="Dispute cases">
            {filtered.map((item) => {
              const meta = STATUS_META[item.status];
              const itemFlags = db.antiCheatFlags.filter(
                (flag) => !flag.resolved && (flag.disputeId === item.id || flag.matchId === item.matchId),
              );
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected?.id === item.id}
                  data-dispute-id={item.id}
                  className={`adm-case-item ${selected?.id === item.id ? 'active' : ''}`}
                  onClick={() => setSelectedId(item.id)}
                >
                  <div className="adm-case-item-top">
                    <StatusPill tone={meta.tone}>{meta.label}</StatusPill>
                    <em>{relativeTime(item.openedAt)}</em>
                  </div>
                  <strong>
                    {item.playerA.username} <i>vs</i> {item.playerB.username}
                  </strong>
                  <span className="adm-case-item-sub">
                    {item.id} · {item.game} · {item.format}
                  </span>
                  <div className="adm-case-item-foot">
                    <span>Prize pool {money(item.pot)}</span>
                    {itemFlags.length > 0 && (
                      <span className="adm-flag-count">
                        <TriangleAlert size={11} /> {itemFlags.length} flag{itemFlags.length === 1 ? '' : 's'}
                      </span>
                    )}
                  </div>
                </button>
              );
            })}
          </aside>

          {selected && (
            <div className="adm-case-detail">
              <Panel
                eyebrow={`CASE ${selected.id} // ${selected.game.toUpperCase()} · ${selected.format.toUpperCase()}`}
                title={`${selected.playerA.username} vs ${selected.playerB.username}`}
                actions={
                  <>
                    {claimActive && (
                      <StatusPill tone="violet">
                        <Lock size={11} /> CLAIMED · {selected.claimedByName}
                      </StatusPill>
                    )}
                    <StatusPill tone={STATUS_META[selected.status].tone}>{STATUS_META[selected.status].label}</StatusPill>
                  </>
                }
                className="adm-case-panel"
              >
                <div className="adm-case-facts">
                  <div>
                    <span>OPENED</span>
                    <strong>{formatDateTime(selected.openedAt)}</strong>
                  </div>
                  <div>
                    <span>ENTRY FEE</span>
                    <strong>{money(selected.entryFee)} each</strong>
                  </div>
                  <div>
                    <span>DISPUTED PRIZE POOL</span>
                    <strong>{money(selected.pot)}</strong>
                  </div>
                  <div>
                    <span>REPORTED SCORE</span>
                    <strong>
                      {selected.playerA.score ?? '—'} – {selected.playerB.score ?? '—'}
                    </strong>
                  </div>
                </div>

                <div className="adm-case-reason">
                  <span className="eyebrow">DISPUTE REASON</span>
                  <strong>{selected.reason}</strong>
                  <p>{selected.details}</p>
                  {claimActive && (
                    <span className="adm-linked-note">
                      <Lock size={13} />{' '}
                      {claimIsAuto
                        ? `Auto-claimed and locked for ${selected.claimedByName} — opened from the internal staff-only dispute card.`
                        : `Locked by ${selected.claimedByName} — dispute review in progress.`}{' '}
                      Case ID {selected.id}.
                    </span>
                  )}
                  {selected.isUserMatch && (
                    <span className="adm-linked-note">
                      <ShieldAlert size={13} />{' '}
                      {selected.tournamentId && selected.bracketMatchId
                        ? 'Linked to a tournament bracket match — awarding the winner advances the bracket and finalizes the tournament when the final is decided; voiding resets the match room for a replay.'
                        : 'Linked to the demo player’s match — resolution updates the player wallet, match status and Skill Rating live.'}
                    </span>
                  )}
                </div>

                {(selected.status === 'resolved' || selected.status === 'voided') && (
                  <div className="adm-resolution-banner">
                    <CheckCircle2 size={18} />
                    <div>
                      <strong>
                        {selected.resolution === 'confirm_cheater'
                          ? `Confirm Cheater — ${selected.cheaterUsername ?? 'Player'} banned & ${money(selected.forfeitedAmount ?? 0)} forfeited`
                          : selected.resolution === 'award_a' || selected.resolution === 'award_a_penalize_b'
                            ? `${selected.playerA.username} awarded the match`
                            : selected.resolution === 'award_b' || selected.resolution === 'award_b_penalize_a'
                              ? `${selected.playerB.username} awarded the match`
                              : 'Match voided · both entries refunded'}
                      </strong>
                      <span>
                        {selected.resolutionNote || 'No note recorded.'} — {selected.resolvedBy || 'Staff'}
                        {selected.resolvedByRole ? ` (${ROLE_META[selected.resolvedByRole]?.short ?? selected.resolvedByRole})` : ''}
                        {selected.resolvedAt ? ` · ${formatDateTime(selected.resolvedAt)}` : ''}
                      </span>
                      {selected.ledgerSummary && (
                        <em className="adm-resolution-ledger">LEDGER: {selected.ledgerSummary}</em>
                      )}
                    </div>
                  </div>
                )}
              </Panel>

              <div className="adm-evidence-grid">
                <EvidenceColumn side="A" party={selected.playerA} dispute={selected} flags={selectedFlags} />
                <EvidenceColumn side="B" party={selected.playerB} dispute={selected} flags={selectedFlags} />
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
                            · {formatDateTime(message.at)}
                          </em>
                        </span>
                        <p>{message.body}</p>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="glass-panel adm-subpanel">
                  <span className="eyebrow">
                    <TriangleAlert size={12} /> LINKED ANTI-CHEAT FLAGS
                  </span>
                  {selectedFlags.length === 0 ? (
                    <span className="adm-shots-empty">No anti-cheat flags are linked to this case.</span>
                  ) : (
                    <div className="adm-linked-flags">
                      {selectedFlags.map((flag) => (
                        <div key={flag.id} className={`adm-linked-flag ${flag.resolved ? 'resolved' : ''}`}>
                          <div>
                            <FlagChip type={flag.type} />
                            <strong>{flag.username}</strong>
                            <span>{flag.detail}</span>
                            <em>
                              {flag.source} · {relativeTime(flag.createdAt)}
                              {flag.url ? ' · clip attached' : ''}
                            </em>
                          </div>
                          {!flag.resolved && canFlagAction && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => reviewFlag(flag.id, true)}
                            >
                              Mark resolved
                            </button>
                          )}
                          {flag.resolved && <StatusPill tone="emerald">RESOLVED</StatusPill>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="glass-panel adm-action-bar">
                <div>
                  <span className="eyebrow">RESOLUTION</span>
                  <strong>
                    {selected.status === 'open'
                      ? 'Rule on this dispute'
                      : selected.status === 'escalated'
                        ? viewRole === 'manager' || viewRole === 'owner'
                          ? 'Manager override required'
                          : 'Escalated to a Manager — awaiting override'
                        : 'Case closed'}
                  </strong>
                  <em>
                    {viewRole === 'support'
                      ? 'Support Agents can rule on open cases or escalate. Withdrawals and settings stay locked.'
                      : 'Every decision writes before/after state, actor, role, reason and timestamp to the audit log.'}
                  </em>
                </div>
                {canResolveSelected && (selected.tournamentId && !selected.bracketMatchId ? (
                  <div className="adm-action-buttons adm-dispute-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => setDialog({ kind: 'dispute', dispute: selected, action: 'void_refund' })}
                    >
                      <Gavel size={14} /> Resolve Audit Report &amp; Release Hold
                    </button>
                  </div>
                ) : (
                  <div className="adm-action-buttons adm-dispute-actions">
                    <button
                      type="button"
                      className="btn btn-emerald-outline btn-sm"
                      onClick={() => setDrawer({ disputeId: selected.id, action: 'award_a_penalize_b' })}
                    >
                      <Gavel size={14} /> Award Win to {selected.playerA.username} + Issue False-Report Strike to{' '}
                      {selected.playerB.username}
                    </button>
                    <button
                      type="button"
                      className="btn btn-emerald-outline btn-sm"
                      onClick={() => setDrawer({ disputeId: selected.id, action: 'award_b_penalize_a' })}
                    >
                      <Gavel size={14} /> Award Win to {selected.playerB.username} + Issue False-Report Strike to{' '}
                      {selected.playerA.username}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setDrawer({ disputeId: selected.id, action: 'void_refund' })}
                    >
                      <RotateCcw size={14} /> Void &amp; 100% Refund Both (No Strike)
                    </button>
                    {canEnforce && !selected.tournamentId && (
                      <button
                        type="button"
                        className="btn adm-btn-danger-ghost btn-sm"
                        onClick={() => openCheater(selected)}
                      >
                        <Ban size={14} /> Confirm Cheater — Ban &amp; Forfeit Balance
                      </button>
                    )}
                    <div className="adm-dispute-secondary">
                      <span>Award without false-report strike:</span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setDialog({ kind: 'dispute', dispute: selected, action: 'award_a' })}
                      >
                        Award Match to Player/Team A — {selected.playerA.username}
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setDialog({ kind: 'dispute', dispute: selected, action: 'award_b' })}
                      >
                        Award Match to Player/Team B — {selected.playerB.username}
                      </button>
                      {canEscalate && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => setDialog({ kind: 'dispute', dispute: selected, action: 'escalate' })}
                        >
                          <ArrowUpRight size={14} /> Escalate to Manager
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      <Panel
        eyebrow="ANTI-CHEAT SIGNALS // TWITCH EVENTSUB + HELIX"
        title="Anti-Cheat Queue"
        subtitle="stream.offline events, deleted VOD alerts, @helix/clips evidence and new-account warnings. Suspend or ban flagged players (Manager/Owner)."
        actions={<StatusPill tone={unresolvedFlags.length ? 'amber' : 'emerald'}>{unresolvedFlags.length} OPEN</StatusPill>}
        className="adm-flags-panel"
      >
        {flags.length === 0 ? (
          <EmptyState icon={Radio} title="No anti-cheat signals." />
        ) : (
          <div className="adm-flag-list">
            {flags.map((flag) => (
              <div key={flag.id} className={`adm-flag-row ${flag.resolved ? 'resolved' : ''}`}>
                <div className="adm-flag-main">
                  <FlagChip type={flag.type} />
                  <strong>{flag.username}</strong>
                  <span>{flag.detail}</span>
                  <em>
                    {flag.source === 'twitch_eventsub'
                      ? 'Twitch EventSub'
                      : flag.source === 'helix_api'
                        ? 'Twitch Helix API'
                        : 'System'}{' '}
                    · {relativeTime(flag.createdAt)}
                    {flag.matchId ? ` · match ${flag.matchId}` : ''}
                    {flag.disputeId ? ` · case ${flag.disputeId}` : ''}
                  </em>
                </div>
                <div className="adm-flag-actions">
                  {flag.url && (
                    <a href={flag.url} target="_blank" rel="noreferrer" className="btn btn-ghost btn-sm">
                      View clip <ArrowUpRight size={13} />
                    </a>
                  )}
                  {!flag.resolved && canFlagAction && (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => reviewFlag(flag.id, true)}>
                      Resolve
                    </button>
                  )}
                  {!flag.resolved && canEnforce && (
                    <>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setDialog({ kind: 'enforce', flag, type: 'suspend' })}
                      >
                        Suspend 7d
                      </button>
                      <button
                        type="button"
                        className="btn btn-adm-danger btn-sm"
                        onClick={() => setDialog({ kind: 'enforce', flag, type: 'ban' })}
                      >
                        Ban
                      </button>
                    </>
                  )}
                  {flag.resolved && <StatusPill tone="emerald">RESOLVED</StatusPill>}
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>

      <DisputeResolveDrawer
        dispute={drawerDispute}
        action={drawer?.action ?? null}
        onSelectAction={(action) => setDrawer((prev) => (prev ? { ...prev, action } : prev))}
        onClose={() => setDrawer(null)}
      />

      <ReasonDialog
        open={dialogOpen}
        title={dialogTitle}
        description={dialogDescription}
        confirmLabel={
          dialog?.kind === 'dispute'
            ? dialog.dispute.tournamentId && !dialog.dispute.bracketMatchId
              ? 'Resolve report & release hold'
              : dialog.action === 'award_a' || dialog.action === 'award_b'
                ? 'Confirm award & settle escrow'
                : dialog.action === 'void_refund'
                  ? 'Void match & refund both'
                  : 'Escalate to Manager'
            : dialog?.type === 'ban'
              ? 'Ban player'
              : dialog?.type === 'suspend'
                ? 'Suspend 7 days'
                : 'Issue warning'
        }
        tone={
          dialog?.kind === 'enforce' && (dialog.type === 'ban' || dialog.type === 'suspend')
            ? 'danger'
            : dialog?.kind === 'dispute' && dialog.action === 'void_refund'
              ? 'danger'
              : 'primary'
        }
        onConfirm={handleConfirm}
        onClose={() => setDialog(null)}
      />

      <Modal
        open={Boolean(cheater && cheaterPreview)}
        onClose={() => {
          if (!cheaterBusy) setCheater(null);
        }}
        size="md"
        labelledBy="adm-cheater-title"
        className="adm-reason-modal adm-cheater-modal"
      >
        {cheater && cheaterPreview && (
          <div className="adm-reason adm-cheater">
            <ModalClose
              onClose={() => {
                if (!cheaterBusy) setCheater(null);
              }}
            />
            <span className="adm-reason-icon danger">
              <Ban size={20} />
            </span>
            <span className="eyebrow">DISPUTES → LEDGER &amp; CUSTODY // OWNER / MANAGER</span>
            <h2 id="adm-cheater-title">Confirm Cheater — Ban &amp; Forfeit Balance</h2>
            <p className="adm-reason-desc">
              Choose the player confirmed to have cheated. The match escrow settles for the opponent,
              the account is frozen, open withdrawals are auto-cancelled, and the remaining balance moves
              to TOS-Forfeited Fraud/Cheat Balances in Treasury &amp; CPA Tax.
            </p>
            <div className="adm-cheater-sides" role="radiogroup" aria-label="Player confirmed to have cheated">
              {(['A', 'B'] as const).map((side) => {
                const party = side === 'A' ? cheater.dispute.playerA : cheater.dispute.playerB;
                return (
                  <label key={side} className={`adm-cheater-side ${cheater.side === side ? 'active' : ''}`}>
                    <input
                      type="radio"
                      name="cheater-side"
                      checked={cheater.side === side}
                      onChange={() => {
                        setCheater({ ...cheater, side });
                        setCheaterError('');
                      }}
                    />
                    <span>
                      <strong>Player/Team {side} · @{party.username}</strong>
                      <em>{side === 'A' ? cheater.dispute.playerA.sr : cheater.dispute.playerB.sr} SR</em>
                    </span>
                  </label>
                );
              })}
            </div>
            <div className="adm-cheater-preview">
              <div>
                <span>
                  <Ban size={13} /> Account freeze &amp; ban
                </span>
                <strong>@{cheaterPreview.culprit.username} permanently banned + blacklisted</strong>
                <em>Hidden Discipline / Ban-Risk Tracker: {cheaterPreview.disciplineLogCount} → {cheaterPreview.disciplineLogCount + 1}</em>
              </div>
              <div>
                <span>
                  <Wallet size={13} /> Balance forfeiture → TOS-Forfeited Fraud/Cheat Balances
                </span>
                <strong>{money(cheaterPreview.walletBalance)} remaining cash forfeited</strong>
                <em>Treasury &amp; CPA Tax MTD audit counter increases by {money(cheaterPreview.walletBalance)}</em>
              </div>
              <div>
                <span>
                  <ShieldAlert size={13} /> Withdrawals queue
                </span>
                <strong>
                  {cheaterPreview.openWithdrawals.length === 0
                    ? 'No open withdrawal requests'
                    : `${cheaterPreview.openWithdrawals.length} open request${cheaterPreview.openWithdrawals.length === 1 ? '' : 's'} · ${money(cheaterPreview.openWithdrawalTotal)} auto-cancelled`}
                </strong>
                <em>Pending Review, Pending Owner Approval and Approved requests are set to Rejected.</em>
              </div>
              <div>
                <span>
                  <Gavel size={13} /> Match escrow → Player/Team {cheaterPreview.opponentSide}
                </span>
                <strong>
                  {cheaterPreview.hasOpenMatch
                    ? cheaterPreview.awardPreview.hasTeamSplit
                      ? `${money(cheaterPreview.awardPreview.netPrize)} net team prize — ${money(cheaterPreview.awardPreview.captainPayout ?? 0)} Captain / ${money(cheaterPreview.awardPreview.teammatePayout ?? 0)} Teammate`
                      : `${money(cheaterPreview.awardPreview.netPrize)} net to @${cheaterPreview.opponent.username}`
                    : 'No live match escrow (already settled or no linked match)'}
                </strong>
                <em>{cheaterPreview.awardPreview.summary}</em>
              </div>
            </div>
            <label className="adm-field">
              <span>CHEATER CONFIRMATION NOTE *</span>
              <textarea
                className="field-input adm-textarea"
                rows={3}
                value={cheaterReason}
                onChange={(event) => {
                  setCheaterReason(event.target.value);
                  setCheaterError('');
                }}
                placeholder="Evidence reviewed and why the player is confirmed to have cheated. Written to the immutable audit log."
              />
            </label>
            {cheaterError && (
              <p className="adm-error" role="alert">
                <TriangleAlert size={14} /> {cheaterError}
              </p>
            )}
            <div className="modal-foot">
              <button type="button" className="btn btn-ghost" onClick={() => setCheater(null)} disabled={cheaterBusy}>
                Cancel
              </button>
              <button type="button" className="btn btn-danger" onClick={submitCheater} disabled={cheaterBusy}>
                <Ban size={14} /> {cheaterBusy ? 'Processing…' : 'Confirm Ban & Forfeit Balance'}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
