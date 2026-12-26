import { useState } from 'react';
import { CheckCircle2, Pencil, Plus, Swords, Users, Zap } from 'lucide-react';
import { useApp } from '../context/AppContext';
import type {
  BracketMode,
  BracketTournamentTemplate,
  H2hFormat,
  TournamentPrizeStructure,
} from '../types';
import { ordinal } from '../lib/platform';
import {
  DEFAULT_BRACKET_PAYOUT_SPLIT,
  MAX_BRACKET_CAPACITY,
  MAX_PAID_PLACES,
  MIN_BRACKET_CAPACITY,
  bracketModeForGame,
  bracketModeLabel,
  bracketTemplateSummary,
  defaultPayoutSplit,
  isBattleRoyaleGame,
  isBracketCapacity,
  isWinAdvanceGame,
  resizePayoutSplit,
} from '../lib/tournamentRules';
import { Modal, ModalClose } from '../components/ui';
import { EmptyState, Panel, ReasonDialog, StatusPill } from './AdminUi';
import { PayoutSplitEditor } from './PayoutSplitEditor';

function prizeStructureLabel(structure: TournamentPrizeStructure | undefined, feePct: number): string {
  return structure === 'guaranteed'
    ? 'Guaranteed Fixed Prize Pool'
    : `Dynamic Pool — ${Math.round(100 - feePct)}% of Entry Fees`;
}

function payoutSplitLabel(split: number[] | undefined): string {
  if (!split || split.length === 0) return 'No prize split';
  return split.map((pct, index) => `${ordinal(index + 1)} ${pct}%`).join(' / ');
}

function payoutTotal(split: number[] | undefined): number {
  return Math.round((split ?? []).reduce((sum, part) => sum + Number(part || 0), 0) * 100) / 100;
}

/** Bracket format cards valid for a game + bracket mode. */
function bracketFormats(all: H2hFormat[], gameId: string, mode: BracketMode): H2hFormat[] {
  const battleRoyale = isBattleRoyaleGame(gameId);
  return all
    .filter((format) => {
      if (format.gameId !== gameId) return false;
      if (battleRoyale) {
        return format.scoreType === 'kill-race' && (format.teamSize ?? 1) === (mode === '2v2' ? 2 : 1);
      }
      return format.scoreType === 'direct';
    })
    .sort(
      (a, b) =>
        Number(Boolean(b.isActive)) - Number(Boolean(a.isActive)) ||
        (a.sortOrder ?? 999) - (b.sortOrder ?? 999) ||
        a.name.localeCompare(b.name),
    );
}

export function blankBracketTemplate(
  gameId: string,
  formatCard: string,
  bracketMode: BracketMode = '1v1',
): BracketTournamentTemplate {
  return {
    id: '',
    gameId,
    name: '',
    bracketMode,
    bracketSize: 16,
    formatCard,
    prizeStructure: 'dynamic',
    payoutSplit: [...DEFAULT_BRACKET_PAYOUT_SPLIT],
    isActive: true,
    updatedAt: 0,
    updatedBy: '',
  };
}

/* ------------------------------------------------------------------ */
/* Tournament Builder — Win-and-Advance bracket templates only        */
/* ------------------------------------------------------------------ */

