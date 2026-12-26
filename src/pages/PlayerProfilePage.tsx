import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  BadgeCheck,
  CalendarDays,
  CheckCircle2,
  Clock,
  Crown,
  Crosshair,
  ExternalLink,
  Gamepad2,
  Hexagon,
  Info,
  Lock,
  Pencil,
  Play,
  Radio,
  RotateCcw,
  Save,
  ShieldCheck,
  Swords,
  Target,
  Trophy,
  Tv,
  UserRound,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { StreamSelfTestCard } from '../components/StreamSelfTestCard';
import { LaunchChecklist } from '../components/LaunchChecklist';
import { WinReceiptButton } from '../components/WinReceiptButton';
import { TwitchConnectCard } from '../components/TwitchConnectCard';
import { liveHistoryReceiptEligibility } from '../lib/winReceipts';
import { PlayerMatchAlertsControl } from '../components/PlayerMatchAlerts';
import { Avatar, CopyButton, ProgressBar, SrPill } from '../components/ui';
import { MOCK_PLAYERS, findPlayer } from '../data/seed';
import { ACCOUNT_META, TIER_META, TIER_ORDER, getTier } from '../data/games';
import { formatDateTime, formatWinRate, money } from '../lib/format';
import { bucketLabel } from '../lib/monetization';
import { pctLabel } from '../lib/fees';
import { ACCOUNT_OPTIONS } from '../lib/platform';
import { twitchChannelUrl } from '../lib/twitch';
import {
  fetchMyProfileLock,
  fetchPlayerLinkedGamertags,
  fetchPublicPlayerProfile,
  updateMyInGameGamertag,
  type ProfileLockState,
  type PublicHighlightClip,
  type PublicMatchHistoryItem,
  type PublicPlayerProfile,
} from '../lib/playerProfile';
import {
  effectiveLinkedGamertags,
  gamertagRequirement,
  linkedGamertagSource,
} from '../lib/gamertags';
import type { AccountKey, AppDatabase } from '../types';

const UNLOCKED: ProfileLockState = {
  gamertag_locked: false,
  gamertag_reason: null,
  twitch_locked: false,
  twitch_reason: null,
  reason: null,
};

function accountIcon(key: AccountKey): typeof Crosshair {
  switch (key) {
    case 'activision':
      return Crosshair;
    case 'epic':
      return Hexagon;
    case '2k':
    case 'sports':
      return Trophy;
    case 'mlb':
    case 'pool':
      return Target;
    default:
      return Gamepad2;
  }
}

function safeDate(value: string | null | undefined): string {
  if (!value) return '—';
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? formatDateTime(ms) : '—';
}

function accountAge(createdAt: string): string {
  const days = Math.max(0, Math.floor((Date.now() - Date.parse(createdAt)) / 86_400_000));
  if (days >= 365) {
    const years = Math.floor(days / 365);
    const remDays = days % 365;
    return `${years} year${years === 1 ? '' : 's'}${remDays ? `, ${remDays} day${remDays === 1 ? '' : 's'}` : ''}`;
  }
  if (days >= 30) return `${Math.floor(days / 30)} month${Math.floor(days / 30) === 1 ? '' : 's'}, ${days % 30} day${days % 30 === 1 ? '' : 's'}`;
  return `${days} day${days === 1 ? '' : 's'}`;
}

function isDirectVideo(url: string | null): boolean {
  return Boolean(url && /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(url));
}

