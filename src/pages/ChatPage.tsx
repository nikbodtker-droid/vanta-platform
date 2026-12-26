import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  Flag,
  Hash,
  Lock,
  MessageSquare,
  Plus,
  Radio,
  Search,
  Send,
  Shield,
  ShieldAlert,
  Swords,
  Trophy,
  UserPlus,
  Users,
  VolumeX,
  X,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import {
  fetchLobbyMessages,
  sendLobbyMessage,
  subscribeLobbyMessages,
  type LobbyMessage,
} from '../lib/backend';
import type { LfgKind, LfgPost, Player, PublicChatMessage } from '../types';
import { findPlayer, MOCK_PLAYERS } from '../data/seed';
import { can } from '../lib/rbac';
import {
  CHAT_REPORT_REASONS,
  LFG_INPUT_OPTIONS,
  LFG_KIND_OPTIONS,
  LFG_WAGER_OPTIONS,
  MAX_PUBLIC_CHAT_LENGTH,
  PUBLIC_CHAT_RULES,
  activeChatGames,
  channelLabel,
  channelSlug,
  chatStatusLabel,
  chatStatusTone,
  inferLfgKind,
  lfgFormatOptions,
  formatOnlineCount,
  onlineCountFor,
  publicChatRestriction,
  publicSlowModeLeft,
  sortMessagesAsc,
  type MatchChatStatus,
} from '../lib/chat';
import { formatDateTime, formatWinRate, money, relativeTime } from '../lib/format';
import { isUserBracketMatch } from '../lib/tournamentEngine';
import { Avatar, Badge, Modal, ModalClose } from '../components/ui';

interface ActiveRoomItem {
  key: string;
  title: string;
  gameName: string;
  status: MatchChatStatus;
  to: string;
}

interface ProfileTarget {
  id: string;
  username: string;
  accent: string;
}

/** Lighten accent ink so the two-letter avatar labels stay readable on their tinted tile. */
const avatarInk = (accent: string) => `color-mix(in srgb, ${accent} 55%, #ffffff)`;

/** Supabase lobby row -> the existing public chat message shape the feed renders. */
function liveLobbyToPublic(message: LobbyMessage): PublicChatMessage {
  const role: PublicChatMessage['authorRole'] =
    message.kind === 'system'
      ? 'system'
      : message.author_role === 'admin' || message.author_role === 'owner' || message.author_role === 'manager'
        ? 'admin'
        : 'user';
  return {
    id: message.id,
    channelId: message.game_id,
    authorId: message.author_id ?? 'system',
    authorName: message.author_name,
    authorRole: role,
    body: message.body,
    createdAt: Date.parse(message.created_at) || Date.now(),
    lfg: null,
  };
}

