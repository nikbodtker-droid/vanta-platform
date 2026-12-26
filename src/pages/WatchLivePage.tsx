import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { WatchMatchCard } from '../components/WatchMatchCard';
import { useBackendWatchMatches } from '../lib/backendWatch';
import type { WatchMatch } from '../lib/watch';

/**
 * Public /watch feed: full-viewport TikTok-style vertical swipe through real live
 * and recently finished matches. Only the card in view mounts Twitch players and
 * polls its match scoreboard. Hardcoded demo cards and simulated scores are gone.
 */
export function WatchLivePage() {
  const { db } = useApp();
  const navigate = useNavigate();
  // Real Supabase matches only (live + recently completed). No seeded demo cards.
  const matches = useBackendWatchMatches();
  const [activeIndex, setActiveIndex] = useState(0);
  const feedRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef<Array<HTMLElement | null>>([]);
  const activeRef = useRef(0);
  activeRef.current = activeIndex;

  // IntersectionObserver: the card with the largest visible area owns the Twitch
  // players and the scoreboard poll. Off-screen cards stay paused (no iframes, no polling).
  useEffect(() => {
    const root = feedRef.current;
    if (!root || typeof IntersectionObserver === 'undefined') return undefined;
    const ratios = new Map<Element, number>();
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          ratios.set(entry.target, entry.isIntersecting ? entry.intersectionRatio : 0);
        });
        let bestIndex = -1;
        let bestRatio = 0;
        cardRefs.current.forEach((element, index) => {
          if (!element) return;
          const ratio = ratios.get(element) ?? 0;
          if (ratio > bestRatio) {
            bestRatio = ratio;
            bestIndex = index;
          }
        });
        if (bestIndex >= 0 && bestRatio >= 0.5) {
          setActiveIndex((current) => (current === bestIndex ? current : bestIndex));
        }
      },
      { root, threshold: [0, 0.25, 0.5, 0.6, 0.75, 0.9, 1] },
    );
    cardRefs.current.forEach((element) => {
      if (element) observer.observe(element);
    });
    return () => observer.disconnect();
  }, [matches.length]);

  // A shorter feed can leave the active index past the end.
  useEffect(() => {
    if (activeIndex > Math.max(0, matches.length - 1)) setActiveIndex(0);
  }, [activeIndex, matches.length]);

  const goTo = useCallback(
    (index: number) => {
      const clamped = Math.max(0, Math.min(matches.length - 1, index));
      const target = cardRefs.current[clamped];
      if (!target) return;
      const reduceMotion =
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      target.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
    },
    [matches.length],
  );

  // Keyboard: ↑/↓ (or PageUp/PageDown, Home/End) move one full match at a time on desktop.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (event.key === 'ArrowDown' || event.key === 'PageDown') {
        event.preventDefault();
        goTo(activeRef.current + 1);
      } else if (event.key === 'ArrowUp' || event.key === 'PageUp') {
        event.preventDefault();
        goTo(activeRef.current - 1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        goTo(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        goTo(matches.length - 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [goTo, matches.length]);

  // "Challenge / Start Match": open H2H Match Setup in Challenge mode, preselecting the
  // card's game when the arena has it. Backend matches open their live match room instead.
  const handleChallenge = (match: WatchMatch) => {
    if (match.live?.matchType === 'TOURNAMENT') {
      navigate(match.live.tournamentId ? `/tournaments/${match.live.tournamentId}` : '/tournaments');
      return;
    }
    if (match.source === 'supabase') {
      navigate(`/live-match/${match.id}`);
      return;
    }
    const params = new URLSearchParams();
    const preferred = match.player1.entryGameId ?? match.player2.entryGameId ?? null;
    if (preferred && db.games.some((game) => game.id === preferred && game.status === 'active')) {
      params.set('game', preferred);
    }
    params.set('mode', 'challenge');
    navigate(`/play?${params.toString()}`);
  };

  return (
    <div className="watch-page">
      <h1 className="sr-only">Watch Live — ongoing and recently finished matches</h1>
      {matches.length === 0 ? (
        <div className="watch-empty" role="status">
          <span className="eyebrow">LIVE FEED // REAL MATCHES ONLY</span>
          <strong>No live matches right now</strong>
          <p>
            Live and recently finished matches appear here when players go live on Twitch and
            their match is tracked by the AI referee.
          </p>
        </div>
      ) : (
        <>
          <div
            ref={feedRef}
            className="watch-feed"
            tabIndex={0}
            role="region"
            aria-label="Watch Live feed. Swipe, scroll, or use the arrow keys to move between matches."
          >
            {matches.map((match, index) => (
              <WatchMatchCard
                key={match.id}
                match={match}
                index={index}
                total={matches.length}
                active={index === activeIndex}
                feePct={db.settings.h2hFeePct}
                onChallenge={handleChallenge}
                registerRef={(element) => {
                  cardRefs.current[index] = element;
                }}
              />
            ))}
          </div>

          <aside className="watch-rail" aria-label="Feed navigation">
            <span className="watch-rail-live" aria-hidden="true">
              <i className="watch-red-dot" /> LIVE
            </span>
            <button
              type="button"
              className="watch-rail-btn"
              onClick={() => goTo(activeIndex - 1)}
              disabled={activeIndex <= 0}
              aria-label="Previous match"
            >
              <ChevronUp size={18} aria-hidden="true" />
            </button>
            <div className="watch-rail-dots">
              {matches.map((match, index) => (
                <button
                  key={match.id}
                  type="button"
                  className={`watch-rail-dot ${index === activeIndex ? 'active' : ''}`}
                  onClick={() => goTo(index)}
                  aria-label={`Go to match ${index + 1}: ${match.gameName}, ${match.player1.username} versus ${match.player2.username}`}
                  aria-current={index === activeIndex ? 'true' : undefined}
                />
              ))}
            </div>
            <button
              type="button"
              className="watch-rail-btn"
              onClick={() => goTo(activeIndex + 1)}
              disabled={activeIndex >= matches.length - 1}
              aria-label="Next match"
            >
              <ChevronDown size={18} aria-hidden="true" />
            </button>
            <span className="watch-rail-count" aria-hidden="true">
              {activeIndex + 1}/{matches.length}
            </span>
          </aside>
        </>
      )}
    </div>
  );
}