/** Sandbox-only profile preview when Supabase is not configured. */
function buildDemoProfile(db: AppDatabase, username: string, own: boolean): PublicPlayerProfile | null {
  if (own) {
    const p = db.profile;
    const completed = db.matches.filter((m) => m.status === 'completed' && m.result);
    const wins = p.wins;
    const losses = p.losses;
    let streak = 0;
    for (const form of p.recentForm) {
      if (form === 'W') streak += 1;
      else break;
    }
    const earnings = db.transactions
      .filter((t) => t.type === 'winnings' && t.status === 'Completed')
      .reduce((sum, t) => sum + Math.max(0, t.amount), 0);
    const history: PublicMatchHistoryItem[] = completed.map((m) => {
      const opp = findPlayer(m.opponentId);
      const game = db.games.find((g) => g.id === m.game);
      const won = m.result === 'win';
      return {
        id: m.id,
        match_id: m.id,
        match_type: 'H2H',
        tournament_id: null,
        tournament_match_id: null,
        tournament_title: null,
        opponent_username: opp?.username ?? 'Opponent',
        game_id: m.game,
        game_title: game?.name ?? m.game,
        format: m.format,
        entry_fee: m.entryFee,
        payout: won ? m.netPayout : 0,
        score_own: m.myScore,
        score_opponent: m.oppScore,
        primary_label: 'Score',
        secondary_label: null,
        result: won ? 'WIN' : 'LOSS',
        status: 'COMPLETED',
        ai_verified: false,
        resolution_rule: null,
        ai_confidence: null,
        occurred_at: new Date(m.createdAt).toISOString(),
        completed_at: new Date(m.createdAt).toISOString(),
        clips: [],
      };
    });
    const byGame = new Map<string, PublicPlayerProfile['per_game_stats'][number]>();
    for (const m of completed) {
      const game = db.games.find((g) => g.id === m.game);
      const cur =
        byGame.get(m.game) ??
        { game_id: m.game, game_title: game?.name ?? m.game, matches: 0, kills: 0, damage: 0, assists: 0, contracts: 0, points: 0 };
      cur.matches += 1;
      if (/kill/i.test(m.format)) cur.kills += m.myScore ?? 0;
      cur.points += m.myScore ?? 0;
      byGame.set(m.game, cur);
    }
    return {
      id: p.id,
      username: p.username,
      display_name: p.username,
      avatar_url: null,
      created_at: new Date(p.createdAt ?? Date.now() - 186 * 86_400_000).toISOString(),
      skill_rating: p.sr,
      mmr_rating: p.sr,
      account_level: 1,
      in_game_gamertag: p.gamertag,
      twitch_login: p.twitchHandle ?? null,
      twitch_username: p.twitchHandle ?? null,
      twitch_user_id: p.twitchUserId ?? null,
      twitch_connected: Boolean(p.twitchUserId),
      twitch_avatar_url: null,
      twitch_broadcaster_type: 'affiliate',
      twitch_account_created_at: p.createdAt ? new Date(p.createdAt - 400 * 86_400_000).toISOString() : null,
      vip_active: db.membership.active,
      vip_plan: db.membership.active ? db.monetization.tierName || 'VIP Pass' : null,
      wins,
      losses,
      win_rate: wins + losses > 0 ? Math.round((wins / (wins + losses)) * 1000) / 10 : 0,
      win_streak: streak,
      total_earnings: earnings,
      per_game_stats: [...byGame.values()],
      match_history: history.sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at)),
    };
  }
  const p = MOCK_PLAYERS.find((item) => item.username.toLowerCase() === username.toLowerCase());
  if (!p) return null;
  const games = db.games.filter((g) => g.status === 'active').slice(0, 1);
  return {
    id: p.id,
    username: p.username,
    display_name: p.username,
    avatar_url: null,
    created_at: new Date(Date.now() - 260 * 86_400_000).toISOString(),
    skill_rating: p.sr,
    mmr_rating: p.sr,
    account_level: 1,
    in_game_gamertag: p.gamertag,
    twitch_login: p.twitchHandle ?? null,
    twitch_username: p.twitchHandle ?? null,
    twitch_user_id: p.twitchHandle ? `demo-${p.id}` : null,
    twitch_connected: Boolean(p.twitchHandle),
    twitch_avatar_url: null,
    twitch_broadcaster_type: 'affiliate',
    twitch_account_created_at: null,
    vip_active: false,
    vip_plan: null,
    wins: p.wins,
    losses: p.losses,
    win_rate: p.wins + p.losses > 0 ? Math.round((p.wins / (p.wins + p.losses)) * 1000) / 10 : 0,
    win_streak: p.recentForm.findIndex((f) => f !== 'W') === -1 ? p.recentForm.length : p.recentForm.findIndex((f) => f !== 'W'),
    total_earnings: 0,
    per_game_stats: games.map((g) => ({
      game_id: g.id,
      game_title: g.name,
      matches: 0,
      kills: 0,
      damage: 0,
      assists: 0,
      contracts: 0,
      points: 0,
    })),
    match_history: [],
  };
}

function ClipPlayer({ clip }: { clip: PublicHighlightClip }) {
  const url = clip.playable_url || clip.url;
  if (!url) return null;
  return (
    <div className="pp-clip">
      {isDirectVideo(url) ? (
        <video className="pp-clip-video" src={url} controls playsInline preload="metadata" aria-label={clip.label || 'AI highlight clip'} />
      ) : (
        <a className="pp-clip-link" href={url} target="_blank" rel="noopener noreferrer">
          <span className="pp-clip-play">
            <Play size={16} />
          </span>
          <span>
            <strong>{clip.label || 'AI highlight clip'}</strong>
            <em>Open playable clip</em>
          </span>
          <ExternalLink size={13} />
        </a>
      )}
      <span className="pp-clip-meta">
        <Clock size={11} /> {clip.video_seconds ? `${Math.round(clip.video_seconds)}s clip` : 'Highlight clip'} · 7-day retention
        {clip.expires_at ? ` · until ${safeDate(clip.expires_at)}` : ''}
      </span>
    </div>
  );
}

function MatchHistoryCard({
  match,
  own = false,
  live = false,
}: {
  match: PublicMatchHistoryItem;
  own?: boolean;
  live?: boolean;
}) {
  const score =
    match.score_own !== null || match.score_opponent !== null
      ? `${match.score_own ?? '—'} – ${match.score_opponent ?? '—'}`
      : '—';
  const tone = match.result === 'WIN' ? 'win' : match.result === 'LOSS' ? 'loss' : 'neutral';
  const liveReceipt = live && own ? liveHistoryReceiptEligibility(match) : null;
  return (
    <article className="pp-match-card">
      <header className="pp-match-head">
        <div className="pp-match-title">
          <span className={`pp-type-badge ${match.match_type === 'TOURNAMENT' ? 'is-bracket' : ''}`}>
            {match.match_type === 'TOURNAMENT' ? <Trophy size={12} /> : <Swords size={12} />}
            {match.match_type === 'TOURNAMENT' ? 'BRACKET TOURNAMENT' : 'H2H'}
          </span>
          <strong>{match.game_title}</strong>
          <span>{match.format}</span>
        </div>
        <div className="pp-match-tags">
          <span className={`pp-result-badge ${tone}`}>{match.result}</span>
          <span className={`pp-status-badge status-${match.status.toLowerCase()}`}>{match.status}</span>
          {match.ai_verified && (
            <span className="pp-ai-badge">
              <ShieldCheck size={12} /> AI Verified
            </span>
          )}
        </div>
      </header>
      <div className="pp-match-body">
        <div className="pp-match-vs">
          <div>
            <span>OPPONENT</span>
            <strong>vs {match.opponent_username || 'Opponent'}</strong>
          </div>
          <div>
            <span>SCORE {match.primary_label ? `(${match.primary_label})` : ''}</span>
            <strong className="mono">{score}</strong>
          </div>
          <div>
            <span>PAYOUT</span>
            <strong className="pp-payout">{money(Number(match.payout) || 0)}</strong>
          </div>
          <div>
            <span>PLAYED</span>
            <strong>{safeDate(match.occurred_at)}</strong>
          </div>
        </div>
        {match.tournament_title && (
          <p className="pp-tourney-note">
            <Trophy size={12} /> {match.tournament_title}
            {match.tournament_match_id ? ` · match ${match.tournament_match_id}` : ''}
          </p>
        )}
        {match.clips.length > 0 ? (
          <div className="pp-clips">
            {match.clips.map((clip) => (
              <ClipPlayer key={clip.id} clip={clip} />
            ))}
          </div>
        ) : (
          <p className="pp-no-clips">No highlight clip available for this match.</p>
        )}
      </div>
      {own && match.result === 'WIN' && (live ? (
        liveReceipt && liveReceipt.state !== 'unavailable' ? (
          <div className="pp-receipt-row">
            <WinReceiptButton
              compact
              liveKey={liveReceipt.key}
              liveGraceUntil={liveReceipt.state === 'grace' ? liveReceipt.eligibleAt : null}
            />
          </div>
        ) : null
      ) : (
        <div className="pp-receipt-row">
          <WinReceiptButton compact matchId={match.match_id || match.id} />
        </div>
      ))}
    </article>
  );
}