export function ChatPage() {
  const navigate = useNavigate();
  const {
    db,
    viewRole,
    sendPublicChatMessage,
    postLfgCard,
    acceptLfgChallenge,
    joinLfgSquad,
    reportChatMessage,
    moderateChatUser,
  } = useApp();
  const backend = useBackend();

  const games = useMemo(() => activeChatGames(db), [db]);
  const [channelId, setChannelId] = useState(() => games[0]?.id ?? '');
  const [now, setNow] = useState(() => Date.now());
  const [channelQuery, setChannelQuery] = useState('');
  const [text, setText] = useState('');
  const [feedback, setFeedback] = useState<{ tone: 'error' | 'info'; message: string } | null>(null);
  // Live public lobby from Supabase (signed-in players); the demo feed stays as fallback.
  const [liveMessages, setLiveMessages] = useState<LobbyMessage[]>([]);
  const [liveFailed, setLiveFailed] = useState(false);
  const [liveSending, setLiveSending] = useState(false);

  const [lfgOpen, setLfgOpen] = useState(false);
  const [lfgKind, setLfgKind] = useState<LfgKind>('challenge');
  const [lfgFormat, setLfgFormat] = useState('');
  const [lfgInput, setLfgInput] = useState<string>('Cross-Platform');
  const [lfgWager, setLfgWager] = useState<string>(LFG_WAGER_OPTIONS[1].label);
  const [lfgError, setLfgError] = useState<string | null>(null);

  const [pendingAccept, setPendingAccept] = useState<{ message: PublicChatMessage; lfg: LfgPost } | null>(null);
  const [acceptError, setAcceptError] = useState<string | null>(null);

  const [reportTarget, setReportTarget] = useState<PublicChatMessage | null>(null);
  const [reportReason, setReportReason] = useState(CHAT_REPORT_REASONS[0]);
  const [reportDetails, setReportDetails] = useState('');
  const [reportError, setReportError] = useState<string | null>(null);

  const [profileTarget, setProfileTarget] = useState<ProfileTarget | null>(null);
  const [challengeTarget, setChallengeTarget] = useState<{
    username: string;
    format: string;
    input: string;
    wagerLabel: string;
  } | null>(null);
  const [challengeError, setChallengeError] = useState<string | null>(null);

  const feedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const game = games.find((item) => item.id === channelId) ?? games[0] ?? null;
  const gameId = game?.id ?? '';
  const liveLobby = backend.ready && backend.signedIn && !liveFailed;

  useEffect(() => {
    if (gameId && gameId !== channelId) setChannelId(gameId);
  }, [gameId, channelId]);

  // Signed in: load this game's real lobby channel and follow new messages in real time.
  useEffect(() => {
    if (!backend.ready || !backend.signedIn) {
      setLiveMessages([]);
      setLiveFailed(false);
      return undefined;
    }
    if (!gameId) return undefined;
    let stopped = false;
    setLiveMessages([]);
    fetchLobbyMessages(gameId)
      .then((rows) => {
        if (stopped) return;
        setLiveFailed(false);
        // Keep any realtime rows that arrived while the history fetch was in flight.
        setLiveMessages((prev) => {
          const seen = new Set(rows.map((row) => row.id));
          const extra = prev.filter((row) => !seen.has(row.id));
          return extra.length ? [...rows, ...extra] : rows;
        });
      })
      .catch(() => {
        // Backend lobby unavailable: keep the demo feed usable.
        if (!stopped) setLiveFailed(true);
      });
    const unsubscribe = subscribeLobbyMessages(gameId, (message) => {
      setLiveMessages((prev) => (prev.some((item) => item.id === message.id) ? prev : [...prev, message]));
    });
    return () => {
      stopped = true;
      unsubscribe();
    };
  }, [backend.ready, backend.signedIn, gameId]);

  const channelMessages = useMemo(() => {
    if (liveLobby) return sortMessagesAsc(liveMessages.map(liveLobbyToPublic));
    return sortMessagesAsc(db.chat.publicMessages.filter((item) => item.channelId === gameId));
  }, [db.chat.publicMessages, gameId, liveLobby, liveMessages]);
  const formatOptions = useMemo(() => (game ? lfgFormatOptions(db, game.id) : []), [db, game]);

  useEffect(() => {
    setText('');
    setFeedback(null);
    setLfgFormat(formatOptions[0] ?? '');
  }, [gameId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = feedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [gameId, channelMessages.length]);

  const isStaff = can(viewRole, 'chat.moderate');
  const restriction = publicChatRestriction(db.chat, db.profile.id, now);
  const slowLeft = publicSlowModeLeft(db.chat.publicMessages, db.profile.id, now);
  const filteredChannels = useMemo(() => {
    const query = channelQuery.trim().toLowerCase();
    if (!query) return games;
    return games.filter(
      (item) =>
        item.name.toLowerCase().includes(query) ||
        channelSlug(item).toLowerCase().includes(query) ||
        item.shortName.toLowerCase().includes(query),
    );
  }, [games, channelQuery]);

  const activeRooms = useMemo<ActiveRoomItem[]>(() => {
    const items: ActiveRoomItem[] = [];
    const gameName = (id: string) => db.games.find((g) => g.id === id)?.shortName ?? id;
    for (const match of db.matches) {
      if (match.status !== 'in_progress' && match.status !== 'awaiting_confirmation' && match.status !== 'disputed') {
        continue;
      }
      const status: MatchChatStatus =
        match.status === 'disputed' ? 'disputed' : match.status === 'awaiting_confirmation' ? 'in_progress' : 'in_progress';
      items.push({
        key: `h2h:${match.id}`,
        title: `vs ${findPlayer(match.opponentId)?.username ?? 'Waiting for opponent'}`,
        gameName: `${gameName(match.game)} · 1v1 Match`,
        status,
        to: `/matches/${match.id}`,
      });
    }
    for (const tournament of db.tournaments) {
      if (tournament.status !== 'live') continue;
      for (const bm of tournament.bracket) {
        if (!isUserBracketMatch(bm)) continue;
        if (bm.status !== 'ready' && bm.status !== 'awaiting_confirmation' && bm.status !== 'disputed') continue;
        const status: MatchChatStatus =
          bm.status === 'disputed' ? 'disputed' : bm.status === 'awaiting_confirmation' ? 'in_progress' : 'in_progress';
        const userIsA = Boolean(bm.playerAIsUser);
        items.push({
          key: `tournament:${tournament.id}:${bm.id}`,
          title: `vs ${userIsA ? bm.playerB : bm.playerA}`,
          gameName: `${gameName(tournament.game)} · ${bm.round}`,
          status,
          to: `/tournaments/${tournament.id}?match=${encodeURIComponent(bm.id)}`,
        });
      }
    }
    return items.slice(0, 5);
  }, [db.matches, db.tournaments, db.games]);

  const profilePlayer = useMemo<Player | null>(() => {
    if (!profileTarget) return null;
    if (db.profile.id === profileTarget.id || db.profile.username === profileTarget.username) return db.profile;
    return (
      MOCK_PLAYERS.find(
        (item) => item.id === profileTarget.id || item.username.toLowerCase() === profileTarget.username.toLowerCase(),
      ) ?? {
        id: profileTarget.id,
        username: profileTarget.username,
        gamertag: profileTarget.username,
        platform: 'Crossplay',
        sr: 1200,
        wins: 0,
        losses: 0,
        recentForm: [],
        fairPlayPct: 100,
        accent: profileTarget.accent,
      }
    );
  }, [profileTarget, db.profile]);

  const openProfile = (authorId: string, authorName: string, accent?: string) => {
    if (authorId === 'system') return;
    setProfileTarget({ id: authorId, username: authorName, accent: accent ?? '#9b8cff' });
    setChallengeError(null);
  };

  const handleModerate = (
    userId: string,
    username: string,
    action: 'mute' | 'ban' | 'unmute' | 'unban',
  ) => {
    const result = moderateChatUser({ userId, username, action, durationMins: 60 });
    if (!result.ok) setFeedback({ tone: 'error', message: result.error ?? 'Moderation action failed.' });
  };

  const handleSend = async () => {
    if (!game) return;
    if (liveLobby) {
      const body = text.trim();
      if (!body || liveSending) return;
      setLiveSending(true);
      try {
        const saved = await sendLobbyMessage(game.id, body);
        setLiveMessages((prev) => (prev.some((item) => item.id === saved.id) ? prev : [...prev, saved]));
        setText('');
        setFeedback(null);
      } catch (err) {
        setFeedback({
          tone: 'error',
          message: err instanceof Error && err.message ? err.message : 'Message could not be sent.',
        });
      } finally {
        setLiveSending(false);
      }
      return;
    }
    const result = sendPublicChatMessage(game.id, text);
    if (!result.ok) {
      setFeedback({ tone: 'error', message: result.error ?? 'Message could not be sent.' });
      return;
    }
    setText('');
    setFeedback(null);
  };

  const openLfgModal = () => {
    if (!game) return;
    setLfgError(null);
    setLfgKind('challenge');
    setLfgFormat(formatOptions[0] ?? '1v1 Kill Race');
    setLfgInput('Cross-Platform');
    setLfgWager(LFG_WAGER_OPTIONS[1].label);
    setLfgOpen(true);
  };

  const submitLfg = () => {
    if (!game) return;
    const wager = LFG_WAGER_OPTIONS.find((item) => item.label === lfgWager) ?? LFG_WAGER_OPTIONS[0];
    const result = postLfgCard(game.id, {
      kind: lfgKind,
      format: lfgFormat,
      input: lfgInput,
      wagerLabel: wager.label,
      entryFee: wager.entryFee,
    });
    if (!result.ok) {
      setLfgError(result.error ?? 'Could not post your LFG card.');
      return;
    }
    setLfgOpen(false);
    setLfgError(null);
  };

  const openAccept = (message: PublicChatMessage) => {
    if (!message.lfg) return;
    setAcceptError(null);
    setPendingAccept({ message, lfg: message.lfg });
  };

  const confirmAccept = () => {
    if (!pendingAccept) return;
    if (pendingAccept.lfg.kind === 'challenge') {
      const result = acceptLfgChallenge(pendingAccept.message.id);
      if (!result.ok) {
        setAcceptError(result.error ?? 'Could not accept this challenge.');
        return;
      }
      setPendingAccept(null);
      if (result.matchId) navigate(`/matches/${result.matchId}`);
      return;
    }
    const result = joinLfgSquad(pendingAccept.message.id);
    if (!result.ok) {
      setAcceptError(result.error ?? 'Could not join this squad.');
      return;
    }
    setPendingAccept(null);
  };

  const openReport = (message: PublicChatMessage) => {
    setReportTarget(message);
    setReportReason(CHAT_REPORT_REASONS[0]);
    setReportDetails('');
    setReportError(null);
  };

  const submitReport = () => {
    if (!reportTarget) return;
    const result = reportChatMessage({
      messageId: reportTarget.id,
      reason: reportReason,
      details: reportDetails,
    });
    if (!result.ok) {
      setReportError(result.error ?? 'Could not submit report.');
      return;
    }
    setReportTarget(null);
    setReportDetails('');
    setReportError(null);
  };

  const openDirectChallenge = (username: string) => {
    setChallengeTarget({
      username,
      format: formatOptions[0] ?? '1v1 Kill Race',
      input: 'Cross-Platform',
      wagerLabel: LFG_WAGER_OPTIONS[1].label,
    });
    setChallengeError(null);
  };

  const submitDirectChallenge = () => {
    if (!game || !challengeTarget) return;
    const wager = LFG_WAGER_OPTIONS.find((item) => item.label === challengeTarget.wagerLabel) ?? LFG_WAGER_OPTIONS[0];
    const result = postLfgCard(game.id, {
      kind: inferLfgKind(challengeTarget.format),
      format: challengeTarget.format,
      input: challengeTarget.input,
      wagerLabel: wager.label,
      entryFee: wager.entryFee,
      targetName: challengeTarget.username,
    });
    if (!result.ok) {
      setChallengeError(result.error ?? 'Could not post your challenge.');
      return;
    }
    setChallengeTarget(null);
    setProfileTarget(null);
    setChallengeError(null);
  };

  const renderModerationTools = (message: PublicChatMessage) => {
    if (!isStaff || message.authorId === db.profile.id) return null;
    const targetRestriction = publicChatRestriction(db.chat, message.authorId, now);
    const isBanned = db.chat.bans.some((item) => item.userId === message.authorId);
    return (
      <div className="pc-mod-actions" aria-label="Staff moderation tools">
        <span className="pc-mod-label">
          <Shield size={11} /> Staff
        </span>
        {isBanned ? (
          <button
            type="button"
            className="pc-mod-btn"
            onClick={() => handleModerate(message.authorId, message.authorName, 'unban')}
          >
            <CheckCircle2 size={12} /> Unban
          </button>
        ) : (
          <>
            {targetRestriction?.type === 'muted' ? (
              <button
                type="button"
                className="pc-mod-btn"
                onClick={() => handleModerate(message.authorId, message.authorName, 'unmute')}
              >
                <CheckCircle2 size={12} /> Unmute
              </button>
            ) : (
              <button
                type="button"
                className="pc-mod-btn"
                onClick={() => handleModerate(message.authorId, message.authorName, 'mute')}
              >
                <VolumeX size={12} /> Mute 1h
              </button>
            )}
            <button
              type="button"
              className="pc-mod-btn danger"
              onClick={() => handleModerate(message.authorId, message.authorName, 'ban')}
            >
              <Ban size={12} /> Ban
            </button>
          </>
        )}
      </div>
    );
  };

  const renderLfgCard = (message: PublicChatMessage, lfg: LfgPost) => {
    const own = lfg.creatorId === db.profile.id;
    const authorBanned = bannedUsers.has(message.authorId);
    const targetMismatch =
      Boolean(lfg.targetName) && lfg.targetName?.toLowerCase() !== db.profile.username.toLowerCase();
    const filled = lfg.status === 'filled';
    return (
      <div
        key={message.id}
        className={`lfg-card ${filled ? 'is-filled' : ''} ${lfg.targetName ? 'is-targeted' : ''}`}
      >
        <div className="lfg-card-top">
          <button
            type="button"
            className="lfg-author"
            onClick={() => openProfile(message.authorId, message.authorName)}
            title="View public player profile"
          >
            <Avatar name={message.authorName} accent={own ? db.profile.accent : '#ff4655'} size={30} />
            <span className="lfg-author-text">
              <strong>
                {message.authorName}
                {message.authorRole === 'admin' && <span className="pc-admin-tag"> [ADMIN]</span>}
              </strong>
              <span>
                {lfg.kind === 'squad' ? 'Looking for Squad' : 'Quick Challenge'} ·{' '}
                {relativeTime(message.createdAt, now)}
              </span>
            </span>
          </button>
          {filled ? (
            <Badge tone="emerald" className="lfg-status-badge">
              <CheckCircle2 size={12} /> Match Filled
            </Badge>
          ) : (
            <Badge tone="cyan" className="lfg-status-badge">
              <span className="pc-live-dot" aria-hidden="true" /> Open
            </Badge>
          )}
        </div>

        {lfg.targetName && (
          <div className="lfg-target-note">
            <Swords size={13} /> Direct challenge to <strong>@{lfg.targetName}</strong> — public callout, no
            private DM.
          </div>
        )}

        <div className="lfg-format-row">
          <span className="lfg-kind-pill">{lfg.kind === 'squad' ? 'Squad Up' : 'LFG'}</span>
          <h4 className="lfg-format-title">{lfg.format}</h4>
        </div>

        <div className="lfg-fields">
          <div className="lfg-field">
            <span>Format</span>
            <strong>{lfg.format}</strong>
          </div>
          <div className="lfg-field">
            <span>Console / Input</span>
            <strong>{lfg.input}</strong>
          </div>
          <div className="lfg-field">
            <span>Entry Fee</span>
            <strong className="lfg-wager">{lfg.wagerLabel}</strong>
          </div>
        </div>

        {authorBanned && (
          <div className="lfg-banned-note">
            <Ban size={13} />
            {isStaff
              ? 'Banned author — content retained for staff review. This post cannot be accepted.'
              : 'This post is unavailable — the author is banned from public game chat.'}
          </div>
        )}

        <div className="lfg-footer">
          {authorBanned ? (
            <button type="button" className="lfg-action-btn own" disabled>
              <Ban size={15} /> User Banned
            </button>
          ) : filled ? (
            <button type="button" className="lfg-action-btn filled" disabled>
              <CheckCircle2 size={15} /> Match Filled
            </button>
          ) : own ? (
            <button type="button" className="lfg-action-btn own" disabled>
              <Users size={15} /> Your Post
            </button>
          ) : targetMismatch ? (
            <button type="button" className="lfg-action-btn own" disabled>
              <Lock size={14} /> Sent to @{lfg.targetName}
            </button>
          ) : (
            <button
              type="button"
              className={`lfg-action-btn ${lfg.kind === 'squad' ? 'squad' : ''}`}
              onClick={() => openAccept(message)}
            >
              {lfg.kind === 'squad' ? <UserPlus size={15} /> : <Swords size={15} />}
              {lfg.kind === 'squad' ? 'Join Squad' : 'Accept Challenge'}
            </button>
          )}
          {filled && lfg.filledBy && (
            <span className="lfg-filled-note">
              <CheckCircle2 size={12} /> Filled by @{lfg.filledBy}
            </span>
          )}
          <div className="lfg-tools">
            {!own && (
              <button type="button" className="pc-msg-act" onClick={() => openReport(message)}>
                <Flag size={12} /> Report User
              </button>
            )}
          </div>
        </div>
        {renderModerationTools(message)}
      </div>
    );
  };

  if (!game) {
    return (
      <div className="page-shell chat-page">
        <div className="chat-empty-state">
          <MessageSquare size={28} />
          <h1>No active game channels</h1>
          <p>Public LFG channels are created automatically for every active game on the platform.</p>
        </div>
      </div>
    );
  }

  const bannedUsers = new Set(db.chat.bans.map((item) => item.userId));
  const ownProfileView = profileTarget?.username === db.profile.username;
  const online = onlineCountFor(game, db.chat, now);
  const composerBlocked = !liveLobby && Boolean(restriction);
  const ownAuthorId = liveLobby ? backend.user?.id ?? '' : db.profile.id;

  return (
    <div className="page-shell chat-page">
      <div className="pc-hero">
        <div>
          <span className="eyebrow">
            <MessageSquare size={12} /> DUAL-LAYER LOBBY // PUBLIC LFG + PRIVATE MATCH ROOMS
          </span>
          <h1 className="pc-hero-title">
            Game Master <span>Chat</span>
          </h1>
          <p className="pc-hero-sub">
            Find 1v1 opponents, 2v2 partners or tournament teammates in public per-game LFG channels.
            Private match chat unlocks inside each match room and locks permanently when the match ends.
          </p>
        </div>
        <div className="pc-hero-legend">
          <div className="pc-legend-card public">
            <span className="pc-legend-tag">
              <Radio size={12} /> LAYER 1 · PUBLIC
            </span>
            <strong>Per-Game LFG Channels</strong>
            <span>Open to all players · 3s slow mode · visible to staff</span>
          </div>
          <div className="pc-legend-card private">
            <span className="pc-legend-tag">
              <Lock size={12} /> LAYER 2 · PRIVATE
            </span>
            <strong>Match-Scoped Rooms</strong>
            <span>Competing players + Admins only · locks when match ends</span>
          </div>
        </div>
      </div>

      <div className="pc-layout">
        {/* ---------------- CHANNEL SWITCHER ---------------- */}
        <aside className="pc-sidebar" aria-label="Game channels">
          <div className="pc-panel-head">
            <span className="pc-panel-kicker">
              <Hash size={12} /> PUBLIC CHANNELS
            </span>
            <strong>Game Master LFG</strong>
            <p>Live channels for every active game. Pick a lobby and post.</p>
          </div>
          <div className="pc-search">
            <Search size={14} />
            <input
              type="text"
              value={channelQuery}
              onChange={(event) => setChannelQuery(event.target.value)}
              placeholder="Find a game channel…"
              aria-label="Search game channels"
            />
            {channelQuery && (
              <button type="button" onClick={() => setChannelQuery('')} aria-label="Clear channel search">
                <X size={13} />
              </button>
            )}
          </div>
          <div className="pc-channel-list">
            {filteredChannels.map((item) => {
              const active = item.id === game.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`pc-channel ${active ? 'active' : ''}`}
                  onClick={() => setChannelId(item.id)}
                  aria-current={active ? 'true' : undefined}
                >
                  <span className="pc-channel-avatar" style={{ background: `${item.accent}22`, color: avatarInk(item.accent) }}>
                    {item.shortName.slice(0, 2).toUpperCase()}
                  </span>
                  <span className="pc-channel-text">
                    <strong>#{channelSlug(item)}</strong>
                    <span>{item.name}</span>
                  </span>
                  <span className="pc-channel-online" title={`${formatOnlineCount(onlineCountFor(item, db.chat, now))} players online`}>
                    <span className="pc-live-dot" aria-hidden="true" />
                    {formatOnlineCount(onlineCountFor(item, db.chat, now))}
                  </span>
                </button>
              );
            })}
            {filteredChannels.length === 0 && (
              <p className="pc-side-empty">No active game channel matches “{channelQuery}”.</p>
            )}
          </div>
          <div className="pc-side-rules">
            <span className="pc-panel-kicker">
              <Shield size={12} /> LOBBY RULES
            </span>
            <ul>
              {PUBLIC_CHAT_RULES.map((rule) => (
                <li key={rule}>
                  <CheckCircle2 size={12} /> {rule}
                </li>
              ))}
            </ul>
            <p>Need a private room? Accept or post a challenge card. Public chat never opens unrestricted DMs.</p>
          </div>
        </aside>

        {/* ---------------- PUBLIC CHANNEL ---------------- */}
        <main className="pc-room">
          <header className="pc-room-head">
            <div className="pc-room-title-wrap">
              <div
                className="pc-room-avatar"
                style={{ background: `${game.accent}22`, color: avatarInk(game.accent), borderColor: `${game.accent}55` }}
              >
                {game.shortName.slice(0, 2).toUpperCase()}
              </div>
              <div>
                <div className="pc-room-title-row">
                  <h2>{channelLabel(game)}</h2>
                  <Badge tone="cyan" className="pc-public-badge">
                    <Radio size={11} /> Public LFG
                  </Badge>
                  {isStaff && !liveLobby && (
                    <Badge tone="amber" className="pc-staff-badge">
                      <Shield size={11} /> Staff Mod Tools
                    </Badge>
                  )}
                </div>
                <p className="pc-room-sub">
                  {game.name} · <span className="pc-online-inline"><span className="pc-live-dot" /> {formatOnlineCount(online)} players online</span> · everyone can see this feed
                </p>
              </div>
            </div>
            <div className="pc-room-stats">
              {liveLobby && (
                <span
                  className="pc-room-stat pc-room-live"
                  title="Live public lobby: messages are stored in Supabase and shared with every player."
                >
                  <Radio size={13} /> Live · Supabase
                </span>
              )}
              <span className="pc-room-stat">
                <Clock size={13} /> {liveLobby ? 'Server moderation' : `Slow mode ${slowLeft > 0 ? `${slowLeft}s` : 'ready'}`}
              </span>
            </div>
          </header>

          <div className="pc-feed" ref={feedRef} aria-live="polite">
            <div className="pc-feed-rules">
              <Shield size={13} />
              <span>Public feed: external links, CashApp / Venmo / PayPal handles and competitor sites are blocked.</span>
            </div>

            {channelMessages.length === 0 && (
              <div className="pc-feed-empty">
                <MessageSquare size={24} />
                <strong>Be the first to post in {channelLabel(game)}</strong>
                <p>Say hello, post a Quick Challenge, or use Post Match / LFG to find a teammate.</p>
              </div>
            )}

            {channelMessages.map((message) => {
              if (message.lfg) return renderLfgCard(message, message.lfg);
              const own = message.authorId === ownAuthorId;
              const authorBanned = bannedUsers.has(message.authorId);
              const authorAccent =
                own ? db.profile.accent : findPlayer(message.authorId)?.accent ?? '#9b8cff';
              return (
                <div key={message.id} className={`pc-msg ${own ? 'own' : ''} ${message.authorRole === 'admin' ? 'is-admin' : ''}`}>
                  <div className="pc-msg-rail">
                    <button
                      type="button"
                      className="pc-avatar-btn"
                      onClick={() => openProfile(message.authorId, message.authorName, authorAccent)}
                      title="View public profile"
                      aria-label={`View ${message.authorName}'s public profile`}
                    >
                      <Avatar name={message.authorName} accent={authorAccent} size={34} />
                    </button>
                  </div>
                  <div className="pc-msg-main">
                    <div className="pc-msg-head">
                      <button
                        type="button"
                        className="pc-author-btn"
                        onClick={() => openProfile(message.authorId, message.authorName, authorAccent)}
                      >
                        {message.authorName}
                      </button>
                      {message.authorRole === 'admin' && <span className="pc-admin-tag">[ADMIN]</span>}
                      {own && <span className="pc-you-tag">You</span>}
                      <time title={formatDateTime(message.createdAt)}>{relativeTime(message.createdAt, now)}</time>
                    </div>
                    {authorBanned && !isStaff ? (
                      <p className="pc-msg-hidden">
                        <Ban size={13} /> Message hidden — this user is banned from public game chat.
                      </p>
                    ) : (
                      <>
                        <p className="pc-msg-text">{message.body}</p>
                        {authorBanned && (
                          <p className="pc-msg-hidden">
                            <Ban size={13} /> Banned author — visible to staff only.
                          </p>
                        )}
                      </>
                    )}
                    {!own && !liveLobby && (
                      <div className="pc-msg-actions">
                        <button
                          type="button"
                          className="pc-msg-act"
                          onClick={() => openReport(message)}
                          title="Report this message to Admins"
                        >
                          <Flag size={12} /> Report User
                        </button>
                      </div>
                    )}
                    {!liveLobby && renderModerationTools(message)}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="pc-composer">
            {feedback && (
              <div className={`pc-feedback ${feedback.tone}`} role="alert">
                <AlertTriangle size={14} /> <span>{feedback.message}</span>
                <button type="button" onClick={() => setFeedback(null)} aria-label="Dismiss message">
                  <X size={13} />
                </button>
              </div>
            )}
            {composerBlocked ? (
              <div className="pc-restricted">
                {restriction?.type === 'banned' ? <Ban size={18} /> : <VolumeX size={18} />}
                <div>
                  <strong>
                    {restriction?.type === 'banned'
                      ? 'You are banned from public game chat.'
                      : `You are muted in public game chat${restriction?.until ? ` until ${new Date(restriction.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}.`}
                  </strong>
                  <span>
                    {restriction?.reason ?? 'Contact support if you believe this is a mistake.'} Private match
                    chats for your active matches are not affected.
                  </span>
                </div>
              </div>
            ) : (
              <div className="pc-compose-row">
                <div className="pc-input-wrap">
                  <input
                    type="text"
                    className="pc-input"
                    maxLength={MAX_PUBLIC_CHAT_LENGTH}
                    value={text}
                    onChange={(event) => {
                      setText(event.target.value);
                      if (feedback) setFeedback(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.shiftKey) {
                        event.preventDefault();
                        if (!text.trim() || liveSending) return;
                        if (!liveLobby && slowLeft > 0) {
                          setFeedback({
                            tone: 'error',
                            message: `Slow mode is on: wait ${slowLeft}s before sending another message.`,
                          });
                          return;
                        }
                        void handleSend();
                      }
                    }}
                    placeholder={`Message ${channelLabel(game)} — find opponents or teammates…`}
                    aria-label={`Message ${channelLabel(game)}`}
                  />
                  <span className="pc-char-count">
                    {text.length}/{MAX_PUBLIC_CHAT_LENGTH}
                  </span>
                </div>
                {!liveLobby && (
                  <button
                    type="button"
                    className="pc-lfg-btn"
                    onClick={openLfgModal}
                    title="Post a structured Quick Challenge / LFG card"
                  >
                    <Plus size={16} /> Post Match / LFG
                  </button>
                )}
                <button
                  type="button"
                  className="pc-send-btn"
                  onClick={() => void handleSend()}
                  disabled={!text.trim() || liveSending || (!liveLobby && slowLeft > 0)}
                  title={
                    liveSending
                      ? 'Sending…'
                      : !liveLobby && slowLeft > 0
                        ? `Slow mode — wait ${slowLeft}s`
                        : 'Send message'
                  }
                >
                  {liveSending ? (
                    <>
                      <Clock size={15} /> Sending…
                    </>
                  ) : !liveLobby && slowLeft > 0 ? (
                    <>
                      <Clock size={15} /> {slowLeft}s
                    </>
                  ) : (
                    <>
                      <Send size={15} /> Send
                    </>
                  )}
                </button>
              </div>
            )}
            <div className="pc-compose-foot">
              <span>
                <Radio size={11} />{' '}
                {liveLobby ? 'Live public lobby · stored in Supabase · visible to everyone' : 'Public channel · visible to everyone'}
              </span>
              <span>
                <Clock size={11} />{' '}
                {liveLobby
                  ? 'No links, payment handles or competitor sites'
                  : '3-second slow mode · no links, payment handles or competitor sites'}
              </span>
            </div>
          </div>
        </main>

        {/* ---------------- ACTIVE MATCH ROOMS DOCK ---------------- */}
        <aside className="pc-dock" aria-label="Active match rooms">
          <div className="pc-panel-head">
            <span className="pc-panel-kicker">
              <Lock size={12} /> PRIVATE LAYER
            </span>
            <strong>Active Match Rooms</strong>
            <p>Each room is keyed to a match ID or tournament bracket match ID.</p>
          </div>
          <div className="pc-dock-list">
            {activeRooms.length === 0 && (
              <div className="pc-dock-empty">
                <Lock size={18} />
                <p>No live match rooms right now.</p>
                <span>Accept a challenge card or post your own to open a private room.</span>
              </div>
            )}
            {activeRooms.map((room) => (
              <Link key={room.key} to={room.to} className="pc-dock-room">
                <div className="pc-dock-room-top">
                  <span className="pc-dock-room-title">{room.title}</span>
                  <Badge tone={chatStatusTone(room.status)}>{chatStatusLabel(room.status)}</Badge>
                </div>
                <span className="pc-dock-room-game">
                  {room.key.startsWith('tournament:') ? <Trophy size={12} /> : <Swords size={12} />}
                  {room.gameName}
                </span>
                <span className="pc-dock-room-cta">Open split-screen match room →</span>
              </Link>
            ))}
          </div>
          <div className="pc-dock-access">
            <ShieldAlert size={14} />
            <p>
              <strong>Strict access:</strong> only the two competing players and platform Admins can read or
              write in a match room. Rooms lock permanently when the match ends.
            </p>
          </div>
        </aside>
      </div>

      {/* ================= LFG POST MODAL ================= */}
      <Modal
        open={lfgOpen}
        onClose={() => setLfgOpen(false)}
        size="md"
        labelledBy="lfg-modal-title"
        className="chat-modal"
      >
        <div className="modal-head chat-modal-head">
          <div>
            <span className="eyebrow">
              <Swords size={12} /> QUICK CHALLENGE / LFG · {channelLabel(game).toUpperCase()}
            </span>
            <h2 id="lfg-modal-title">Post Match / LFG</h2>
            <p>Posts a structured, clickable card directly into the public {channelLabel(game)} feed.</p>
          </div>
          <ModalClose onClose={() => setLfgOpen(false)} />
        </div>
        <div className="modal-body chat-modal-body">
          {lfgError && (
            <div className="pc-inline-error" role="alert">
              <AlertTriangle size={15} /> <span>{lfgError}</span>
            </div>
          )}
          <div className="chat-field">
            <label>Post Type</label>
            <div className="lfg-kind-grid">
              {LFG_KIND_OPTIONS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className={`lfg-kind-option ${lfgKind === option.id ? 'active' : ''}`}
                  onClick={() => setLfgKind(option.id)}
                >
                  <strong>{option.label}</strong>
                  <span>{option.hint}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="chat-field">
            <label htmlFor="lfg-format">Format</label>
            <select
              id="lfg-format"
              className="chat-select"
              value={lfgFormat}
              onChange={(event) => {
                const value = event.target.value;
                setLfgFormat(value);
                if (/duo|squad|team|partner|2v2/i.test(value)) setLfgKind('squad');
              }}
            >
              {formatOptions.map((format) => (
                <option key={format} value={format}>
                  {format}
                </option>
              ))}
            </select>
          </div>
          <div className="chat-field-row">
            <div className="chat-field">
              <label htmlFor="lfg-input">Console / Input</label>
              <select
                id="lfg-input"
                className="chat-select"
                value={lfgInput}
                onChange={(event) => setLfgInput(event.target.value)}
              >
                {LFG_INPUT_OPTIONS.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </div>
            <div className="chat-field">
              <label htmlFor="lfg-wager">Entry Fee</label>
              <select
                id="lfg-wager"
                className="chat-select"
                value={lfgWager}
                onChange={(event) => setLfgWager(event.target.value)}
              >
                {LFG_WAGER_OPTIONS.map((option) => (
                  <option key={option.label} value={option.label}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="lfg-modal-preview">
            <span className="lfg-kind-pill">{lfgKind === 'squad' ? 'Squad Up' : 'LFG'}</span>
            <div>
              <strong>{lfgFormat || 'Choose a format'}</strong>
              <span>
                {lfgInput} · {lfgWager} · Action button: {lfgKind === 'squad' ? 'Join Squad' : 'Accept Challenge'}
              </span>
            </div>
          </div>
          <p className="chat-modal-note">
            <Shield size={13} /> Public cards cannot contain external links or payment handles. Entry fees are
            funded only through the platform wallet when a player accepts.
          </p>
          <div className="chat-modal-actions">
            <button type="button" className="chat-btn ghost" onClick={() => setLfgOpen(false)}>
              Cancel
            </button>
            <button type="button" className="chat-btn primary" onClick={submitLfg}>
              <Plus size={15} /> Post Match / LFG
            </button>
          </div>
        </div>
      </Modal>

      {/* ================= ACCEPT / JOIN CONFIRMATION MODAL ================= */}
      <Modal
        open={Boolean(pendingAccept)}
        onClose={() => setPendingAccept(null)}
        size="sm"
        labelledBy="accept-modal-title"
        className="chat-modal"
      >
        {pendingAccept && (
          <>
            <div className="modal-head chat-modal-head">
              <div>
                <span className="eyebrow">
                  {pendingAccept.lfg.kind === 'squad' ? <UserPlus size={12} /> : <Swords size={12} />}{' '}
                  {pendingAccept.lfg.kind === 'squad' ? 'JOIN SQUAD' : 'ACCEPT CHALLENGE'}
                </span>
                <h2 id="accept-modal-title">
                  {pendingAccept.lfg.kind === 'squad' ? 'Join this squad?' : 'Lock in this challenge?'}
                </h2>
                <p>Review the card posted by @{pendingAccept.lfg.creatorName} in {channelLabel(game)}.</p>
              </div>
              <ModalClose onClose={() => setPendingAccept(null)} />
            </div>
            <div className="modal-body chat-modal-body">
              {acceptError && (
                <div className="pc-inline-error" role="alert">
                  <AlertTriangle size={15} /> <span>{acceptError}</span>
                </div>
              )}
              <div className="accept-summary">
                <div>
                  <span>Format</span>
                  <strong>{pendingAccept.lfg.format}</strong>
                </div>
                <div>
                  <span>Console / Input</span>
                  <strong>{pendingAccept.lfg.input}</strong>
                </div>
                <div>
                  <span>Entry Fee</span>
                  <strong>{pendingAccept.lfg.wagerLabel}</strong>
                </div>
                <div>
                  <span>Opponent / Host</span>
                  <strong>@{pendingAccept.lfg.creatorName}</strong>
                </div>
              </div>
              {pendingAccept.lfg.kind === 'challenge' ? (
                <div className="accept-notice">
                  <Lock size={15} />
                  <p>
                    {pendingAccept.lfg.entryFee > 0 ? (
                      <>
                        <strong>{money(pendingAccept.lfg.entryFee)} entry</strong> will be taken from your wallet
                        (Play Credits first, then Available Cash).{' '}
                      </>
                    ) : (
                      <>
                        <strong>Free / practice match</strong> — no entry fee is charged.{' '}
                      </>
                    )}
                    A private match room opens instantly with @{pendingAccept.lfg.creatorName}. The card badge
                    changes to <strong>Match Filled</strong>, and chat locks when the match ends.
                  </p>
                </div>
              ) : (
                <div className="accept-notice">
                  <Users size={15} />
                  <p>
                    You will join @{pendingAccept.lfg.creatorName}&apos;s squad post for{' '}
                    <strong>{pendingAccept.lfg.format}</strong> ({pendingAccept.lfg.input}). The card badge changes
                    to <strong>Match Filled</strong>. Use public chat or a real match room once a match is created —
                    unrestricted DMs never open from the lobby.
                  </p>
                </div>
              )}
              <div className="chat-modal-actions">
                <button type="button" className="chat-btn ghost" onClick={() => setPendingAccept(null)}>
                  Cancel
                </button>
                <button type="button" className="chat-btn primary" onClick={confirmAccept}>
                  {pendingAccept.lfg.kind === 'squad' ? (
                    <>
                      <UserPlus size={15} /> Confirm &amp; Join Squad
                    </>
                  ) : (
                    <>
                      <Swords size={15} /> Confirm &amp; Open Match Room
                    </>
                  )}
                </button>
              </div>
            </div>
          </>
        )}
      </Modal>

      {/* ================= REPORT MODAL ================= */}
      <Modal
        open={Boolean(reportTarget)}
        onClose={() => setReportTarget(null)}
        size="sm"
        labelledBy="report-modal-title"
        className="chat-modal"
      >
        {reportTarget && (
          <>
            <div className="modal-head chat-modal-head">
              <div>
                <span className="eyebrow">
                  <Flag size={12} /> REPORT USER · PUBLIC LOBBY
                </span>
                <h2 id="report-modal-title">Report {reportTarget.authorName}</h2>
                <p>Admins review reported public messages and can mute or ban repeat offenders.</p>
              </div>
              <ModalClose onClose={() => setReportTarget(null)} />
            </div>
            <div className="modal-body chat-modal-body">
              {reportError && (
                <div className="pc-inline-error" role="alert">
                  <AlertTriangle size={15} /> <span>{reportError}</span>
                </div>
              )}
              <div className="report-quote">“{reportTarget.body}”</div>
              <div className="chat-field">
                <label htmlFor="report-reason">Reason</label>
                <select
                  id="report-reason"
                  className="chat-select"
                  value={reportReason}
                  onChange={(event) => setReportReason(event.target.value)}
                >
                  {CHAT_REPORT_REASONS.map((reason) => (
                    <option key={reason} value={reason}>
                      {reason}
                    </option>
                  ))}
                </select>
              </div>
              <div className="chat-field">
                <label htmlFor="report-details">Details (optional)</label>
                <textarea
                  id="report-details"
                  className="chat-textarea"
                  rows={3}
                  maxLength={300}
                  value={reportDetails}
                  onChange={(event) => setReportDetails(event.target.value)}
                  placeholder="What happened? Add context for the moderation team."
                />
              </div>
              <div className="chat-modal-actions">
                <button type="button" className="chat-btn ghost" onClick={() => setReportTarget(null)}>
                  Cancel
                </button>
                <button type="button" className="chat-btn danger" onClick={submitReport}>
                  <Flag size={15} /> Submit Report
                </button>
              </div>
            </div>
          </>
        )}
      </Modal>

      {/* ================= PUBLIC PROFILE MODAL ================= */}
      <Modal
        open={Boolean(profileTarget && profilePlayer)}
        onClose={() => {
          setProfileTarget(null);
          setChallengeTarget(null);
        }}
        size="sm"
        labelledBy="public-profile-title"
        className="chat-modal"
      >
        {profileTarget && profilePlayer && (
          <>
            <div className="modal-head chat-modal-head">
              <div>
                <span className="eyebrow">
                  <Users size={12} /> PUBLIC PLAYER PROFILE
                </span>
                <h2 id="public-profile-title">{profilePlayer.username}</h2>
                <p>Public lobby profile and win-rate stats. No unrestricted private DMs from the lobby.</p>
              </div>
              <ModalClose
                onClose={() => {
                  setProfileTarget(null);
                  setChallengeTarget(null);
                }}
              />
            </div>
            <div className="modal-body chat-modal-body">
              <div className="pub-profile-head">
                <Avatar name={profilePlayer.username} accent={profilePlayer.accent} size={58} />
                <div>
                  <strong>{profilePlayer.username}</strong>
                  <span>
                    {db.games.find((item) => item.id === game.id)?.name ?? game.name} lobby ·{' '}
                    {profilePlayer.gamertag}
                  </span>
                  <div className="pub-profile-badges">
                    <Badge tone="violet">SR {profilePlayer.sr}</Badge>
                    <Badge tone="emerald">{formatWinRate(profilePlayer.wins, profilePlayer.losses)} win rate</Badge>
                    <Badge tone="cyan">{profilePlayer.fairPlayPct}% fair play</Badge>
                  </div>
                </div>
              </div>
              <div className="pub-stats-grid">
                <div>
                  <span>Wins</span>
                  <strong>{profilePlayer.wins}</strong>
                </div>
                <div>
                  <span>Losses</span>
                  <strong>{profilePlayer.losses}</strong>
                </div>
                <div>
                  <span>Total Matches</span>
                  <strong>{profilePlayer.wins + profilePlayer.losses}</strong>
                </div>
                <div>
                  <span>Recent Form</span>
                  <strong className="pub-form">
                    {profilePlayer.recentForm.length > 0 ? profilePlayer.recentForm.join(' · ') : '—'}
                  </strong>
                </div>
              </div>
              <div className="pub-profile-note">
                <Shield size={14} />
                <p>
                  Lobby profiles never open private messages. Send a <strong>Match Challenge</strong> to post a
                  public structured callout card in {channelLabel(game)}. Private chat only opens inside a real
                  match room between the competing players and Admins.
                </p>
              </div>
              <div className="chat-modal-actions">
                <button
                  type="button"
                  className="chat-btn ghost"
                  onClick={() => {
                    setProfileTarget(null);
                    setChallengeTarget(null);
                  }}
                >
                  Close
                </button>
                {!ownProfileView && !liveLobby ? (
                  <button
                    type="button"
                    className="chat-btn primary"
                    onClick={() => openDirectChallenge(profilePlayer.username)}
                  >
                    <Swords size={15} /> Send Match Challenge
                  </button>
                ) : (
                  <span className="pub-own-note">
                    {ownProfileView
                      ? 'This is your public profile'
                      : 'Live lobby chat — use the feed or Online Matches to challenge players.'}
                  </span>
                )}
              </div>
            </div>
          </>
        )}
      </Modal>

      {/* ================= DIRECT MATCH CHALLENGE MODAL ================= */}
      <Modal
        open={Boolean(challengeTarget)}
        onClose={() => setChallengeTarget(null)}
        size="sm"
        labelledBy="challenge-modal-title"
        className="chat-modal"
      >
        {challengeTarget && (
          <>
            <div className="modal-head chat-modal-head">
              <div>
                <span className="eyebrow">
                  <Swords size={12} /> SEND MATCH CHALLENGE
                </span>
                <h2 id="challenge-modal-title">Challenge @{challengeTarget.username}</h2>
                <p>Posts a public callout card in {channelLabel(game)}. Only the tagged player can accept.</p>
              </div>
              <ModalClose onClose={() => setChallengeTarget(null)} />
            </div>
            <div className="modal-body chat-modal-body">
              {challengeError && (
                <div className="pc-inline-error" role="alert">
                  <AlertTriangle size={15} /> <span>{challengeError}</span>
                </div>
              )}
              <div className="chat-field">
                <label htmlFor="challenge-format">Format</label>
                <select
                  id="challenge-format"
                  className="chat-select"
                  value={challengeTarget.format}
                  onChange={(event) => setChallengeTarget({ ...challengeTarget, format: event.target.value })}
                >
                  {formatOptions.map((format) => (
                    <option key={format} value={format}>
                      {format}
                    </option>
                  ))}
                </select>
              </div>
              <div className="chat-field-row">
                <div className="chat-field">
                  <label htmlFor="challenge-input">Console / Input</label>
                  <select
                    id="challenge-input"
                    className="chat-select"
                    value={challengeTarget.input}
                    onChange={(event) => setChallengeTarget({ ...challengeTarget, input: event.target.value })}
                  >
                    {LFG_INPUT_OPTIONS.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="chat-field">
                  <label htmlFor="challenge-wager">Entry Fee</label>
                  <select
                    id="challenge-wager"
                    className="chat-select"
                    value={challengeTarget.wagerLabel}
                    onChange={(event) => setChallengeTarget({ ...challengeTarget, wagerLabel: event.target.value })}
                  >
                    {LFG_WAGER_OPTIONS.map((option) => (
                      <option key={option.label} value={option.label}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="accept-notice">
                <Shield size={15} />
                <p>
                  This creates a visible LFG card tagged <strong>@{challengeTarget.username}</strong> in{' '}
                  {channelLabel(game)}. It does not open a private DM — a private match room is created only if
                  the tagged player accepts and a real match starts.
                </p>
              </div>
              <div className="chat-modal-actions">
                <button type="button" className="chat-btn ghost" onClick={() => setChallengeTarget(null)}>
                  Cancel
                </button>
                <button type="button" className="chat-btn primary" onClick={submitDirectChallenge}>
                  <Swords size={15} /> Post Match Challenge
                </button>
              </div>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}