export function TournamentBuilderPanel({ initialGame = 'all' }: { initialGame?: string }) {
  const { db, upsertTournamentTemplate } = useApp();
  const [gameFilter, setGameFilter] = useState(
    initialGame && db.games.some((game) => game.id === initialGame) ? initialGame : 'all',
  );
  const [modeFilter, setModeFilter] = useState<'all' | BracketMode>('all');
  const [editing, setEditing] = useState<{ draft: BracketTournamentTemplate; isNew: boolean } | null>(null);
  const [toggleTarget, setToggleTarget] = useState<BracketTournamentTemplate | null>(null);

  const feePct = db.settings.tournamentFeePct;
  const gameShort = (id: string) => db.games.find((game) => game.id === id)?.shortName ?? id;
  const gameOrder = (id: string) => {
    const index = db.games.findIndex((game) => game.id === id);
    return index < 0 ? 999 : index;
  };

  const templates = [...db.tournamentTemplates]
    .filter((tpl) => gameFilter === 'all' || tpl.gameId === gameFilter)
    .filter((tpl) => modeFilter === 'all' || tpl.bracketMode === modeFilter)
    .sort(
      (a, b) =>
        gameOrder(a.gameId) - gameOrder(b.gameId) ||
        (a.bracketMode === b.bracketMode ? 0 : a.bracketMode === '1v1' ? -1 : 1) ||
        a.bracketSize - b.bracketSize ||
        a.name.localeCompare(b.name),
    );

  const addTemplate = () => {
    const game =
      db.games.find((item) => item.id === gameFilter) ??
      db.games.find((item) => isBattleRoyaleGame(item.id) || isWinAdvanceGame(item.id)) ??
      db.games[0];
    const gameId = game?.id ?? '';
    const mode: BracketMode = '1v1';
    const format = bracketFormats(db.h2hFormats, gameId, mode)[0];
    setEditing({ draft: blankBracketTemplate(gameId, format?.name ?? '', mode), isNew: true });
  };

  const activeCount = db.tournamentTemplates.filter((tpl) => tpl.isActive).length;

  return (
    <div className="adm-tb">
      <Panel
        eyebrow="OWNER SETTINGS // TOURNAMENT BUILDER"
        title="Bracket Tournament Templates"
        subtitle={`Every tournament on the platform runs as a Win-and-Advance Single-Elimination bracket. Configure reusable bracket templates for all ${db.games.length} titles: pick a game, bracket mode (1v1 Solo Bracket or 2v2 Duo Team Bracket for Warzone, Fortnite and Battlefield 6), a Format Card, max team capacity (type any number from ${MIN_BRACKET_CAPACITY} to ${MAX_BRACKET_CAPACITY.toLocaleString()}), prize structure and top-place prize split. The bracket starts with all registered teams at the scheduled start time (minimum 2) — capacity does not need to fill.`}
        actions={
          <button type="button" className="btn btn-primary btn-sm" onClick={addTemplate}>
            <Plus size={15} /> Add Tournament Template
          </button>
        }
      >
        <div className="adm-tb-filters">
          <label className="adm-tb-search">
            <span>FILTER BY GAME</span>
            <select
              className="field-input"
              value={gameFilter}
              onChange={(event) => setGameFilter(event.target.value)}
              aria-label="Filter templates by game"
            >
              <option value="all">All games ({db.tournamentTemplates.length} templates)</option>
              {db.games.map((game) => (
                <option key={game.id} value={game.id}>
                  {game.name}
                  {isBattleRoyaleGame(game.id) ? ' · 1v1 & 2v2 Kill-Race' : ' · 1v1 Bracket'}
                </option>
              ))}
            </select>
          </label>
          <div className="adm-chip-row" role="group" aria-label="Filter by bracket mode">
            <button
              type="button"
              className={`adm-chip ${modeFilter === 'all' ? 'active' : ''}`}
              onClick={() => setModeFilter('all')}
            >
              All Templates
            </button>
            <button
              type="button"
              className={`adm-chip ${modeFilter === '1v1' ? 'active' : ''}`}
              onClick={() => setModeFilter('1v1')}
            >
              <Swords size={13} /> 1v1 Solo Brackets
            </button>
            <button
              type="button"
              className={`adm-chip ${modeFilter === '2v2' ? 'active' : ''}`}
              onClick={() => setModeFilter('2v2')}
            >
              <Users size={13} /> 2v2 Duo Team Brackets
            </button>
          </div>
        </div>

        <div className="adm-tb-summary">
          <span>
            <CheckCircle2 size={13} /> {activeCount} active · {db.tournamentTemplates.length} total
          </span>
          <span>
            <Zap size={13} /> Bracket-only engine · Win &amp; Move On · 10-minute silent-opponent auto-confirm
          </span>
        </div>
        {gameFilter !== 'all' && (
          <p className="adm-hint adm-tb-focus-note">
            Showing templates for {db.games.find((game) => game.id === gameFilter)?.name ?? gameFilter}.{' '}
            {isBattleRoyaleGame(gameFilter)
              ? 'This title supports 1v1 Solo and 2v2 Duo Team Kill-Race brackets.'
              : 'This title runs 1v1 Win-and-Advance brackets only.'}
          </p>
        )}

        {templates.length === 0 ? (
          <EmptyState
            icon={Swords}
            title="No bracket templates match these filters"
            hint="Click + Add Tournament Template to create a Win-and-Advance bracket template."
          />
        ) : (
          <div className="adm-tb-list">
            {templates.map((tpl) => {
              const battleRoyale = isBattleRoyaleGame(tpl.gameId);
              return (
                <article
                  key={tpl.id}
                  className={`adm-tb-card adm-tb-bracket ${tpl.isActive ? '' : 'is-off'}`}
                >
                  <div className="adm-tb-card-main">
                    <div className="adm-tb-card-head">
                      <span className="adm-config-game">{gameShort(tpl.gameId)}</span>
                      <StatusPill tone={tpl.isActive ? 'emerald' : 'amber'}>
                        {tpl.isActive ? 'ACTIVE' : 'STANDBY'}
                      </StatusPill>
                      <span className="badge badge-cyan">
                        {battleRoyale ? (tpl.bracketMode === '2v2' ? '2v2 KILL RACE' : '1v1 KILL RACE') : '1v1 BRACKET'}
                      </span>
                    </div>
                    <h3>{tpl.name}</h3>
                    <p className="adm-config-desc">
                      <Swords size={13} /> {bracketModeLabel(tpl.bracketMode)} · max {tpl.bracketSize}{' '}
                      {tpl.bracketMode === '2v2' ? 'Teams' : 'Players'} · Format Card: {tpl.formatCard}
                    </p>
                    <div className="adm-tag-row">
                      <span className="adm-mini-tag">Max {tpl.bracketSize} Entrants</span>
                      <span className="adm-mini-tag">{prizeStructureLabel(tpl.prizeStructure, feePct)}</span>
                      <span className="adm-mini-tag">
                        {tpl.payoutSplit?.length ?? 0} paid place{tpl.payoutSplit?.length === 1 ? '' : 's'}
                      </span>
                    </div>
                    <p className="adm-hint">
                      Prize split: {payoutSplitLabel(tpl.payoutSplit)} · Win-and-Advance Single Elimination
                    </p>
                  </div>
                  <div className="adm-tb-card-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() =>
                        setEditing({
                          draft: {
                            ...tpl,
                            bracketMode: bracketModeForGame(tpl.gameId, tpl.bracketMode),
                            payoutSplit: [...(tpl.payoutSplit?.length ? tpl.payoutSplit : DEFAULT_BRACKET_PAYOUT_SPLIT)],
                          },
                          isNew: false,
                        })
                      }
                    >
                      <Pencil size={14} /> Edit
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setToggleTarget(tpl)}
                    >
                      {tpl.isActive ? 'Move to Standby' : 'Activate Template'}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </Panel>

      {editing && (
        <BracketTemplateEditor
          initial={editing.draft}
          isNew={editing.isNew}
          onClose={() => setEditing(null)}
        />
      )}

      <ReasonDialog
        open={Boolean(toggleTarget)}
        title={toggleTarget?.isActive ? 'Move bracket template to standby' : 'Activate bracket template'}
        description={
          toggleTarget
            ? `${toggleTarget.name} — ${bracketTemplateSummary(toggleTarget)}. ${
                toggleTarget.isActive
                  ? 'Standby templates stay saved but cannot be picked when creating tournaments.'
                  : 'Active templates appear in the Tournaments → + Create Tournament template picker.'
              }`
            : undefined
        }
        confirmLabel={toggleTarget?.isActive ? 'Move to Standby' : 'Activate Template'}
        onConfirm={(reason) => {
          if (!toggleTarget) return null;
          const result = upsertTournamentTemplate(
            { ...toggleTarget, isActive: !toggleTarget.isActive, updatedAt: Date.now() },
            reason,
          );
          return result.ok ? null : result.error ?? 'Could not update the bracket template.';
        }}
        onClose={() => setToggleTarget(null)}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Bracket template editor (all games, 1v1 + 2v2 for BR titles)       */
/* ------------------------------------------------------------------ */

function BracketTemplateEditor({
  initial,
  isNew,
  onClose,
}: {
  initial: BracketTournamentTemplate;
  isNew: boolean;
  onClose: () => void;
}) {
  const { db, upsertTournamentTemplate } = useApp();
  const [draft, setDraft] = useState<BracketTournamentTemplate>(() => ({
    ...initial,
    bracketMode: bracketModeForGame(initial.gameId, initial.bracketMode),
    payoutSplit: [...(initial.payoutSplit?.length ? initial.payoutSplit : DEFAULT_BRACKET_PAYOUT_SPLIT)],
  }));
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');

  const feePct = db.settings.tournamentFeePct;
  const battleRoyale = isBattleRoyaleGame(draft.gameId);
  const bracketMode: BracketMode = bracketModeForGame(draft.gameId, draft.bracketMode);
  const gameName = db.games.find((game) => game.id === draft.gameId)?.shortName ?? draft.gameId;
  const formats = bracketFormats(db.h2hFormats, draft.gameId, bracketMode);
  const payoutSplit = draft.payoutSplit;
  const splitSum = payoutTotal(payoutSplit);
  const splitOk = Math.abs(splitSum - 100) <= 0.01;

  const set = (patch: Partial<BracketTournamentTemplate>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setError('');
  };

  const changeGame = (gameId: string) => {
    const nextMode = bracketModeForGame(gameId, draft.bracketMode);
    const nextFormats = bracketFormats(db.h2hFormats, gameId, nextMode);
    setDraft((prev) => ({
      ...prev,
      gameId,
      bracketMode: nextMode,
      formatCard: nextFormats[0]?.name ?? '',
    }));
    setError('');
  };

  const changeMode = (mode: BracketMode) => {
    if (mode === '2v2' && !battleRoyale) {
      setError('2v2 Duo Team Brackets are only for COD: Warzone, Fortnite and Battlefield 6.');
      return;
    }
    const nextFormats = bracketFormats(db.h2hFormats, draft.gameId, mode);
    setDraft((prev) => ({
      ...prev,
      bracketMode: mode,
      formatCard: nextFormats[0]?.name ?? '',
    }));
    setError('');
  };

  const setPayout = (index: number, value: string) => {
    const next = [...payoutSplit];
    const parsed = value === '' ? 0 : Number(value);
    next[index] = Number.isFinite(parsed) ? Math.min(100, Math.max(0, parsed)) : 0;
    set({ payoutSplit: next });
  };

  const setPaidPlaces = (count: number) => {
    set({ payoutSplit: resizePayoutSplit(payoutSplit, count) });
  };

  const save = () => {
    setError('');
    if (draft.name.trim().length < 3) {
      setError('Tournament template name needs at least 3 characters.');
      return;
    }
    if (!draft.formatCard || !formats.some((format) => format.name === draft.formatCard)) {
      setError(
        battleRoyale
          ? `Pick a ${bracketMode === '2v2' ? '2v2' : '1v1'} Kill-Race Format Card for ${gameName}.`
          : `Pick a direct 1v1 Format Card for ${gameName}. Add format cards in H2H Format Builder first.`,
      );
      return;
    }
    if (!isBracketCapacity(draft.bracketSize)) {
      setError(
        `Team capacity must be a whole number from ${MIN_BRACKET_CAPACITY} to ${MAX_BRACKET_CAPACITY.toLocaleString()} (for example 2000).`,
      );
      return;
    }
    if (draft.payoutSplit.length < 1 || draft.payoutSplit.length > MAX_PAID_PLACES) {
      setError(`Prize split needs between 1 and ${MAX_PAID_PLACES} paid places.`);
      return;
    }
    if (Math.abs(payoutTotal(draft.payoutSplit) - 100) > 0.01) {
      setError('Prize split must add up to 100%.');
      return;
    }
    const result = upsertTournamentTemplate(
      { ...draft, bracketMode, updatedAt: Date.now() },
      reason,
    );
    if (!result.ok) {
      setError(result.error ?? 'Could not save the tournament template.');
      return;
    }
    onClose();
  };

  return (
    <Modal open onClose={onClose} size="xl" labelledBy="adm-bracket-editor-title" className="adm-editor-modal">
      <div className="adm-editor">
        <ModalClose onClose={onClose} />
        <header className="adm-editor-head">
          <span className="eyebrow">
            TOURNAMENT BUILDER // {isNew ? 'NEW BRACKET TEMPLATE' : 'EDIT BRACKET TEMPLATE'}
          </span>
          <h2 id="adm-bracket-editor-title">
            {isNew ? 'Add Bracket Tournament Template' : `Edit ${initial.name}`}
          </h2>
          <p>
            Win-and-Advance Single-Elimination bracket template. Works for every game: 1v1 Solo Brackets and 2v2
            Duo Team Kill-Race Brackets for Warzone, Fortnite and Battlefield 6; 1v1 brackets for Sports and
            Gunfight titles. Every round is one match — highest kills or highest score wins and moves on immediately.
          </p>
        </header>

        <div className="adm-editor-grid">
          <div className="adm-editor-fields">
            <div className="adm-field-row">
              <label className="adm-field">
                <span>SELECT GAME *</span>
                <select
                  className="field-input"
                  value={draft.gameId}
                  onChange={(event) => changeGame(event.target.value)}
                >
                  {db.games.map((game) => (
                    <option key={game.id} value={game.id}>
                      {game.name}
                      {isBattleRoyaleGame(game.id) ? ' — Kill-Race Brackets' : ' — 1v1 Bracket'}
                    </option>
                  ))}
                </select>
                <em className="adm-hint">
                  Any of the {db.games.length} titles. Warzone, Fortnite and Battlefield 6 can run 1v1 Solo or 2v2
                  Duo Team brackets; all other titles run 1v1 Win-and-Advance brackets.
                </em>
              </label>
              <label className="adm-field">
                <span>TEMPLATE NAME *</span>
                <input
                  className="field-input"
                  value={draft.name}
                  onChange={(event) => set({ name: event.target.value })}
                  placeholder={
                    bracketMode === '2v2'
                      ? 'e.g. Fortnite 2v2 Public Squads Kill Race (Uncapped) · 16-Team Bracket'
                      : isBattleRoyaleGame(draft.gameId)
                        ? 'e.g. Warzone 1v1 Kill Race (Uncapped) · 32-Player Bracket'
                        : 'e.g. Madden 27 Regular Teams · 16-Player Bracket'
                  }
                  maxLength={70}
                />
              </label>
            </div>

            <div className="adm-field">
              <span>BRACKET MODE *</span>
              <div className="adm-toggle-row">
                {(['1v1', '2v2'] as BracketMode[]).map((mode) => {
                  const on = bracketMode === mode;
                  const disabled = mode === '2v2' && !battleRoyale;
                  return (
                    <button
                      key={mode}
                      type="button"
                      className={`adm-toggle-chip on-emerald ${on ? 'on' : ''}`}
                      aria-pressed={on}
                      disabled={disabled}
                      onClick={() => changeMode(mode)}
                    >
                      {bracketModeLabel(mode)}
                    </button>
                  );
                })}
              </div>
              <p className="adm-hint">
                {battleRoyale
                  ? '1v1 Solo Bracket: same lobby (No fill), one match, Your Kills vs. Opponent Kills. 2v2 Duo Team Bracket: same Quads (No fill) lobby, either teammate submits/confirms, combined team kills win.'
                  : `${gameName} runs 1v1 Win-and-Advance Elimination Brackets only.`}
              </p>
            </div>

            <div className="adm-field-row">
              <label className="adm-field">
                <span>MAX {bracketMode === '2v2' ? 'TEAMS' : 'PLAYERS'} (CAPACITY) *</span>
                <input
                  className="field-input"
                  type="number"
                  min={MIN_BRACKET_CAPACITY}
                  max={MAX_BRACKET_CAPACITY}
                  step={1}
                  value={draft.bracketSize}
                  onChange={(event) => set({ bracketSize: Math.max(0, Math.round(Number(event.target.value) || 0)) })}
                />
                <em className="adm-hint">
                  Type any maximum {bracketMode === '2v2' ? 'team' : 'player'} count from {MIN_BRACKET_CAPACITY} to{' '}
                  {MAX_BRACKET_CAPACITY.toLocaleString()} — for example 2000. At the start date and time the bracket starts
                  with only the teams that registered; it does not need to fill.
                </em>
              </label>

              <label className="adm-field">
                <span>FORMAT CARD *</span>
                <select
                  className="field-input"
                  value={draft.formatCard}
                  onChange={(event) => set({ formatCard: event.target.value })}
                >
                  {!draft.formatCard && <option value="">Select a Format Card…</option>}
                  {draft.formatCard && !formats.some((format) => format.name === draft.formatCard) && (
                    <option value={draft.formatCard}>{draft.formatCard} (not valid for this mode)</option>
                  )}
                  {formats.map((format) => (
                    <option key={format.id} value={format.name}>
                      {format.name}
                      {format.isActive ? '' : ' (hidden)'}
                    </option>
                  ))}
                </select>
                <em className="adm-hint">
                  {battleRoyale
                    ? `Kill-Race Format Cards for ${bracketMode === '2v2' ? '2v2 Duo' : '1v1 Solo'} brackets come from H2H Format Builder.`
                    : 'Direct-match Format Cards from H2H Format Builder (e.g. Regular Teams vs MUT / CUT / MyTEAM / HUT, 3 / 6 / 9 Innings).'}
                </em>
              </label>
            </div>

            <div className="adm-field">
              <div className="adm-bestof-line">
                <Swords size={13} /> {bracketModeLabel(bracketMode)} · max {draft.bracketSize}{' '}
                {bracketMode === '2v2' ? 'Teams' : 'Players'} · Win-and-Advance Single Elimination · Format Card:{' '}
                {draft.formatCard || 'Not selected'}
              </div>
              <p className="adm-hint">
                Winners advance immediately when the round score is confirmed. Zero countdown wait on mutual or
                matching scores; silent-opponent fallback auto-confirms after {db.rules.scoreConfirmMins} minutes at
                00:00.
              </p>
            </div>

            <div className="adm-field">
              <span>PRIZE STRUCTURE *</span>
              <div className="adm-toggle-row">
                {(['dynamic', 'guaranteed'] as TournamentPrizeStructure[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={`adm-toggle-chip on-emerald ${draft.prizeStructure === mode ? 'on' : ''}`}
                    aria-pressed={draft.prizeStructure === mode}
                    onClick={() => set({ prizeStructure: mode })}
                  >
                    {prizeStructureLabel(mode, feePct)}
                  </button>
                ))}
              </div>
              <p className="adm-hint">
                {draft.prizeStructure === 'guaranteed'
                  ? 'Guaranteed Fixed Prize Pool — entry is free ($0) for players. The tournament creator enters a fixed cash pool paid to the top finishers regardless of entrant count; the platform funds the full pool.'
                  : `Dynamic Pool — ${Math.round(100 - feePct)}% of Entry Fees. Paid entries grow the prize pool (entry fees minus the ${feePct}% platform fee); a $0 entry fee makes it a free reward event with Play Credits, RP and badges.`}
              </p>
            </div>

            <div className="adm-field">
              <div className="adm-range-head">
                <span>TOP-PLACE PRIZE SPLIT % *</span>
                <strong className={splitOk ? '' : 'adm-inline-error'}>Total {splitSum}%</strong>
              </div>
              <PayoutSplitEditor
                split={payoutSplit}
                idPrefix="bracket-payout"
                onCountChange={setPaidPlaces}
                onPercentChange={setPayout}
              />
              <p className={splitOk ? 'adm-hint' : 'adm-inline-error'}>
                Choose 1–{MAX_PAID_PLACES} winning places (1st, 2nd, 3rd/4th and more) and set the % each place wins.
                Percentages must add up to 100% (currently {splitSum}%). {payoutSplitLabel(payoutSplit)}
              </p>
              <div className="adm-tag-row">
                {[3, 4].map((count) => (
                  <button
                    key={count}
                    type="button"
                    className="adm-mini-tag"
                    onClick={() => set({ payoutSplit: defaultPayoutSplit(count) })}
                  >
                    Preset: Top {count} ({defaultPayoutSplit(count).join(' / ')}%)
                  </button>
                ))}
              </div>
            </div>

            <div className="adm-field">
              <span>VISIBILITY</span>
              <div className="adm-toggle-row">
                <button
                  type="button"
                  className={`adm-toggle-chip on-emerald ${draft.isActive ? 'on' : ''}`}
                  aria-pressed={draft.isActive}
                  onClick={() => set({ isActive: !draft.isActive })}
                >
                  {draft.isActive
                    ? 'Active — available in + Create Tournament template picker'
                    : 'Standby — hidden from the tournament creator'}
                </button>
              </div>
              <p className="adm-hint">
                Active templates load Win-and-Advance brackets into tournament creation. Every change is audit-logged.
              </p>
            </div>
          </div>

          <aside className="adm-editor-preview">
            <span className="field-label">LIVE TEMPLATE PREVIEW</span>
            <div className="adm-format-preview">
              <span className="adm-config-game">{gameName}</span>
              <h3>{draft.name || 'New Bracket Template'}</h3>
              <div className="adm-bestof-line">
                <Swords size={13} /> {bracketModeLabel(bracketMode)} · max {draft.bracketSize}{' '}
                {bracketMode === '2v2' ? 'Teams' : 'Players'}
              </div>
              <p>
                Win-and-Advance Single Elimination — the winner moves on immediately. At start time the bracket uses
                only the teams that registered.
              </p>
              <div className="adm-tag-row">
                <span className="adm-mini-tag">{bracketMode === '2v2' ? '2v2 Duo Team' : '1v1 Solo'}</span>
                <span className="adm-mini-tag">{prizeStructureLabel(draft.prizeStructure, feePct)}</span>
                <span className="adm-mini-tag">Instant advancement</span>
              </div>
              <div className="adm-tier-chips">
                <span className="field-label">FORMAT CARD</span>
                <div>
                  <span className="adm-tier-chip">{draft.formatCard || 'Pick a Format Card'}</span>
                </div>
              </div>
              <div className="adm-tier-chips">
                <span className="field-label">PRIZE SPLIT · {payoutSplit.length} PAID</span>
                <div>
                  {payoutSplit.map((pct, index) => (
                    <span key={`bracket-preview-payout-${index}`} className="adm-tier-chip">
                      {ordinal(index + 1)} {pct}%
                    </span>
                  ))}
                </div>
              </div>
            </div>

            <ul className="adm-editor-facts compact">
              <li>
                <span>Bracket Format</span>
                <strong>Win-and-Advance · Single Elimination</strong>
              </li>
              <li>
                <span>Bracket Mode</span>
                <strong>{bracketModeLabel(bracketMode)}</strong>
              </li>
              <li>
                <span>Advancement</span>
                <strong>Instant win → next round slot</strong>
              </li>
              <li>
                <span>Max Capacity</span>
                <strong>
                  {draft.bracketSize} {bracketMode === '2v2' ? 'Teams' : 'Players'}
                </strong>
              </li>
              <li>
                <span>Bracket Field</span>
                <strong>All registered teams at start time (min 2)</strong>
              </li>
              <li>
                <span>Format Card</span>
                <strong>{draft.formatCard || 'Not selected'}</strong>
              </li>
              <li>
                <span>Prize Structure</span>
                <strong>{prizeStructureLabel(draft.prizeStructure, feePct)}</strong>
              </li>
              <li>
                <span>Visibility</span>
                <strong>{draft.isActive ? 'Active' : 'Standby'}</strong>
              </li>
            </ul>
          </aside>
        </div>

        {error && (
          <p className="adm-inline-error adm-editor-error" role="alert">
            {error}
          </p>
        )}

        <footer className="adm-editor-foot">
          <label className="adm-field adm-reason-field">
            <span>AUDIT REASON *</span>
            <input
              className="field-input"
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                setError('');
              }}
              placeholder="Why are you saving this bracket template? This is written to the audit log."
            />
          </label>
          <div className="adm-editor-actions">
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={save}>
              <Zap size={15} /> {isNew ? 'Save Bracket Template' : 'Save Changes'}
            </button>
          </div>
        </footer>
      </div>
    </Modal>
  );
}