export function PlayerProfilePage() {
  const { username: routeUsername } = useParams<{ username?: string }>();
  const isPublicView = Boolean(routeUsername);
  const backend = useBackend();
  const { db, toast, openVip, setLinkedAccount, resetDemo } = useApp();
  const live = backend.ready;

  const liveOwnUser = backend.profile?.username ?? null;
  const targetUsername = isPublicView
    ? decodeURIComponent(routeUsername ?? '')
    : live
      ? liveOwnUser ?? ''
      : db.profile.username;
  const isOwnView = !isPublicView;

  const [liveProfile, setLiveProfile] = useState<PublicPlayerProfile | null>(null);
  const [linkedGamertagMap, setLinkedGamertagMap] = useState<Record<string, string | null> | null>(null);
  const [loading, setLoading] = useState(live);
  const [error, setError] = useState<string | null>(null);
  const [lock, setLock] = useState<ProfileLockState>(UNLOCKED);
  const [tagDraft, setTagDraft] = useState('');
  const [tagTouched, setTagTouched] = useState(false);
  const [tagSaving, setTagSaving] = useState(false);
  const [tagError, setTagError] = useState<string | null>(null);
  const [demoTag, setDemoTag] = useState<string | null>(null);
  const [editingKey, setEditingKey] = useState<AccountKey | null>(null);
  const [linkDraft, setLinkDraft] = useState('');
  const [linkDraftError, setLinkDraftError] = useState('');
  const [resetArmed, setResetArmed] = useState(false);
  const linkInputRef = useRef<HTMLInputElement>(null);
  const resetTimer = useRef<number | null>(null);

  useEffect(() => {
    if (editingKey) linkInputRef.current?.focus();
  }, [editingKey]);

  useEffect(
    () => () => {
      if (resetTimer.current) window.clearTimeout(resetTimer.current);
    },
    [],
  );

  // Fetch the public profile (own or /player/:username) through the safe RPC.
  useEffect(() => {
    if (!live) {
      setLoading(false);
      setLiveProfile(null);
      setError(null);
      return;
    }
    if (isOwnView && backend.loading) {
      setLoading(true);
      return;
    }
    if (isOwnView && !backend.signedIn) {
      setLoading(false);
      setLiveProfile(null);
      return;
    }
    if (isOwnView && !liveOwnUser) {
      // Auth finished but the profile row did not load; leave the loading state with a clear error.
      setLoading(false);
      setLiveProfile(null);
      setError('Could not load your account profile. Sign in again to continue.');
      return;
    }
    if (!targetUsername) {
      setLoading(true);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchPublicPlayerProfile(targetUsername)
      .then((data) => {
        if (cancelled) return;
        setLiveProfile(data);
        if (!data) setError('This player profile could not be found or the profile service is not ready yet.');
      })
      .catch((err) => {
        if (cancelled) return;
        setLiveProfile(null);
        setError(err instanceof Error ? err.message : 'Could not load this player profile. Try again.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [live, isOwnView, targetUsername, backend.signedIn, backend.loading, backend.profile?.id, liveOwnUser]);

  // Own-profile lock state (Twitch reconnect + gamertag lock).
  const userId = backend.user?.id ?? null;
  useEffect(() => {
    if (!live || !isOwnView || !backend.signedIn || !userId) {
      setLock(UNLOCKED);
      return;
    }
    let cancelled = false;
    fetchMyProfileLock()
      .then((next) => {
        if (!cancelled) setLock(next);
      })
      .catch(() => {
        if (!cancelled) setLock(UNLOCKED);
      });
    return () => {
      cancelled = true;
    };
  }, [live, isOwnView, backend.signedIn, userId]);

  // Load every linked gamertag for the viewed player (live RPC, public fields only).
  useEffect(() => {
    if (!live || !targetUsername) {
      setLinkedGamertagMap(null);
      return undefined;
    }
    let cancelled = false;
    fetchPlayerLinkedGamertags(targetUsername)
      .then((map) => {
        if (!cancelled) setLinkedGamertagMap(map);
      })
      .catch(() => {
        if (!cancelled) setLinkedGamertagMap(null);
      });
    return () => {
      cancelled = true;
    };
  }, [live, targetUsername]);

  const demoProfile = useMemo(
    () => (live ? null : buildDemoProfile(db, targetUsername, isOwnView)),
    [live, db, targetUsername, isOwnView],
  );
  const profile = live
    ? liveProfile
    : demoProfile && demoTag
      ? { ...demoProfile, in_game_gamertag: demoTag }
      : demoProfile;

  // Seed the gamertag editor once the profile arrives.
  useEffect(() => {
    if (tagTouched) return;
    const current = live
      ? backend.profile?.in_game_gamertag ?? liveProfile?.in_game_gamertag ?? ''
      : demoTag ?? demoProfile?.in_game_gamertag ?? '';
    setTagDraft(current);
  }, [tagTouched, live, backend.profile?.in_game_gamertag, liveProfile?.in_game_gamertag, demoProfile?.in_game_gamertag, demoTag]);

  const reloadOwnProfile = async () => {
    if (!live) return;
    try {
      if (backend.signedIn) await backend.refresh();
    } catch {
      // Refresh errors are non-fatal; the profile reload below still runs.
    }
    if (targetUsername) {
      const data = await fetchPublicPlayerProfile(targetUsername).catch(() => null);
      if (data) setLiveProfile(data);
    }
  };

  const saveGamertag = async (event: FormEvent) => {
    event.preventDefault();
    const clean = tagDraft.trim();
    if (!/^[A-Za-z0-9_.\-#\[\] ]{2,32}$/.test(clean)) {
      setTagError('Use 2–32 letters, numbers, spaces, or _ . - # [ ] characters.');
      return;
    }
    if (lock.gamertag_locked) return;
    setTagSaving(true);
    setTagError(null);
    try {
      if (!live) {
        // Sandbox demo preview only: there is no database row to update.
        setDemoTag(clean);
        setTagDraft(clean);
        setTagTouched(false);
        toast('Sandbox preview: gamertag saved locally. Connect Supabase to update your live gamertag.', 'info');
        return;
      }
      const result = await updateMyInGameGamertag(clean);
      setLiveProfile((prev) => (prev ? { ...prev, in_game_gamertag: result.in_game_gamertag || clean } : prev));
      setTagDraft(result.in_game_gamertag || clean);
      setTagTouched(false);
      await reloadOwnProfile();
      toast('In-game gamertag updated. Previous gamertag saved to your history.', 'success');
    } catch (err) {
      setTagError(err instanceof Error ? err.message : 'Could not update the gamertag. Try again.');
    } finally {
      setTagSaving(false);
    }
  };

  /* ----------------------------- Gates ----------------------------- */
  if (live && isOwnView && !backend.loading && !backend.signedIn) {
    return (
      <div className="page pp-page">
        <div className="container pp-container">
          <section className="glass-panel pp-empty-card">
            <span className="eyebrow">PLAYER PROFILE // SIGN IN REQUIRED</span>
            <h1>Open your Player Profile</h1>
            <p>Sign in to view your career stats, connect Twitch, manage your in-game gamertag and test your stream.</p>
            <button type="button" className="btn btn-primary" onClick={() => backend.openAuth('signin')}>
              Sign in
            </button>
          </section>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="page pp-page">
        <div className="container pp-container">
          <section className="glass-panel pp-empty-card">
            <span className="eyebrow">PLAYER PROFILE</span>
            <h1>Loading player profile…</h1>
            <p>Fetching public identity, career stats and verified match history.</p>
          </section>
        </div>
      </div>
    );
  }

  if (!profile) {
    return (
      <div className="page pp-page">
        <div className="container pp-container">
          <section className="glass-panel pp-empty-card">
            <span className="eyebrow">PLAYER PROFILE // NOT FOUND</span>
            <h1>{targetUsername ? `@${targetUsername} is not available` : 'Your player profile is not available'}</h1>
            <p>{error || 'This player profile does not exist.'}</p>
            {isOwnView && live && !backend.signedIn ? (
              <button type="button" className="btn btn-primary" onClick={() => backend.openAuth('signin')}>
                Sign in
              </button>
            ) : (
              <Link to={isPublicView ? '/play' : '/profile'} className="btn btn-primary">
                <ArrowLeft size={15} /> Back
              </Link>
            )}
          </section>
        </div>
      </div>
    );
  }

  const completed = profile.match_history;
  const twitchUrl = profile.twitch_login ? twitchChannelUrl(profile.twitch_login) : null;
  const canEditOwn = isOwnView && (live ? backend.signedIn && backend.profile?.id === profile.id : true);
  const linkedProfileSource = live 
    ? linkedGamertagMap ?? {}
    : isOwnView
      ? db.profile.linkedAccounts
      : {};
  const linkedTags = effectiveLinkedGamertags(linkedProfileSource);
  const linkedKeySet = new Set<AccountKey>(linkedTags.map((item) => item.key));
  const linkedKeys = ACCOUNT_OPTIONS.filter((key) => linkedKeySet.has(key));
  const coreRequiredKeys: AccountKey[] = ['activision', 'epic', 'ea', 'xbox', '2k', 'mlb', 'apex'];
  const activeGameKeys = db.games
    .filter((game) => game.status === 'active')
    .map((game) => game.gamertagType);
  const unlinkedKeys = ACCOUNT_OPTIONS.filter(
    (key) =>
      !linkedKeySet.has(key) &&
      (activeGameKeys.includes(key) || coreRequiredKeys.includes(key)),
  );
  const accountKeys = [
    ...linkedKeys,
    ...unlinkedKeys.filter((key) => !linkedKeys.includes(key)),
  ];
  const linkedCount = linkedKeys.length;
  const skillRating = profile.skill_rating ?? profile.mmr_rating ?? 0;
  const tier = getTier(skillRating);
  const tierMeta = TIER_META[tier];
  const nextTierName = TIER_ORDER[TIER_ORDER.indexOf(tier) + 1];
  const nextMeta = nextTierName ? TIER_META[nextTierName] : null;
  const tierProgress = nextMeta
    ? Math.max(0, Math.min(100, ((skillRating - tierMeta.min) / (nextMeta.min - tierMeta.min)) * 100))
    : 100;
  const matchesPlayed = profile.wins + profile.losses;
  const fairPlayPct = isOwnView
    ? db.profile.fairPlayPct
    : findPlayer(profile.id)?.fairPlayPct ?? 100;
  const regionLabel = isOwnView
    ? db.profile.stateCode ?? db.onboarding.stateCode ?? 'U.S.'
    : 'U.S.';
  const isVip = isOwnView ? db.membership.active : profile.vip_active;
  const plan = db.monetization;
  const vipTierName = plan.tierName || 'VIP Pass';
  const canEditLinks = isOwnView;

  const beginLink = (key: AccountKey) => {
    setEditingKey(key);
    setLinkDraft('');
    setLinkDraftError('');
  };

  const saveLink = () => {
    if (!editingKey) return;
    const clean = linkDraft.trim();
    if (clean.length < 2) {
      setLinkDraftError('Enter a valid gamertag (at least 2 characters).');
      return;
    }
    setLinkedAccount(editingKey, clean);
    setEditingKey(null);
    setLinkDraft('');
    setLinkDraftError('');
  };

  const handleResetDemo = () => {
    if (!resetArmed) {
      setResetArmed(true);
      if (resetTimer.current) window.clearTimeout(resetTimer.current);
      resetTimer.current = window.setTimeout(() => setResetArmed(false), 3200);
      return;
    }
    setResetArmed(false);
    resetDemo();
  };

  return (
    <div className="page pp-page">
      <div className="container pp-container">
        <header className="pp-header">
          <div>
            <span className="eyebrow">
              <UserRound size={12} /> {isPublicView ? 'PUBLIC PLAYER PROFILE' : 'PLAYER PROFILE // MY ACCOUNT'}
              {!live && <em className="pp-demo-chip">SANDBOX PREVIEW</em>}
            </span>
            <h1>
              {profile.display_name || profile.username} <span className="pp-handle">@{profile.username}</span>
            </h1>
          </div>
          <div className="pp-header-actions">
            {!isOwnView && (
              <Link to="/play" className="btn btn-ghost btn-sm">
                <ArrowLeft size={14} /> Back to Arena
              </Link>
            )}
            {isOwnView && (
              <Link to="/wallet" className="btn btn-ghost btn-sm">
                Wallet &amp; Payouts
              </Link>
            )}
          </div>
        </header>

        {isOwnView && <LaunchChecklist />}

        <div className="pp-grid">
          <div className="pp-col-main">
            {/* Identity card */}
            <section className="glass-panel pp-identity-card">
              <div className="pp-identity-top">
                <span className={`pp-avatar-wrap ${profile.vip_active ? 'is-vip' : ''}`}>
                  {profile.avatar_url ? (
                    <img src={profile.avatar_url} alt="" className="pp-avatar-img" />
                  ) : (
                    <Avatar name={profile.username} accent={profile.vip_active ? '#e5a93b' : '#ff4655'} size={82} />
                  )}
                  {profile.vip_active && (
                    <span className="pp-vip-crest" aria-label="VIP member">
                      <Crown size={14} />
                    </span>
                  )}
                </span>
                <div className="pp-identity-copy">
                  <div className="pp-name-row">
                    <h2>{profile.username}</h2>
                    <BadgeCheck size={18} className="pp-verified-icon" aria-label="Verified player" />
                  </div>
                  <span className="mono-muted">{profile.in_game_gamertag || `#${profile.username}`}</span>
                  <div className="pp-badges">
                    <SrPill sr={skillRating} />
                    {profile.vip_active && (
                      <span className="pp-vip-badge">
                        <Crown size={11} /> {(profile.vip_plan || 'VIP Member').toUpperCase()}
                      </span>
                    )}
                    <span className="pp-neutral-badge">
                      <Target size={11} /> {regionLabel} · U.S. PLAYER
                    </span>
                    <span className="pp-neutral-badge">
                      <CalendarDays size={11} /> Joined {safeDate(profile.created_at)} · {accountAge(profile.created_at)}
                    </span>
                  </div>
                  <p className="pp-tag-line">
                    In-game gamertag: <strong>{profile.in_game_gamertag || 'Not set'}</strong>
                  </p>
                </div>
              </div>

              {linkedTags.length > 0 && (
                <div className="profile-linked-tags" aria-label="Linked gamertags">
                  {linkedTags.map((tag) => (
                    <span key={tag.key} className="profile-linked-tag">
                      <em>{tag.label}</em>
                      <strong>{tag.value}</strong>
                    </span>
                  ))}
                </div>
              )}

              <div className="tier-progress">
                <div className="tier-progress-top">
                  <span>
                    {nextTierName && nextMeta
                      ? `${nextMeta.min - skillRating} SR to next rank · ${nextTierName}`
                      : 'Peak tier reached'}
                  </span>
                  <span className="mono-muted">{Math.round(tierProgress)}%</span>
                </div>
                <ProgressBar value={tierProgress} tone={tier === 'Diamond' ? 'cyan' : 'emerald'} height={6} />
              </div>

              <div className="profile-stats">
                <div>
                  <span>Win Rate</span>
                  <strong>{formatWinRate(profile.wins, profile.losses)}</strong>
                </div>
                <div>
                  <span>Matches played</span>
                  <strong>{matchesPlayed}</strong>
                </div>
                <div>
                  <span>Fair Play %</span>
                  <strong className="emerald">{fairPlayPct}%</strong>
                </div>
              </div>

              <div className="pp-stat-strip">
                <div>
                  <span>TOTAL WINS</span>
                  <strong>{profile.wins}</strong>
                </div>
                <div>
                  <span>TOTAL LOSSES</span>
                  <strong>{profile.losses}</strong>
                </div>
                <div>
                  <span>WIN RATE</span>
                  <strong>{formatWinRate(profile.wins, profile.losses)}</strong>
                </div>
                <div>
                  <span>CURRENT WIN STREAK</span>
                  <strong className="pp-accent">{profile.win_streak}</strong>
                </div>
                <div>
                  <span>TOTAL EARNINGS</span>
                  <strong className="pp-accent">{money(profile.total_earnings)}</strong>
                </div>
              </div>
            </section>

            {/* Career stats & per-game breakdown */}
            <section className="glass-panel pp-section">
              <div className="pp-section-head">
                <div>
                  <span className="eyebrow">CAREER STATS // SETTLED MATCHES</span>
                  <h3>Per-game breakdown</h3>
                </div>
                <span className="pp-ai-badge">
                  <ShieldCheck size={12} /> AI Vision + match telemetry
                </span>
              </div>
              {profile.per_game_stats.length === 0 ? (
                <p className="pp-muted">No settled matches with verified stats yet.</p>
              ) : (
                <div className="pp-table-wrap">
                  <table className="pp-game-table">
                    <thead>
                      <tr>
                        <th>GAME</th>
                        <th>MATCHES</th>
                        <th>KILLS</th>
                        <th>DAMAGE</th>
                        <th>ASSISTS</th>
                        <th>CONTRACTS</th>
                        <th>POINTS</th>
                      </tr>
                    </thead>
                    <tbody>
                      {profile.per_game_stats.map((row) => (
                        <tr key={row.game_id}>
                          <td>
                            <strong>{row.game_title}</strong>
                          </td>
                          <td>{row.matches}</td>
                          <td>{Math.round(Number(row.kills) || 0).toLocaleString()}</td>
                          <td>{Math.round(Number(row.damage) || 0).toLocaleString()}</td>
                          <td>{Math.round(Number(row.assists) || 0).toLocaleString()}</td>
                          <td>{Math.round(Number(row.contracts) || 0).toLocaleString()}</td>
                          <td>{Math.round(Number(row.points) || 0).toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Complete match history */}
            <section className="glass-panel pp-section">
              <div className="pp-section-head">
                <div>
                  <span className="eyebrow">MATCH HISTORY // H2H + BRACKET TOURNAMENTS</span>
                  <h3>Complete match record</h3>
                </div>
                <span className="pp-muted">{completed.length} match{completed.length === 1 ? '' : 'es'}</span>
              </div>
              {completed.length === 0 ? (
                <p className="pp-muted">No completed H2H or bracket matches yet.</p>
              ) : (
                <div className="pp-match-list">
                  {completed.map((match) => (
                    <MatchHistoryCard
                      key={`${match.match_type}:${match.id}`}
                      match={match}
                      own={isOwnView}
                      live={live}
                    />
                  ))}
                </div>
              )}
              <p className="pp-footnote">
                Highlight clips are AI-captured 10-second clips and stay playable for 7 days after the match. After 7
                days the clip is removed automatically.
              </p>
            </section>
          </div>

          {/* Right rail: VIP, withdrawal identity, Twitch, gamertag, readiness */}
          <aside className="pp-col-side">
            <section className={`vip-profile-card ${isVip ? 'active' : ''}`}>
              <span className="vip-profile-icon">
                <Crown size={19} />
              </span>
              <div className="vip-profile-copy">
                <strong>
                  {isVip
                    ? `${db.membership.plan || vipTierName} active`
                    : `${vipTierName} · ${money(plan.priceMonthly)}/month`}
                </strong>
                <span>
                  {isVip
                    ? `${pctLabel(plan.cashbackPct)} cashback → ${bucketLabel(plan.cashbackBucket)} · ${money(db.membership.cashbackEarned)} earned`
                    : `${pctLabel(plan.cashbackPct)} cashback, VIP withdrawal perks & gold badge`}
                </span>
              </div>
              {isOwnView && (
                <button
                  type="button"
                  className={`btn btn-sm ${isVip ? 'btn-ghost' : 'vip-mini-btn'}`}
                  onClick={() => openVip()}
                >
                  {isVip ? 'Manage' : 'Upgrade'}
                </button>
              )}
            </section>

            {isOwnView && (
              <section className="drawer-section glass-panel pp-withdrawal-identity">
                <div className="section-minihead">
                  <h4>WITHDRAWAL IDENTITY</h4>
                  <span className="badge badge-emerald">
                    <ShieldCheck size={11} /> VERIFIED
                  </span>
                </div>
                <div className="payout-identity">
                  <div>
                    <span>LEGAL NAME</span>
                    <strong>{db.profile.legalName}</strong>
                  </div>
                  <div>
                    <span>EMAIL</span>
                    <strong>{db.profile.email}</strong>
                  </div>
                  <div>
                    <span>STATE</span>
                    <strong>{db.profile.stateCode ?? db.onboarding.stateCode ?? '—'}</strong>
                  </div>
                </div>
                <p className="inline-note">
                  <Info size={14} />
                  Your linked payout bank account must match your verified legal name. Withdrawals are
                  reviewed before payment.
                </p>
                {(db.wallet.w9Status === 'verified' || db.treasury.w9Records.some((r) => r.userId === db.profile.id)) && (
                  <p className="inline-note">
                    <ShieldCheck size={14} /> Form W-9 on file for {new Date().getFullYear()} — withdrawal approvals cleared for tax reporting.
                  </p>
                )}
              </section>
            )}

            {!live && (
              <section className="glass-panel pp-sandbox-card">
                <div className="pp-section-head">
                  <div>
                    <span className="eyebrow">SANDBOX DEMO MODE</span>
                    <h3>Demo data indicator</h3>
                  </div>
                  <span className="live-dot emerald" />
                </div>
                <p className="pp-muted">
                  SANDBOX DEMO — demo balances only. Supabase is not configured, so all changes stay in this browser.
                </p>
                <button
                  type="button"
                  className={`btn btn-sm ${resetArmed ? 'btn-danger' : 'btn-ghost'}`}
                  onClick={handleResetDemo}
                >
                  <RotateCcw size={14} />
                  {resetArmed ? 'Click again to reset demo data' : 'Reset Demo Data'}
                </button>
              </section>
            )}

            {canEditOwn ? (
              <>
                {live ? (
                  <TwitchConnectCard locked={lock.twitch_locked} lockReason={lock.twitch_reason} />
                ) : (
                  <section className="tw-connect-card is-verified pp-demo-twitch" aria-label="Twitch account verification (sandbox preview)">
                    <div className="section-minihead">
                      <h4>TWITCH STREAM VERIFICATION</h4>
                      <span className="tw-verified-badge">
                        <ShieldCheck size={12} /> Sandbox preview
                      </span>
                    </div>
                    <p className="tw-connect-copy">
                      A linked Twitch account is required to enter wagers and tournaments. Sign in with Supabase to connect
                      or reconnect your real Twitch account.
                    </p>
                    {profile.twitch_connected && profile.twitch_login ? (
                      <div className="tw-identity">
                        <span className="tw-identity-avatar" aria-hidden="true">
                          <Tv size={20} />
                        </span>
                        <div className="tw-identity-main">
                          <strong>
                            @{profile.twitch_login}
                            <BadgeCheck size={15} className="tw-verified-icon" />
                          </strong>
                          <span>Twitch ID {profile.twitch_user_id}</span>
                        </div>
                      </div>
                    ) : (
                      <button type="button" className="btn twitch-oauth-btn" disabled title="Connect Supabase to enable Twitch OAuth">
                        <Tv size={15} /> Connect Twitch Account
                      </button>
                    )}
                    <p className="tw-connect-note">
                      Twitch reconnect and permission refresh are locked while an active match or tournament is in progress.
                    </p>
                  </section>
                )}

                <section className="glass-panel pp-gamertag-card">
                  <div className="pp-section-head">
                    <div>
                      <span className="eyebrow">IN-GAME IDENTITY</span>
                      <h3>Gamertag manager</h3>
                    </div>
                    <Pencil size={15} className="pp-muted" />
                  </div>
                  <p className="pp-muted">
                    Use the exact gamertag shown on your in-game HUD. AI Vision OCR reads this name to verify your
                    scoreboard.
                  </p>
                  <form className="pp-gamertag-form" onSubmit={saveGamertag}>
                    <label>
                      <span>IN-GAME GAMERTAG</span>
                      <input
                        type="text"
                        value={tagDraft}
                        onChange={(event) => {
                          setTagTouched(true);
                          setTagDraft(event.target.value);
                          setTagError(null);
                        }}
                        maxLength={32}
                        placeholder="Exact HUD gamertag"
                        disabled={tagSaving || lock.gamertag_locked}
                      />
                    </label>
                    <button
                      type="submit"
                      className="btn btn-primary btn-sm"
                      disabled={tagSaving || lock.gamertag_locked}
                      title={lock.gamertag_locked ? lock.gamertag_reason || 'Locked during an active wager.' : undefined}
                    >
                      {lock.gamertag_locked ? <Lock size={14} /> : <Save size={14} />}
                      {tagSaving ? 'Saving…' : lock.gamertag_locked ? 'Locked during active wager' : 'Save gamertag'}
                    </button>
                  </form>
                  {lock.gamertag_locked && (
                    <p className="pp-lock-note" role="status">
                      <Lock size={12} /> {lock.gamertag_reason || 'An active match or tournament is in progress'} — you
                      cannot change your gamertag mid-match.
                    </p>
                  )}
                  {tagError && (
                    <p className="pp-error" role="alert">
                      {tagError}
                    </p>
                  )}
                  {!live && <p className="pp-demo-note">Sandbox preview: gamertag changes stay in this browser only.</p>}
                </section>

                <section className="glass-panel pp-readiness-card">
                  <div className="pp-section-head">
                    <div>
                      <span className="eyebrow">STREAM READINESS</span>
                      <h3>Test My Stream &amp; match alerts</h3>
                    </div>
                    <Radio size={15} className="pp-muted" />
                  </div>
                  <div className="pp-alerts-row">
                    <div>
                      <strong>Player Match Alerts</strong>
                      <p className="pp-muted">
                        Opt in to in-app toasts, a sound chime and browser push notifications for match milestones.
                      </p>
                    </div>
                    <PlayerMatchAlertsControl />
                  </div>
                  {!live && (
                    <p className="pp-demo-note">Live match alerts are available after you sign in with Supabase.</p>
                  )}
                </section>

                <StreamSelfTestCard />
              </>
            ) : (
              <>
                <section className="glass-panel pp-twitch-readonly">
                  <div className="pp-section-head">
                    <div>
                      <span className="eyebrow">TWITCH CONNECTION</span>
                      <h3>Verified stream channel</h3>
                    </div>
                    <Tv size={16} className="pp-muted" />
                  </div>
                  {profile.twitch_connected && profile.twitch_login ? (
                    <>
                      <div className="pp-twitch-identity">
                        <span className="pp-twitch-icon">
                          <Tv size={18} />
                        </span>
                        <div>
                          <strong>
                            @{profile.twitch_login} <BadgeCheck size={14} className="pp-verified-icon" />
                          </strong>
                          <span className="mono">Twitch ID {profile.twitch_user_id}</span>
                        </div>
                      </div>
                      {twitchUrl && (
                        <a className="btn btn-ghost btn-sm pp-twitch-link" href={twitchUrl} target="_blank" rel="noopener noreferrer">
                          twitch.tv/{profile.twitch_login} <ExternalLink size={12} />
                        </a>
                      )}
                    </>
                  ) : (
                    <p className="pp-muted">
                      {isOwnView
                        ? 'Twitch is not connected yet.'
                        : 'This player has not connected a Twitch account yet.'}
                    </p>
                  )}
                  <p className="pp-footnote">Twitch channels are verified through Twitch OAuth. Account linking and permissions are never changed on a public profile.</p>
                </section>

                <section className="glass-panel pp-gamertag-card">
                  <div className="pp-section-head">
                    <div>
                      <span className="eyebrow">IN-GAME IDENTITY</span>
                      <h3>Gamertag</h3>
                    </div>
                    <Gamepad2 size={15} className="pp-muted" />
                  </div>
                  <p className="pp-public-tag">{profile.in_game_gamertag || 'Not set'}</p>
                  <p className="pp-footnote">
                    AI Vision OCR matches this gamertag on the player&apos;s HUD during verified matches.
                  </p>
                </section>

                <section className="glass-panel pp-readiness-card">
                  <div className="pp-section-head">
                    <div>
                      <span className="eyebrow">CAREER SUMMARY</span>
                      <h3>Match record</h3>
                    </div>
                    <Swords size={15} className="pp-muted" />
                  </div>
                  <ul className="pp-summary-list">
                    <li>
                      <span>Total wins</span>
                      <strong>{profile.wins}</strong>
                    </li>
                    <li>
                      <span>Total losses</span>
                      <strong>{profile.losses}</strong>
                    </li>
                    <li>
                      <span>Win rate</span>
                      <strong>{formatWinRate(profile.wins, profile.losses)}</strong>
                    </li>
                    <li>
                      <span>Current win streak</span>
                      <strong>{profile.win_streak}</strong>
                    </li>
                    <li>
                      <span>Total earnings</span>
                      <strong>{money(profile.total_earnings)}</strong>
                    </li>
                  </ul>
                  {isOwnView && (
                    <Link to="/profile" className="btn btn-primary btn-sm">
                      <CheckCircle2 size={14} /> Manage my account
                    </Link>
                  )}
                </section>
              </>
            )}

            <section className="glass-panel pp-gamertag-card pp-linked-card">
              <div className="pp-section-head">
                <div>
                  <span className="eyebrow">LINKED GAMERTAGS</span>
                  <h3>Linked platform &amp; game IDs</h3>
                </div>
                <span className="pp-muted">
                  {linkedCount}/{accountKeys.length} LINKED
                </span>
              </div>
              <div className="account-list">
                {accountKeys.map((key) => {
                  const meta = ACCOUNT_META[key];
                  const resolved = linkedGamertagSource(linkedProfileSource, key);
                  const value = resolved?.value ?? null;
                  const reusedFrom = resolved?.fallback ? resolved.key : null;
                  const Icon = accountIcon(key);
                  const isEditing = editingKey === key;
                  return (
                    <div key={key} className={`account-row ${value ? 'linked' : ''}`}>
                      <div className="account-main">
                        <span
                          className="account-icon"
                          style={{
                            color: meta.color,
                            background: `${meta.color}18`,
                            borderColor: `${meta.color}35`,
                          }}
                        >
                          <Icon size={17} />
                        </span>
                        <div className="account-copy">
                          <strong>{meta.label}</strong>
                          <span>
                            {meta.game}
                            {reusedFrom
                              ? ` · Reusing your ${gamertagRequirement({ gamertagType: reusedFrom }).label}`
                              : ''}
                          </span>
                        </div>
                        <div className="account-actions">
                          {value ? (
                            <>
                              <code className="account-tag">{value}</code>
                              <CopyButton value={value} compact />
                              {canEditLinks &&
                                (reusedFrom ? (
                                  <button
                                    type="button"
                                    className="link-action"
                                    onClick={() => beginLink(key)}
                                  >
                                    Override
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="link-action danger"
                                    onClick={() => setLinkedAccount(key, null)}
                                  >
                                    Unlink
                                  </button>
                                ))}
                            </>
                          ) : canEditLinks ? (
                            <button
                              type="button"
                              className="link-action"
                              onClick={() => beginLink(key)}
                            >
                              + Link
                            </button>
                          ) : (
                            <span className="mono-muted">Not linked</span>
                          )}
                        </div>
                      </div>
                      {isEditing && canEditLinks && (
                        <form
                          className="account-link-form"
                          onSubmit={(event) => {
                            event.preventDefault();
                            saveLink();
                          }}
                        >
                          <input
                            ref={linkInputRef}
                            className="field-input"
                            value={linkDraft}
                            onChange={(event) => {
                              setLinkDraft(event.target.value);
                              setLinkDraftError('');
                            }}
                            placeholder={meta.placeholder}
                            aria-label={`${meta.label} gamertag`}
                            maxLength={32}
                          />
                          <button type="submit" className="btn btn-primary btn-sm">
                            Save
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => {
                              setEditingKey(null);
                              setLinkDraftError('');
                            }}
                          >
                            Cancel
                          </button>
                          {linkDraftError && <span className="form-error tiny">{linkDraftError}</span>}
                        </form>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}
