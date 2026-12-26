import { useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  FileImage,
  ImagePlus,
  Link2,
  Lock,
  MessageSquareLock,
  Radio,
  Send,
  ShieldAlert,
  Tv,
  Users,
  Video,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { BracketMatch, GameConfig, PlatformId, Tournament, UserMatch } from '../types';
import { findPlayer, MOCK_PLAYERS } from '../data/seed';
import { can } from '../lib/rbac';
import { isSupportStaffRole, staffCardsForRoom } from '../lib/supportHub';
import { StaffDisputeCard } from './StaffDisputeCard';
import {
  MATCH_CHAT_LOCKED_MESSAGE,
  MAX_CHAT_IMAGE_BYTES,
  MAX_PRIVATE_CHAT_LENGTH,
  activeAdminFlagFor,
  chatStatusLabel,
  chatStatusTone,
  isChatLocked,
  privateMessagesFor,
  type MatchChatStatus,
} from '../lib/chat';
import { isUserBracketMatch } from '../lib/tournamentEngine';
import { formatDateTime, money, relativeTime } from '../lib/format';
import { Avatar, Badge, CopyButton } from './ui';

function platformLabel(platform: PlatformId | string): string {
  if (platform === 'Crossplay' || /cross/i.test(platform)) return 'Cross-Platform';
  return platform;
}

function gamePlatformLine(game: GameConfig | undefined, fallback: string): string {
  if (!game) return fallback;
  const platform = game.platforms.includes('Crossplay')
    ? 'Cross-Platform'
    : platformLabel(game.platforms[0] ?? 'Cross-Platform');
  return `${game.name} • ${platform}`;
}

function h2hStatus(status: UserMatch['status']): MatchChatStatus {
  if (status === 'in_progress' || status === 'awaiting_confirmation') return 'in_progress';
  if (status === 'disputed') return 'disputed';
  if (status === 'completed') return 'completed';
  if (status === 'cancelled' || status === 'voided' || status === 'expired') return 'canceled';
  return 'scheduled';
}

function bracketStatus(tournament: Tournament, match: BracketMatch): MatchChatStatus {
  if (tournament.status === 'cancelled') return 'canceled';
  if (tournament.status === 'live' || tournament.status === 'completed') {
    if (match.status === 'ready' || match.status === 'awaiting_confirmation') return 'in_progress';
    if (match.status === 'disputed') return 'disputed';
    if (match.status === 'completed') return 'completed';
  }
  return 'scheduled';
}

function roundNumberFor(match: BracketMatch): number {
  if (typeof match.roundIndex === 'number') return match.roundIndex + 1;
  const digits = match.round.match(/\d+/);
  if (digits) return Number(digits[0]);
  if (/final/i.test(match.round)) return 99;
  return 1;
}

interface RoomContext {
  status: MatchChatStatus;
  participant: boolean;
  matchType: string;
  gameLine: string;
  stakes: string;
  opponentName: string;
  gamertag: string;
  lobbyCode: string | null;
}

function resolveRoomContext(
  db: ReturnType<typeof useApp>['db'],
  roomKey: string,
): RoomContext | null {
  if (roomKey.startsWith('h2h:')) {
    const match = db.matches.find((item) => item.id === roomKey.slice(4));
    if (!match) return null;
    const game = db.games.find((item) => item.id === match.game);
    const opponent = match.opponentId ? findPlayer(match.opponentId) : null;
    const team = match.team ?? null;
    return {
      status: h2hStatus(match.status),
      participant: true,
      matchType: team ? '2v2 Team Match — Total Prize Pool' : '1v1 Head-to-Head Match',
      gameLine: `${game?.name ?? match.game} • ${platformLabel(match.platform)}`,
      stakes: team
        ? `${money(team.totalPot)} Total Prize Pool — Net Team Prize ${money(match.netPayout)} (Captain ${money(team.captainPayout)} / Teammate ${money(team.teammatePayout)})`
        : match.entryFee > 0
          ? `${money(match.entryFee)} Entry Fee — Winner Takes ${money(match.netPayout)}`
          : 'Free / Practice Match — No Entry Fee',
      opponentName: opponent
        ? team?.opponentTeammateUsername
          ? `${opponent.username} & ${team.opponentTeammateUsername}`
          : opponent.username
        : team
          ? `Teammate ${team.teammateUsername} · invite ${team.inviteStatus}`
          : 'Waiting for opponent',
      gamertag: opponent?.gamertag ?? '—',
      lobbyCode: match.roomCode,
    };
  }
  if (roomKey.startsWith('tournament:')) {
    const [, tournamentId, matchId] = roomKey.split(':');
    const tournament = db.tournaments.find((item) => item.id === tournamentId);
    const match = tournament?.bracket.find((item) => item.id === matchId);
    if (!tournament || !match) return null;
    const game = db.games.find((item) => item.id === tournament.game);
    const userIsA = Boolean(match.playerAIsUser);
    const opponentName = userIsA ? match.playerB : match.playerA;
    const opponentPlayer =
      MOCK_PLAYERS.find((item) => item.username.toLowerCase() === opponentName.toLowerCase()) ??
      MOCK_PLAYERS.find((item) => opponentName.includes(item.username));
    const safeTag = opponentName.replace(/[^a-z0-9]/gi, '').slice(0, 10) || 'Opponent';
    const fallbackTag = `${safeTag}#${(opponentPlayer?.id ?? match.id).slice(-4).toUpperCase()}`;
    return {
      status: bracketStatus(tournament, match),
      participant: isUserBracketMatch(match),
      matchType: `Tournament - Round ${roundNumberFor(match)}`,
      gameLine: gamePlatformLine(game, `${tournament.game} • Cross-Platform`),
      stakes: `Tournament Advancement — ${money(tournament.prizePool)} Prize Pool`,
      opponentName: opponentName || 'TBD',
      gamertag: opponentPlayer?.gamertag ?? fallbackTag,
      lobbyCode: null,
    };
  }
  return null;
}

export interface MatchChatProps {
  /** `h2h:<matchId>` or `tournament:<tournamentId>:<bracketMatchId>`. */
  roomKey: string;
  variant?: 'sidebar' | 'modal' | 'page';
  onClose?: () => void;
}

export function MatchChat({ roomKey, variant = 'sidebar', onClose }: MatchChatProps) {
  const {
    db,
    viewRole,
    sendPrivateChatMessage,
    flagPrivateChatForAdmin,
    resolvePrivateChatFlag,
    ensurePrivateChatIntro,
  } = useApp();
  const [body, setBody] = useState('');
  const [proofUrl, setProofUrl] = useState('');
  const [proofOpen, setProofOpen] = useState(false);
  const [proofImage, setProofImage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const bodyRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const room = useMemo(() => resolveRoomContext(db, roomKey), [db, roomKey]);
  const messages = useMemo(() => privateMessagesFor(db, roomKey), [db, roomKey]);
  const flag = activeAdminFlagFor(db, roomKey);
  const isStaff = can(viewRole, 'chat.moderate');
  const isSupportStaff = isSupportStaffRole(viewRole);
  // Internal staff-only dispute cards are computed ONLY for staff roles. Player
  // views get an empty list and never receive the card data or case IDs.
  const staffCards = useMemo(
    () => (isSupportStaff ? staffCardsForRoom(db, roomKey) : []),
    [db, roomKey, isSupportStaff],
  );
  const activeSupport = Boolean(flag) || staffCards.some((bundle) => !bundle.resolved);
  const canRead = Boolean(room && (room.participant || isStaff || (isSupportStaff && activeSupport)));
  const status = room?.status ?? 'scheduled';
  const locked = isChatLocked(status);
  const scheduled = status === 'scheduled';
  const adminReadOnly = Boolean(
    room && !room.participant && isStaff && status !== 'disputed' && !activeSupport,
  );
  const blockReason = locked
    ? MATCH_CHAT_LOCKED_MESSAGE
    : scheduled
      ? 'Private room reserved. Chat unlocks automatically when the match starts.'
      : adminReadOnly
        ? 'Admin read-only: you can post in this room when the match is disputed or support is requested.'
        : null;

  useEffect(() => {
    setBody('');
    setProofUrl('');
    setProofImage(null);
    setProofOpen(false);
    setError(null);
  }, [roomKey]);

  useEffect(() => {
    if (!canRead || !room) return;
    if (status === 'scheduled') {
      ensurePrivateChatIntro(
        roomKey,
        `Private room reserved — ${room.matchType}. Chat unlocks when the match starts.`,
      );
    } else if (status === 'disputed') {
      ensurePrivateChatIntro(roomKey, 'Dispute open — chat stays open for players and admins.');
    } else if (status === 'completed' || status === 'canceled') {
      ensurePrivateChatIntro(roomKey, 'Match ended — chat is now read-only.');
    } else {
      ensurePrivateChatIntro(
        roomKey,
        'Match started — private room unlocked for both players and admins.',
      );
    }
  }, [canRead, ensurePrivateChatIntro, messages.length, room, roomKey, status]);

  useEffect(() => {
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [roomKey, messages.length, status, staffCards.length]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  if (!room) {
    return (
      <section className={`mc-panel mc-${variant}`}>
        <div className="mc-denied">
          <MessageSquareLock size={26} />
          <h3>Match chat unavailable</h3>
          <p>This private room is not linked to an active match.</p>
        </div>
      </section>
    );
  }

  if (!canRead) {
    return (
      <section className={`mc-panel mc-${variant} mc-denied-wrap`}>
        <div className="mc-denied">
          <Lock size={26} />
          <h3>Private Match Chat</h3>
          <p>
            Only the competing players in this match and platform Admins can read or write here.
            Public lobby chat is not a private DM.
          </p>
        </div>
      </section>
    );
  }

  const handleFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setError('Only image files can be attached as proof.');
      return;
    }
    if (file.size > MAX_CHAT_IMAGE_BYTES) {
      setError(`Proof image is too large. Maximum size is ${Math.round(MAX_CHAT_IMAGE_BYTES / 1000)} KB.`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setProofImage(reader.result);
        setProofUrl('');
        setError(null);
      }
    };
    reader.onerror = () => setError('Could not read that image. Try another file.');
    reader.readAsDataURL(file);
  };

  const handleSend = () => {
    if (blockReason) return;
    const trimmed = body.trim();
    if (!trimmed && !proofUrl.trim() && !proofImage) {
      setError('Write a message or attach a proof link/image.');
      return;
    }
    const result = sendPrivateChatMessage(roomKey, {
      body: trimmed,
      proofUrl: proofUrl.trim() || null,
      proofType: null,
      proofImage,
    });
    if (!result.ok) {
      setError(result.error ?? 'Could not send that message.');
      return;
    }
    setBody('');
    setProofUrl('');
    setProofImage(null);
    setProofOpen(false);
    setError(null);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      handleSend();
    }
  };

  const handleCallAdmin = () => {
    const result = flagPrivateChatForAdmin(roomKey);
    if (!result.ok) setError(result.error ?? 'Could not flag this room.');
  };

  const handleResolveFlag = () => {
    if (!flag) return;
    const result = resolvePrivateChatFlag(flag.id);
    if (!result.ok) setError(result.error ?? 'Could not resolve this flag.');
  };

  const isOwnViewerMessage = (senderId: string) => senderId === db.profile.id;

  return (
    <section className={`mc-panel mc-${variant}`} aria-label="Private match chat">
      <header className="mc-header">
        <div className="mc-header-top">
          <div className="mc-title-wrap">
            <span className="mc-kicker">
              <Lock size={11} /> Private Match Chat
            </span>
            <h3 className="mc-title">{room.matchType}</h3>
          </div>
          <div className="mc-header-actions">
            <Badge tone={chatStatusTone(status)} className="mc-status-badge">
              {status === 'in_progress' && <span className="mc-live-dot" aria-hidden="true" />}
              {chatStatusLabel(status)}
            </Badge>
            {onClose && (
              <button type="button" className="mc-icon-btn" onClick={onClose} aria-label="Close match chat">
                <X size={16} />
              </button>
            )}
          </div>
        </div>

        <div className="mc-meta-grid">
          <div className="mc-meta-cell mc-meta-wide">
            <span className="mc-meta-label">
              <Radio size={11} /> Game &amp; Platform
            </span>
            <span className="mc-meta-value">{room.gameLine}</span>
          </div>
          <div className="mc-meta-cell mc-meta-wide">
            <span className="mc-meta-label">
              <ShieldAlert size={11} /> Entry / Prize
            </span>
            <span className="mc-meta-value mc-meta-stakes">{room.stakes}</span>
          </div>
          <div className="mc-meta-cell">
            <span className="mc-meta-label">
              <Users size={11} /> Opponent
            </span>
            <span className="mc-opponent-row">
              <Avatar name={room.opponentName} accent="#ff4560" size={22} />
              <span className="mc-meta-value mc-opponent-name">{room.opponentName}</span>
            </span>
          </div>
          <div className="mc-meta-cell">
            <span className="mc-meta-label">Platform Gamertag</span>
            <span className="mc-gamertag-row">
              <code className="mc-gamertag">{room.gamertag}</code>
              {room.gamertag !== '—' && <CopyButton value={room.gamertag} label="Copy" compact />}
            </span>
          </div>
        </div>

        <div className="mc-header-footer">
          <span className="mc-perm-note">
            <Lock size={11} /> Permanent evidence log · no editing or deleting
          </span>
          <div className="mc-admin-row">
            {flag ? (
              <>
                <span className="mc-flag-pill">
                  <AlertTriangle size={12} /> Admin notified
                </span>
                {isStaff && (
                  <button type="button" className="mc-btn mc-btn-ghost mc-btn-sm" onClick={handleResolveFlag}>
                    <CheckCircle2 size={13} /> Resolve flag
                  </button>
                )}
              </>
            ) : (
              <button type="button" className="mc-btn mc-btn-danger mc-btn-sm" onClick={handleCallAdmin}>
                <AlertTriangle size={13} /> Call Admin / Dispute
              </button>
            )}
          </div>
        </div>
      </header>

      <div className="mc-body" ref={bodyRef}>
        {messages.length === 0 && staffCards.length === 0 && (
          <div className="mc-empty">
            <Lock size={20} />
            <p>No messages yet. System events will appear here automatically.</p>
          </div>
        )}
        {messages.map((message) => {
          if (message.kind === 'system') {
            return (
              <div key={message.id} className="mc-system" role="note">
                <span className="mc-system-pill">
                  <span className="mc-system-dot" aria-hidden="true" />
                  {message.body}
                </span>
                <time dateTime={new Date(message.createdAt).toISOString()} title={formatDateTime(message.createdAt)}>
                  {relativeTime(message.createdAt, now)}
                </time>
              </div>
            );
          }
          const isAdmin = message.senderRole === 'admin';
          const isOwn = isOwnViewerMessage(message.senderId) && !isAdmin;
          const senderLabel = isAdmin
            ? message.senderName
            : isOwn
              ? 'You'
              : message.senderName;
          return (
            <div
              key={message.id}
              className={`mc-msg ${isAdmin ? 'mc-msg-admin' : ''} ${isOwn ? 'mc-msg-own' : ''}`}
            >
              {!isOwn && (
                <Avatar
                  name={message.senderName}
                  accent={isAdmin ? '#ff4560' : '#9b8cff'}
                  size={28}
                />
              )}
              <div className="mc-bubble-wrap">
                <div className="mc-msg-meta">
                  <span className="mc-sender">
                    {isAdmin && <span className="mc-admin-tag">[ADMIN]</span>}
                    {senderLabel}
                  </span>
                  {!isAdmin && !isOwn && (
                    <span className="mc-role-tag">{message.senderRole === 'opponent' ? 'Opponent' : 'Player'}</span>
                  )}
                  <time title={formatDateTime(message.createdAt)}>
                    {relativeTime(message.createdAt, now)}
                  </time>
                </div>
                <div className={`mc-bubble ${isAdmin ? 'mc-bubble-admin' : ''}`}>
                  {message.body && <p className="mc-bubble-text">{message.body}</p>}
                  {message.proofUrl && (
                    <a
                      className="mc-proof-link"
                      href={message.proofUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {message.proofType === 'youtube' ? <Video size={15} /> : <Tv size={15} />}
                      <span className="mc-proof-link-text">
                        {message.proofType === 'youtube' ? 'YouTube proof' : 'Twitch proof'} ·{' '}
                        {message.proofUrl.replace(/^https?:\/\//, '').slice(0, 46)}
                      </span>
                      <ExternalLink size={13} />
                    </a>
                  )}
                  {message.proofImage && (
                    <a
                      className="mc-proof-image-link"
                      href={message.proofImage}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="Open proof screenshot"
                    >
                      <img
                        className="mc-proof-image"
                        src={message.proofImage}
                        alt={`Proof screenshot from ${message.senderName}`}
                      />
                    </a>
                  )}
                </div>
              </div>
            </div>
          );
        })}
        {isSupportStaff &&
          staffCards.map((bundle) => (
            <div key={bundle.card.id} className="mc-staff-card-wrap">
              <StaffDisputeCard
                card={bundle.card}
                dispute={bundle.dispute}
                resolved={bundle.resolved}
                resolvedBy={bundle.flag?.resolvedBy ?? bundle.dispute.resolvedBy ?? null}
                role={viewRole}
                variant="chat"
              />
            </div>
          ))}
      </div>

      {blockReason ? (
        <div className={`mc-locked-banner ${locked ? '' : 'mc-locked-soft'}`} role="status">
          {locked ? <Lock size={16} /> : <MessageSquareLock size={16} />}
          <span>{blockReason}</span>
        </div>
      ) : (
        <div className="mc-composer">
          {error && (
            <div className="mc-composer-error" role="alert">
              <AlertTriangle size={13} /> {error}
            </div>
          )}
          {proofImage && (
            <div className="mc-attachment-preview">
              <img src={proofImage} alt="Proof attachment preview" />
              <div className="mc-attachment-meta">
                <strong>
                  <FileImage size={13} /> Image proof attached
                </strong>
                <span>Visible to both players and admins as permanent evidence.</span>
              </div>
              <button
                type="button"
                className="mc-icon-btn"
                onClick={() => setProofImage(null)}
                aria-label="Remove proof image"
              >
                <X size={14} />
              </button>
            </div>
          )}
          {proofOpen && !proofImage && (
            <div className="mc-proof-row">
              <Link2 size={14} />
              <input
                type="url"
                className="mc-proof-input"
                placeholder="Paste Twitch or YouTube proof link…"
                value={proofUrl}
                onChange={(event) => setProofUrl(event.target.value)}
                aria-label="Twitch or YouTube proof link"
              />
              <button
                type="button"
                className="mc-icon-btn"
                onClick={() => {
                  setProofOpen(false);
                  setProofUrl('');
                }}
                aria-label="Hide proof link field"
              >
                <X size={14} />
              </button>
            </div>
          )}
          <div className="mc-compose-box">
            <textarea
              className="mc-textarea"
              rows={2}
              maxLength={MAX_PRIVATE_CHAT_LENGTH}
              placeholder={
                status === 'disputed'
                  ? 'Add dispute evidence or a note for the Admin…'
                  : 'Share a lobby code, score note, or proof link…'
              }
              value={body}
              onChange={(event) => {
                setBody(event.target.value);
                if (error) setError(null);
              }}
              onKeyDown={handleKeyDown}
              aria-label="Message this match room"
            />
            <div className="mc-compose-tools">
              <div className="mc-compose-left">
                <button
                  type="button"
                  className={`mc-tool-btn ${proofOpen ? 'active' : ''}`}
                  onClick={() => setProofOpen((open) => !open)}
                  title="Attach a Twitch or YouTube proof link"
                  aria-label="Attach Twitch or YouTube proof link"
                >
                  <Link2 size={15} />
                  <span>Proof link</span>
                </button>
                <button
                  type="button"
                  className="mc-tool-btn"
                  onClick={() => fileRef.current?.click()}
                  title="Upload an image screenshot as proof"
                  aria-label="Upload proof image"
                >
                  <ImagePlus size={15} />
                  <span>Image</span>
                </button>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*"
                  className="mc-file-input"
                  onChange={handleFile}
                  aria-label="Upload proof image file"
                />
                {room.lobbyCode && (
                  <button
                    type="button"
                    className="mc-tool-btn mc-tool-code"
                    onClick={() => setBody((prev) => (prev.trim() ? prev : `Lobby code: ${room.lobbyCode}. `))}
                    title={`Share lobby code ${room.lobbyCode}`}
                  >
                    <span>Lobby code</span>
                  </button>
                )}
              </div>
              <div className="mc-compose-right">
                <span className="mc-char-count">
                  {body.length}/{MAX_PRIVATE_CHAT_LENGTH}
                </span>
                <button type="button" className="mc-send-btn" onClick={handleSend}>
                  <Send size={14} /> Send
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
