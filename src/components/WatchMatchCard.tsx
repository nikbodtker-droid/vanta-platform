import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type Ref } from 'react';
import { ExternalLink } from 'lucide-react';
import type { WatchMatch, WatchSlot } from '../lib/watch';
import { useWagerFeed } from '../lib/watch';
import { useBackendWatchState } from '../lib/backendWatch';
import { twitchChannelUrl, twitchStreamEmbedUrl } from '../lib/twitch';
import { Avatar } from './ui';
import { WatchScoreboard } from './WatchScoreboard';
import { WatchLiveBoard } from './WatchLiveBoard';

/**
 * One Twitch player (the player picked in the P1 / P2 switch). The iframe only
 * mounts while its match card is the one in view (IntersectionObserver in
 * WatchLivePage) and while its player is the one being watched; off-screen cards
 * render a lightweight poster instead so their streams never load or lag the feed.
 */
function WatchStage({
  slot,
  playerNumber,
  match,
  active,
  isFinal,
  isWinner,
}: {
  slot: WatchSlot;
  playerNumber: 1 | 2;
  match: WatchMatch;
  active: boolean;
  isFinal: boolean;
  isWinner: boolean;
}) {
  const player = match[slot];
  const [loaded, setLoaded] = useState(false);

  // A fresh iframe mounts every time the card scrolls back into view.
  useEffect(() => {
    setLoaded(false);
  }, [active, player.twitchHandle]);

  return (
    <div
      className={`watch-stage ${active ? 'is-active' : ''} ${active && loaded ? 'is-loaded' : ''} ${
        isWinner ? 'is-winner' : ''
      }`}
      style={{ '--stage-accent': player.accent } as CSSProperties}
    >
      <div className="watch-stage-idle" aria-hidden={active ? 'true' : undefined}>
        <Avatar name={player.username} accent={player.accent} size={48} />
        <strong>{player.username}</strong>
        <span>
          {match.status === 'live'
            ? 'Live stream loads when this match is in view'
            : 'Replay stream loads when this match is in view'}
        </span>
      </div>

      {active && (
        <>
          <iframe
            className="watch-frame"
            src={twitchStreamEmbedUrl(player.twitchHandle, { autoplay: true, muted: true })}
            title={`Player ${playerNumber}: ${player.username} — Twitch stream for ${match.gameName}`}
            allow="autoplay; fullscreen; picture-in-picture"
            onLoad={() => setLoaded(true)}
          />
          {!loaded && (
            <div className="watch-stage-loading" aria-hidden="true">
              <span className="watch-stage-spinner" />
              Loading {player.username}&apos;s stream
            </div>
          )}
          <div className="watch-stage-chip">
            <span className={`watch-stage-p p${playerNumber}`}>P{playerNumber}</span>
            <span className="watch-stage-name">{player.username}</span>
            {isFinal ? (
              isWinner ? (
                <span className="watch-stage-won">WINNER</span>
              ) : null
            ) : (
              <span className="watch-stage-live">
                <i aria-hidden="true" /> LIVE
              </span>
            )}
          </div>
          <a
            className="watch-stage-ext"
            href={twitchChannelUrl(player.twitchHandle)}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open ${player.username}'s Twitch channel in a new tab`}
            title="Open on Twitch"
          >
            <ExternalLink size={13} aria-hidden="true" />
          </a>
        </>
      )}
    </div>
  );
}

export type BoardTier = 'default' | 'compact' | 'mini' | 'nano';

/**
 * Pick the scoreboard density tier from the measured column width. A denser tier
 * changes the bar height, and the column width is derived from that height, so
 * the thresholds use hysteresis (for example enter compact below 376px, leave it
 * above 424px) to keep the layout stable at every viewport size instead of
 * oscillating at a boundary. Shared by /watch cards and the Owner AI Stream Sandbox.
 */
