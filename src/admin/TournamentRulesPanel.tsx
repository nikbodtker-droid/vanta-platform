import { CheckCircle2, ShieldCheck, Swords, Zap } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { Panel } from './AdminUi';
import {
  bracketModeLabel,
  bracketRuleLines,
  isBattleRoyaleGame,
} from '../lib/tournamentRules';
import { gamertagRequirement } from '../lib/gamertags';

/** Read-only view of the platform-wide Win-and-Advance bracket rules. */
export function TournamentRulesPanel({
  onOpenBuilder,
}: {
  onOpenBuilder?: (gameId?: string) => void;
}) {
  const { db } = useApp();
  const activeTemplates = db.tournamentTemplates.filter((tpl) => tpl.isActive).length;

  return (
    <Panel
      eyebrow="OWNER SETTINGS // TOURNAMENT RULES"
      title="Win-and-Advance Bracket Rules — every game, every tournament"
      subtitle="100% of tournaments on Vanta Arena run strictly as Win-and-Advance Single-Elimination brackets. Every ticket is seeded by Skill Rating, accepts any organizer-set max capacity from 2 to 10,000 entrants, starts with all registered teams at its scheduled date and time, and advances winners immediately. Battle Royale titles run 1v1 Solo or 2v2 Duo Kill-Race brackets; Sports and 1v1 Gunfight titles run direct 1v1 brackets."
    >
      <div className="adm-rules-banner">
        <div>
          <Swords size={18} />
          <div>
            <strong>Unified bracket-only engine</strong>
            <span>
              Win-and-Advance Single-Elimination · winning entrants move on immediately with zero wait ·
              10-minute silent-opponent auto-confirm fallback at 00:00 · mutual or matching score confirmation settles instantly.
            </span>
          </div>
        </div>
        <button type="button" className="btn btn-primary btn-sm" onClick={() => onOpenBuilder?.()}>
          <Zap size={14} /> Open Tournament Builder ({activeTemplates} active)
        </button>
      </div>

      <div className="adm-rules-grid">
        {db.games.map((game) => {
          const battleRoyale = isBattleRoyaleGame(game.id);
          const gamertagLabel = gamertagRequirement(game).label;
          const lines = Array.from(
            new Set(
              battleRoyale
                ? [
                    ...bracketRuleLines(gamertagLabel, game.id, '1v1'),
                    ...bracketRuleLines(gamertagLabel, game.id, '2v2'),
                  ]
                : bracketRuleLines(gamertagLabel, game.id, '1v1'),
            ),
          );
          const titles = db.tournamentTemplates.filter((tpl) => tpl.gameId === game.id);
          return (
            <article key={game.id} className="adm-rules-card">
              <div className="adm-rules-card-head">
                <div>
                  <strong>{game.name}</strong>
                  <span>{battleRoyale ? 'Kill-Race Brackets · 1v1 Solo & 2v2 Duo' : '1v1 Win-and-Advance Bracket'}</span>
                </div>
                <span className="adm-mini-tag">
                  <ShieldCheck size={11} /> Bracket Only
                </span>
              </div>
              <div className="adm-rules-modes">
                <span>{bracketModeLabel('1v1')} · max 2–10,000</span>
                {battleRoyale && <span>{bracketModeLabel('2v2')} · max 2–10,000</span>}
              </div>
              <ul className="adm-rules-list">
                {lines.map((line) => (
                  <li key={line}>
                    <CheckCircle2 size={13} />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
              <p className="adm-hint">
                {titles.length} bracket template{titles.length === 1 ? '' : 's'} · Linked ID: {gamertagLabel}
              </p>
            </article>
          );
        })}
      </div>

      <div className="adm-rules-engine-note">
        <span className="eyebrow">BRACKET SIZE &amp; PRIZE STRUCTURE</span>
        <p className="adm-hint">
          Bracket capacity is any organizer-set maximum from 2 to 10,000 entrants (players in 1v1 Solo Brackets;
          two-player teams in 2v2 Duo Team Brackets). Capacity is only a maximum: at the scheduled date and time the
          bracket starts automatically with all registered teams (minimum 2; fewer than 2 auto-cancels and refunds
          any paid entry). Prize structure is configured per template in Tournament Builder: Dynamic Pool (80% of
          Entry Fees, or the live {100 - db.settings.tournamentFeePct}% share) or Guaranteed Fixed Prize Pool
          (free entry, $0, with the fixed cash prize funded by the platform), with Top-Place Prize Splits for 1st,
          2nd, 3rd/4th and up to 10 paid places.
        </p>
      </div>
    </Panel>
  );
}
