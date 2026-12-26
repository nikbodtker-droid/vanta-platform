import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, Plus, Radio, RefreshCw, Swords, Trophy, Wallet } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import {
  cancelH2hMatch,
  createH2hMatch,
  joinH2hMatch,
  type AppMatch,
} from '../lib/backend';
import { Badge } from './ui';
import { AI_WAKING_LABEL, isAiWorkerWaking, useAiWorkerStatus } from '../lib/aiWorker';
import { money, relativeTime, round2 } from '../lib/format';
import { formatNameLabel } from '../lib/terminology';
import {
  EMPTY_EMERGENCY_CONTROLS,
  breakerNotice,
  entryBreakerBlocks,
} from '../lib/emergency';

const STATUS_LABEL: Record<string, string> = {
  open: 'Open',
  locked: 'Locked',
  ready_check: 'Ready check',
  live: 'Live',
  score_reported: 'Score reported',
  disputed: 'Disputed',
  completed: 'Completed',
  voided: 'Voided',
  cancelled: 'Cancelled',
  expired: 'Expired',
};

function statusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status.replace(/_/g, ' ');
}

function statusTone(status: string): 'neutral' | 'cyan' | 'emerald' | 'amber' | 'crimson' | 'violet' {
  switch (status) {
    case 'open':
      return 'cyan';
    case 'locked':
      return 'violet';
    case 'ready_check':
    case 'score_reported':
      return 'amber';
    case 'live':
    case 'completed':
      return 'emerald';
    case 'disputed':
      return 'crimson';
    default:
      return 'neutral';
  }
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function createdTime(iso: string): string {
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? relativeTime(ts) : 'just now';
}

/** Display label for backend format names; normalizes a legacy first word to "Match". */
/**
 * Additive section for /play: create and join real Supabase head-to-head matches,
 * see your own online matches, and jump into the live match room. Every money
 * movement happens inside the server-side RPCs; this panel only calls them.
 */
export function OnlineMatchPanel() {
  const navigate = useNavigate();
  const { db, geoAccess, ensurePrePlayOnboarding } = useApp();
  const {
    ready,
    signedIn,
    user,
    profile,
    wallet,
    openMatches,
    myMatches,
    matchesLoading,
    refreshMatches,
    refresh,
    openAuth,
    emergencyControls,
  } = useBackend();
  const aiWorker = useAiWorkerStatus();
  const aiWaking = isAiWorkerWaking(aiWorker);

  const games = useMemo(() => {
    const active = db.games.filter((game) => game.status === 'active');
    const list = active.length > 0 ? active : db.games;
    return [...list].sort((a, b) => a.name.localeCompare(b.name));
  }, [db.games]);

  // Create form state.
  const [gameId, setGameId] = useState('');
  const [format, setFormat] = useState<'1v1' | '2v2'>('1v1');
  const [formatName, setFormatName] = useState('');
  const [fee, setFee] = useState('5');
  const [twitch, setTwitch] = useState('');
  const [teammate, setTeammate] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Join state (one open join form at a time).
  const [joinFor, setJoinFor] = useState<string | null>(null);
  const [joinTwitch, setJoinTwitch] = useState('');
  const [joinTeammate, setJoinTeammate] = useState('');
  const [joinBusy, setJoinBusy] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<{ id: string; message: string } | null>(null);

  // My matches state.
  const [cancelBusy, setCancelBusy] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);

  useEffect(() => {
    if (games.length === 0) return;
    if (!games.some((game) => game.id === gameId)) setGameId(games[0].id);
  }, [games, gameId]);

  const selectedGame = games.find((game) => game.id === gameId) ?? null;
  const feeNumber = Number.parseFloat(fee);
  const validFee = Number.isFinite(feeNumber) && feeNumber >= 1 && feeNumber <= 500;
  const feeRounded = validFee ? round2(feeNumber) : 0;
  const myStake = feeRounded * (format === '2v2' ? 2 : 1);
  const potPreview = feeRounded * (format === '2v2' ? 4 : 2);
  const payoutPreview = round2(potPreview - (potPreview * 10) / 100);
  // Live state permissions: a restricted Paid H2H mode locks the create / join buttons.
  const h2hAccess = geoAccess('paid_h2h');
  const h2hLocked = h2hAccess.reason === 'state';
  // Owner emergency circuit breaker: paid H2H entries pause; Play-Credit-covered entries stay open.
  const controls = emergencyControls ?? EMPTY_EMERGENCY_CONTROLS;
  const playCredits = wallet?.play_credits_balance ?? 0;
  const entriesNotice = controls.pauseEntries ? breakerNotice(controls, 'pauseEntries') : null;
  const createEntryPaused = entryBreakerBlocks(controls, myStake, playCredits);

  const handleCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creating) return;
    setCreateError(null);
    setNotice(null);
    if (h2hLocked) {
      setCreateError(h2hAccess.message);
      return;
    }
    if (!ensurePrePlayOnboarding()) return;
    if (createEntryPaused) {
      setCreateError(entriesNotice ?? 'New paid H2H entries are paused for maintenance.');
      return;
    }
    if (!selectedGame) {
      setCreateError('Pick a game first.');
      return;
    }
    if (!validFee) {
      setCreateError('Enter an entry fee between $1 and $500.');
      return;
    }
    if (format === '2v2' && !teammate.trim()) {
      setCreateError('Enter a teammate username for a 2v2 match.');
      return;
    }
    setCreating(true);
    try {
      const id = await createH2hMatch({
        gameId: selectedGame.id,
        formatName: formatName.trim() || `${selectedGame.name} Standard`,
        format,
        entryFee: feeRounded,
        rulesJson: {},
        twitchStream: twitch.trim() || null,
        teammateUsername: format === '2v2' ? teammate.trim() : null,
      });
      await Promise.all([refreshMatches(), refresh()]);
      setNotice('Match created. Opening the match room…');
      navigate(`/live-match/${id}`);
    } catch (error) {
      setCreateError(errorText(error, 'Could not create the match. Try again.'));
    } finally {
      setCreating(false);
    }
  };

  const handleJoin = async (match: AppMatch) => {
    if (joinBusy) return;
    setJoinError(null);
    if (h2hLocked) {
      setJoinError({ id: match.id, message: h2hAccess.message });
      return;
    }
    if (!ensurePrePlayOnboarding()) return;
    if (entryBreakerBlocks(controls, match.entry_fee, playCredits)) {
      setJoinError({
        id: match.id,
        message: entriesNotice ?? 'New paid H2H entries are paused for maintenance.',
      });
      return;
    }
    if (match.format === '2v2' && !joinTeammate.trim()) {
      setJoinError({ id: match.id, message: 'Enter a teammate username for this 2v2 match.' });
      return;
    }
    setJoinBusy(match.id);
    try {
      await joinH2hMatch(
        match.id,
        joinTwitch.trim() || null,
        match.format === '2v2' ? joinTeammate.trim() : null,
      );
      await Promise.all([refreshMatches(), refresh()]);
      navigate(`/live-match/${match.id}`);
    } catch (error) {
      setJoinError({ id: match.id, message: errorText(error, 'Could not join this match.') });
    } finally {
      setJoinBusy(null);
    }
  };

  const handleCancel = async (match: AppMatch) => {
    if (cancelBusy) return;
    setListError(null);
    setCancelBusy(match.id);
    try {
      await cancelH2hMatch(match.id);
      await Promise.all([refreshMatches(), refresh()]);
    } catch (error) {
      setListError(errorText(error, 'Could not cancel this match.'));
    } finally {
      setCancelBusy(null);
    }
  };

  return (
    <section className="online-panel" aria-labelledby="online-panel-title">
      <div className="be-panel-head">
        <div>
          <span className="eyebrow">
            <span className="live-dot" /> LIVE MATCHES
          </span>
          <h2 id="online-panel-title">Online Matches</h2>
          <p className="be-panel-sub">
            Real head-to-head matches on Supabase. Entry fees lock in escrow on entry; the winner is
            paid from the prize pool minus the platform fee.
          </p>
        </div>
        <div className="be-panel-tools">
          <span className={`be-live-pill${ready ? ' is-live' : ''}`}>
            <Radio size={13} /> {ready ? 'Live · Supabase' : 'Offline'}
          </span>
          {signedIn && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                void refreshMatches();
              }}
              disabled={matchesLoading}
            >
              <RefreshCw size={14} /> {matchesLoading ? 'Refreshing…' : 'Refresh'}
            </button>
          )}
        </div>
      </div>

      {!ready && (
        <div className="be-empty">
          <p>Online matches are unavailable until the backend is configured.</p>
        </div>
      )}

      {ready && !signedIn && (
        <div className="be-empty be-signin-cta">
          <h3>Sign in to create or join real matches</h3>
          <p>
            Create an account to get a profile, a $0 wallet, and play head-to-head in paid competitions.
          </p>
          <div className="be-cta-row">
            <button type="button" className="btn btn-primary" onClick={() => openAuth('signin')}>
              Sign in
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => openAuth('signup')}>
              Create account
            </button>
          </div>
        </div>
      )}

      {ready && signedIn && user && (
        <>
          {entriesNotice && (
            <div className="ecb-maintenance-banner ecb-inline-banner" role="alert">
              <span className="ecb-maintenance-icon">
                <AlertTriangle size={19} />
              </span>
              <div>
                <strong>NEW PAID H2H ENTRIES ARE PAUSED</strong>
                <span>{entriesNotice}</span>
                <em>Entries fully covered by Play Credits remain open. Active in-progress matches finish and settle normally.</em>
              </div>
            </div>
          )}
          {h2hLocked && (
            <div className="be-locked-note" role="status">
              <strong>Paid H2H locked in {h2hAccess.stateName ?? 'your state'}.</strong>{' '}
              {h2hAccess.message}
            </div>
          )}
          <form className="be-create" onSubmit={handleCreate}>
            <div className="be-create-head">
              <h3>
                <Plus size={16} /> Create a live match
              </h3>
              <p className="be-create-note">
                Your entry fee locks in escrow until the match settles. Winner gets the prize pool minus a 10%
                platform fee.
              </p>
            </div>

            <div className="be-form-grid">
              <label className="field-block">
                <span className="field-label">Game</span>
                <select
                  className="field-select"
                  value={gameId}
                  onChange={(event) => setGameId(event.target.value)}
                >
                  {games.map((game) => (
                    <option key={game.id} value={game.id}>
                      {game.icon} {game.name}
                    </option>
                  ))}
                </select>
              </label>

              <div className="field-block">
                <span className="field-label">Format</span>
                <div className="be-seg" role="group" aria-label="Match format">
                  {(['1v1', '2v2'] as const).map((option) => (
                    <button
                      key={option}
                      type="button"
                      className={`be-seg-btn${format === option ? ' is-active' : ''}`}
                      aria-pressed={format === option}
                      onClick={() => setFormat(option)}
                    >
                      {option === '1v1' ? '1v1' : '2v2 Duo'}
                    </button>
                  ))}
                </div>
              </div>

              <label className="field-block">
                <span className="field-label">Rule / format name</span>
                <input
                  className="field-input"
                  type="text"
                  maxLength={80}
                  placeholder={
                    selectedGame ? `${selectedGame.name} Standard` : 'e.g. First to 15 kills'
                  }
                  value={formatName}
                  onChange={(event) => setFormatName(event.target.value)}
                />
              </label>

              <label className="field-block">
                <span className="field-label">Entry fee (USD)</span>
                <input
                  className="field-input"
                  type="number"
                  min={1}
                  max={500}
                  step={1}
                  inputMode="decimal"
                  value={fee}
                  onChange={(event) => setFee(event.target.value)}
                />
              </label>

              <label className="field-block">
                <span className="field-label">Your Twitch channel (optional)</span>
                <input
                  className="field-input"
                  type="text"
                  maxLength={30}
                  placeholder="twitch username"
                  autoComplete="off"
                  value={twitch}
                  onChange={(event) => setTwitch(event.target.value)}
                />
              </label>

              {format === '2v2' && (
                <label className="field-block">
                  <span className="field-label">Duo teammate username</span>
                  <input
                    className="field-input"
                    type="text"
                    maxLength={30}
                    placeholder="Teammate's VANTA username"
                    autoComplete="off"
                    value={teammate}
                    onChange={(event) => setTeammate(event.target.value)}
                  />
                </label>
              )}
            </div>

            <div className="be-pot-row">
              <span className="be-pot-chip">
                Your entry fee: <strong>{validFee ? money(myStake) : '—'}</strong>
              </span>
              <span className="be-pot-chip">
                Prize pool: <strong>{validFee ? money(potPreview) : '—'}</strong>
              </span>
              <span className="be-pot-chip">
                Winner prize: <strong>{validFee ? money(payoutPreview) : '—'}</strong>
              </span>
              <span className="be-pot-note">
                10% platform fee applies to the winner prize
                {format === '2v2' ? ' · captains cover the duo entry fee' : ''}.
              </span>
            </div>

            {profile && wallet && (
              <div className="be-elig">
                <span>
                  Account level {profile.account_level} · MMR {profile.mmr_rating}
                </span>
                <span>
                  Play credits {money(wallet.play_credits_balance)} · Locked escrow{' '}
                  {money(wallet.locked_escrow_balance)}
                </span>
              </div>
            )}

            {createError && (
              <p className="field-hint danger" role="alert">
                {createError}
              </p>
            )}
            {notice && (
              <p className="be-notice" role="status">
                {notice}
              </p>
            )}

            <div className="be-create-actions">
              <button
                type="submit"
                className="btn btn-primary"
                disabled={creating || !selectedGame || h2hLocked || createEntryPaused}
                title={createEntryPaused ? entriesNotice ?? undefined : undefined}
              >
                {creating ? 'Locking entry fee…' : createEntryPaused ? 'Paid Entries Paused' : 'Create live match'}
              </button>
            </div>
          </form>

          <div className="be-lists">
            <div className="be-list-block">
              <div className="be-list-head">
                <h3>
                  <Swords size={16} /> Open matches
                </h3>
                <span className="be-count">{openMatches.length}</span>
              </div>
              {openMatches.length === 0 ? (
                <div className="be-empty">
                  <p>No open matches right now. Create the first one above.</p>
                </div>
              ) : (
                <div className="be-open-list">
                  {openMatches.map((match) => {
                    const own = match.player1_id === user.id;
                    const joining = joinBusy === match.id;
                    const open = joinFor === match.id;
                    const joinPaused = entryBreakerBlocks(controls, match.entry_fee, playCredits);
                    return (
                      <article
                        key={match.id}
                        className={`be-match-card${own ? ' is-own' : ''}`}
                      >
                        <div className="be-match-main">
                          <span className="be-game-icon" aria-hidden="true">
                            {match.game_icon || '🎮'}
                          </span>
                          <div className="be-match-info">
                            <div className="be-match-title">
                              <strong>{match.game_title}</strong>
                              <Badge tone="cyan">
                                {match.format === '2v2' ? '2v2 Duo' : match.format === 'tournament' ? 'Tournament' : '1v1'}
                              </Badge>
                            </div>
                            <span className="be-match-sub">
                              Host @{match.player1_username ?? 'player'}
                              {match.teammate1_username ? ` + @${match.teammate1_username}` : ''} ·{' '}
                              {formatNameLabel(match.format_name)} · {createdTime(match.created_at)}
                            </span>
                          </div>
                          <div className="be-match-stakes">
                            <span>
                              Entry <strong>{money(match.entry_fee)}</strong>
                            </span>
                            <span>
                              Prize pool <strong>{money(match.prize_pool)}</strong>
                            </span>
                          </div>
                        </div>

                        {own ? (
                          <div className="be-match-own">
                            <span className="be-own-note">Your match — waiting for an opponent.</span>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => navigate(`/live-match/${match.id}`)}
                            >
                              Open room
                            </button>
                          </div>
                        ) : open ? (
                          <div className="be-join-form">
                            <div className="be-inline-fields">
                              <input
                                className="field-input"
                                type="text"
                                maxLength={30}
                                placeholder="Twitch channel (optional)"
                                aria-label="Your Twitch channel"
                                autoComplete="off"
                                value={joinTwitch}
                                onChange={(event) => setJoinTwitch(event.target.value)}
                              />
                              {match.format === '2v2' && (
                                <input
                                  className="field-input"
                                  type="text"
                                  maxLength={30}
                                  placeholder="Your duo teammate's username"
                                  aria-label="Your teammate username"
                                  autoComplete="off"
                                  value={joinTeammate}
                                  onChange={(event) => setJoinTeammate(event.target.value)}
                                />
                              )}
                            </div>
                            {joinError?.id === match.id && (
                              <p className="field-hint danger" role="alert">
                                {joinError.message}
                              </p>
                            )}
                            <div className="be-cta-row">
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                onClick={() => {
                                  void handleJoin(match);
                                }}
                                disabled={joining || h2hLocked || joinPaused}
                                title={joinPaused ? entriesNotice ?? undefined : undefined}
                              >
                                {joining ? 'Locking entry fee…' : joinPaused ? 'Paid Entries Paused' : `Join · ${money(match.entry_fee)}`}
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                onClick={() => {
                                  setJoinFor(null);
                                  setJoinError(null);
                                  setJoinTwitch('');
                                  setJoinTeammate('');
                                }}
                                disabled={joining}
                              >
                                Close
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm be-join-btn"
                            onClick={() => {
                              setJoinFor(match.id);
                              setJoinTwitch('');
                              setJoinTeammate('');
                              setJoinError(null);
                            }}
                            disabled={h2hLocked || joinPaused}
                            title={joinPaused ? entriesNotice ?? undefined : h2hLocked ? h2hAccess.message : undefined}
                          >
                            {joinPaused ? 'Paid Entries Paused' : h2hLocked ? 'Locked' : `Join · ${money(match.entry_fee)}`}
                          </button>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="be-list-block">
              <div className="be-list-head">
                <h3>
                  <Wallet size={16} /> My matches
                </h3>
                <span className="be-count">{myMatches.length}</span>
              </div>
              {listError && (
                <p className="field-hint danger" role="alert">
                  {listError}
                </p>
              )}
              {myMatches.length === 0 ? (
                <div className="be-empty">
                  <p>You have no online matches yet. Create one above to get started.</p>
                </div>
              ) : (
                <div className="be-my-list">
                  {myMatches.map((match) => {
                    const isHost = match.player1_id === user.id;
                    const hasScore = match.player1_score !== null && match.player2_score !== null;
                    const showAiWaking =
                      aiWaking && ['open', 'locked', 'ready_check', 'live'].includes(match.status);
                    return (
                      <article key={match.id} className="be-my-row">
                        <span className="be-game-icon" aria-hidden="true">
                          {match.game_icon || '🎮'}
                        </span>
                        <div className="be-match-info">
                          <div className="be-match-title">
                            <strong>{match.game_title}</strong>
                            <Badge tone={showAiWaking ? 'amber' : statusTone(match.status)}>
                              {showAiWaking ? AI_WAKING_LABEL : statusLabel(match.status)}
                            </Badge>
                          </div>
                          <span className="be-match-sub">
                            vs {match.player2_username ? `@${match.player2_username}` : 'Waiting for opponent'}
                            {match.teammate2_username ? ` (+ @${match.teammate2_username})` : ''}
                            {hasScore ? ` · Score ${match.player1_score}–${match.player2_score}` : ''} · Prize pool{' '}
                            {money(match.prize_pool)}
                          </span>
                        </div>
                        <div className="be-my-actions">
                          {match.status === 'open' && isHost && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => {
                                void handleCancel(match);
                              }}
                              disabled={cancelBusy === match.id}
                            >
                              {cancelBusy === match.id ? 'Cancelling…' : 'Cancel'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => navigate(`/live-match/${match.id}`)}
                          >
                            <Trophy size={13} /> Open room
                          </button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