export function nextBoardTier(current: BoardTier, width: number): BoardTier {
  if (width > 424) return 'default';
  if (current === 'default') {
    if (width >= 376) return 'default';
    if (width < 224) return 'nano';
    return width < 318 ? 'mini' : 'compact';
  }
  if (current === 'compact') {
    if (width >= 318) return 'compact';
    return width < 224 ? 'nano' : 'mini';
  }
  if (current === 'mini') {
    if (width > 340) return 'compact';
    return width < 224 ? 'nano' : 'mini';
  }
  if (width > 340) return 'compact';
  return width > 250 ? 'mini' : 'nano';
}

export function WatchMatchCard({
  match,
  index,
  total,
  active,
  feePct,
  onChallenge,
  registerRef,
}: {
  match: WatchMatch;
  index: number;
  total: number;
  /** True only for the card currently in view: owns the Twitch iframes and the scoreboard poll. */
  active: boolean;
  /** Platform H2H fee percentage, read from the live platform settings. */
  feePct: number;
  onChallenge: (match: WatchMatch) => void;
  registerRef: Ref<HTMLElement>;
}) {
  const backendState = useBackendWatchState(match, active);
  const feedState = useWagerFeed(match, active && match.source !== 'supabase');
  const state = backendState ?? feedState;
  const isFinal = state.status === 'final' && state.winnerSlot !== null;
  // Watch one player at a time; the P1 / P2 switch swaps the live stream.
  const [watched, setWatched] = useState<WatchSlot>('player1');
  const watchedNumber: 1 | 2 = watched === 'player1' ? 1 : 2;

  // Size the single 16:9 player from the measured scoreboard height so the
  // video + player switch + bar always fit one screen, including when the
  // winner banner appears.
  const boardRef = useRef<HTMLDivElement>(null);
  const [boardHeight, setBoardHeight] = useState(0);
  const [tier, setTier] = useState<BoardTier>('default');
  const tierRef = useRef<BoardTier>('default');

  useLayoutEffect(() => {
    const element = boardRef.current;
    if (!element) return undefined;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      setBoardHeight(Math.ceil(rect.height));
      const nextTier = nextBoardTier(tierRef.current, rect.width);
      if (nextTier !== tierRef.current) {
        tierRef.current = nextTier;
        setTier(nextTier);
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <article
      ref={registerRef}
      className={`watch-card ${active ? 'is-active' : ''} ${isFinal ? 'is-final' : ''}`}
      data-watch-index={index}
      aria-roledescription="slide"
      aria-label={`${index + 1} of ${total}: ${match.gameName}, ${match.player1.username} versus ${
        match.player2.username
      }, ${isFinal ? 'final' : 'live'}`}
    >
      <div
        className="watch-card-inner"
        data-tier={tier}
        style={{ '--watch-board-h': `${boardHeight > 0 ? boardHeight : 210}px` } as CSSProperties}
      >
        <div className="watch-videos">
          <WatchStage
            key={`${watched}-${match[watched].twitchHandle}`}
            slot={watched}
            playerNumber={watchedNumber}
            match={match}
            active={active}
            isFinal={isFinal}
            isWinner={isFinal && state.winnerSlot === watched}
          />
          <div className="watch-switch" role="group" aria-label="Choose which player to watch">
            {(['player1', 'player2'] as const).map((slot) => {
              const number = slot === 'player1' ? 1 : 2;
              const player = match[slot];
              const isWatched = watched === slot;
              return (
                <button
                  key={slot}
                  type="button"
                  className={`watch-switch-btn p${number} ${isWatched ? 'is-active' : ''}`}
                  aria-pressed={isWatched}
                  onClick={() => setWatched(slot)}
                >
                  <span className={`watch-stage-p p${number}`}>P{number}</span>
                  <span className="watch-switch-name">{player.username}</span>
                  {isFinal && state.winnerSlot === slot && <span className="watch-switch-won">WINNER</span>}
                </button>
              );
            })}
          </div>
        </div>
        <div className="watch-board-wrap" ref={boardRef}>
          {match.live ? (
            <WatchLiveBoard match={match} live={match.live} onChallenge={() => onChallenge(match)} />
          ) : (
            <WatchScoreboard
              match={match}
              state={state}
              feePct={feePct}
              onChallenge={() => onChallenge(match)}
            />
          )}
        </div>
      </div>
    </article>
  );
}
