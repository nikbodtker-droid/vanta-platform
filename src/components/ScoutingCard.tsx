import { ShieldCheck, Swords } from 'lucide-react';
import type { Player } from '../types';
import { NEW_PLAYER_THRESHOLD, getTier } from '../data/games';
import { formatWinRate } from '../lib/format';
import { Avatar, NewPlayerBadge, PlatformChip, RecentForm, SrPill } from './ui';

/**
 * Compact Scouting Card shown to an open-challenge creator when a player asks
 * to join. Mirrors the key scouting report fields before entry fees lock.
 */
export function ScoutingCard({ player, compact = false }: { player: Player; compact?: boolean }) {
  const matches = player.wins + player.losses;
  const isNew = matches < NEW_PLAYER_THRESHOLD;
  const winRate = formatWinRate(player.wins, player.losses);
  const tier = getTier(player.sr);

  return (
    <article className={`scout-join-card ${compact ? 'compact' : ''}`}>
      <div className="sc-identity">
        <Avatar name={player.username} accent={player.accent} size={58} />
        <div className="sc-identity-copy">
          <div className="sc-name-line">
            <strong>{player.username}</strong>
            {isNew ? (
              <NewPlayerBadge />
            ) : (
              <span className="badge badge-cyan">
                <ShieldCheck size={11} /> ESTABLISHED
              </span>
            )}
          </div>
          <code>{player.gamertag}</code>
          <div className="sc-tags">
            <PlatformChip platform={player.platform} />
            <SrPill sr={player.sr} />
            <span className="sc-tier">{tier} tier</span>
          </div>
        </div>
      </div>

      <div className="sc-stats">
        <div>
          <span>RECORD</span>
          <strong>
            {player.wins}W – {player.losses}L
          </strong>
        </div>
        <div>
          <span>WIN RATE</span>
          <strong>{winRate}</strong>
        </div>
        <div>
          <span>FAIR PLAY</span>
          <strong className="emerald">{player.fairPlayPct}%</strong>
        </div>
        <div className="sc-form">
          <span>LAST 5</span>
          <RecentForm form={player.recentForm} />
        </div>
      </div>

      <p className="sc-note">
        <Swords size={13} /> Scouting Card — review record, skill rating, fair play and recent form
        before you approve.
      </p>
    </article>
  );
}
