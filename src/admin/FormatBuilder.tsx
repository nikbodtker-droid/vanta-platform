import { useState } from 'react';
import { AlertTriangle, Pencil, Plus, Save, ShieldAlert, Trash2 } from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { FormatScoreType, H2hFormat, Tiebreaker } from '../types';
import { ALL_TIEBREAKERS, FEE_TIER_MAX, FEE_TIER_MIN, formatBadge, formatBadgeFor, formatTeamSizes } from '../lib/platform';
import { money, relativeTime } from '../lib/format';
import { isBattleRoyaleGame } from '../lib/tournamentRules';
import { Modal, ModalClose } from '../components/ui';
import { EmptyState, Panel, ReasonDialog, StatusPill } from './AdminUi';

const PRESET_TIERS = [5, 10, 20, 25, 50, 100, 250, 500];

/** Rule pills that stay meaningful when a format card switches to a Battle Royale game. */
const BR_SAFE_PILLS = new Set([
  'Most kills wins',
  'Battle Royale',
  'Resurgence',
  'Redsec Battle Royale',
  'Team Deathmatch',
  'No fill',
  'Duos',
  'Private match',
  'Gunfight',
]);

/** Pills that contradict the Battle Royale H2H Kill Race lock (non-kill scoring or win conditions). */
const BR_BLOCKED_PILL = /first to \d+\s*(round|rounds|wins)|round wins|highest score|highest total/i;

/** Quick-add pills for common win conditions, modes, lengths, difficulties and Park sizes. */
const PILL_PRESETS = [
  'Most kills wins',
  'Most Kills Wins',
  'First to 6 wins',
  'Team to Win Match',
  'Battle Royale',
  'Resurgence',
  'Redsec Battle Royale',
  'Team Deathmatch',
  'No fill',
  'Duos',
  'Private match',
  'Gunfight',
  'NFL Teams',
  'College Teams',
  'Current NBA Teams',
  'MLB Teams',
  'DD Teams',
  '4 min quarters',
  '5 min quarters',
  '5 min halves',
  'No legacy defending',
  'All Madden difficulty',
  'Heisman difficulty',
  'Hall of fame difficulty',
  'Hall Of Fame',
  '3 Innings',
  '6 Innings',
  '9 Innings',
  '1v1, 2v2, or 3v3',
  'Park, MyCourt, or Pro-Am',
];

const TEAM_OPTIONS: Array<[number, string]> = [
  [1, '1 — Solo / 1v1'],
  [2, '2 — Duos / 2v2'],
  [3, '3 — Trios / 3v3'],
  [4, '4 — Squads / 4v4'],
  [5, '5 — Full squad / 5v5'],
  [6, '6 — 6v6'],
];

function teamLabel(size: number): string {
  const n = Math.min(6, Math.max(1, Math.trunc(size || 1)));
  if (n >= 6) return '6v6';
  if (n >= 4) return `Squad · ${n}v${n}`;
  if (n === 3) return 'Trios · 3v3';
  if (n === 2) return 'Duos · 2v2';
  return 'Solo · 1v1';
}

function teamSizesLabel(sizes: number[]): string {
  return sizes.map((size) => `${size}v${size}`).join(' / ');
}

function timerHint(mins: number): string {
  if (!Number.isFinite(mins) || mins <= 0) return 'minutes';
  if (mins % 60 === 0) return `${mins / 60} hour${mins / 60 === 1 ? '' : 's'}`;
  return `${mins} minutes`;
}

export function blankFormat(gameId: string): H2hFormat {
  const battleRoyale = isBattleRoyaleGame(gameId);
  return {
    id: '',
    gameId,
    name: '',
    teamSize: 1,
    teamSizes: [1],
    scoreType: 'kill-race',
    description: battleRoyale ? 'Battle Royale H2H Kill Race — highest kills wins.' : '',
    badge: '',
    rulePills: battleRoyale ? ['Most kills wins'] : [],
    supportsRestrictedTeams: false,
    sortOrder: 0,
    entryFeeTiers: [5, 10, 25, 50, 100],
    matchTimerMins: 120,
    confirmTimerMins: 30,
    disputeWindowMins: 10,
    tiebreakers: ['Highest Damage', 'Rematch', 'Total Score'],
    defaultTiebreaker: 'Highest Damage',
    partyUpInstructions: '',
    isActive: true,
    updatedAt: 0,
  };
}

export function FormatsPanel() {
  const { db, deleteFormat } = useApp();
  const [gameFilter, setGameFilter] = useState('all');
  const [editing, setEditing] = useState<{ draft: H2hFormat; isNew: boolean } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<H2hFormat | null>(null);

  const gameName = (id: string) => db.games.find((game) => game.id === id)?.shortName ?? id;
  const list = db.h2hFormats
    .filter((format) => gameFilter === 'all' || format.gameId === gameFilter)
    .sort(
      (a, b) =>
        db.games.findIndex((game) => game.id === a.gameId) - db.games.findIndex((game) => game.id === b.gameId) ||
        (a.sortOrder ?? 999) - (b.sortOrder ?? 999) ||
        a.name.localeCompare(b.name),
    );

  const openNew = () => {
    const gameId = gameFilter !== 'all' ? gameFilter : db.games[0]?.id ?? '';
    setEditing({ draft: blankFormat(gameId), isNew: true });
  };

  return (
    <div className="adm-settings-panel">
      <Panel
        eyebrow="OWNER GAME & H2H FORMAT BUILDER // FORMATS"
        title="Format cards, rule pills & Restricted Teams options"
        subtitle={`All ${db.games.length} Master Game Catalog titles are pre-loaded with their format cards, pill badges and rule pills. Battle Royale H2H formats (Call of Duty: Warzone, Fortnite, Battlefield 6: Redsec) are locked to Kill Races — highest kills wins. Add, edit or delete formats, win conditions, modes, innings/quarters/halves, difficulty/defending pills, Park sizes and the Restricted Teams checkbox option anytime. Every save is written to staff_audit_logs with before/after values.`}
        actions={
          <>
            <select
              className="field-input adm-inline-select"
              value={gameFilter}
              onChange={(event) => setGameFilter(event.target.value)}
              aria-label="Filter formats by game"
            >
              <option value="all">All games</option>
              {db.games.map((game) => (
                <option key={game.id} value={game.id}>
                  {game.name}
                </option>
              ))}
            </select>
            <button type="button" className="btn btn-primary btn-sm" onClick={openNew}>
              <Plus size={15} /> Add Format
            </button>
          </>
        }
      >
        {list.length === 0 ? (
          <EmptyState
            icon={Plus}
            title="No formats for this game yet."
            hint="Add a format so players can create matches for it."
          />
        ) : (
          <div className="adm-config-grid">
            {list.map((format) => (
              <article key={format.id} className="adm-config-card">
                <header className="adm-config-card-head">
                  <div>
                    <span className="adm-config-game">{gameName(format.gameId)}</span>
                    <h3>{format.name}</h3>
                  </div>
                  <StatusPill tone={format.isActive ? 'emerald' : 'amber'}>
                    {format.isActive ? 'ACTIVE' : 'HIDDEN'}
                  </StatusPill>
                </header>
                <p className="adm-config-desc">{format.description}</p>
                {(format.badge || (format.rulePills?.length ?? 0) > 0 || format.supportsRestrictedTeams) && (
                  <div className="adm-format-pills">
                    {formatBadge(format) && <span className="adm-badge-pill">{formatBadge(format)}</span>}
                    {(format.rulePills ?? []).map((pill) => (
                      <span key={pill} className="adm-rule-pill">{pill}</span>
                    ))}
                    {format.supportsRestrictedTeams && (
                      <span className="adm-rule-pill restricted">
                        <ShieldAlert size={11} /> Restricted Teams option
                      </span>
                    )}
                  </div>
                )}
                <div className="adm-tag-row">
                  <span className="adm-mini-tag">{teamLabel(format.teamSize)}</span>
                  {formatTeamSizes(format).length > 1 && (
                    <span className="adm-mini-tag">Team sizes {teamSizesLabel(formatTeamSizes(format))}</span>
                  )}
                  <span className="adm-mini-tag">
                    {format.scoreType === 'kill-race' ? 'Kill Race' : 'Direct Match'}
                  </span>
                  {isBattleRoyaleGame(format.gameId) && (
                    <span className="adm-mini-tag">Most kills wins</span>
                  )}
                  <span className="adm-mini-tag">Match {format.matchTimerMins}m</span>
                  <span className="adm-mini-tag">Confirm {format.confirmTimerMins}m</span>
                  <span className="adm-mini-tag">Dispute {format.disputeWindowMins}m</span>
                </div>
                <div className="adm-tier-chips">
                  <span className="field-label">ENTRY TIERS</span>
                  <div>
                    {format.entryFeeTiers.map((tier) => (
                      <span key={tier} className="adm-tier-chip">
                        {money(tier)}
                      </span>
                    ))}
                  </div>
                </div>
                <p className="adm-config-line">
                  <strong>Official tiebreaker:</strong> {format.defaultTiebreaker}
                </p>
                <p className="adm-config-quote">“{format.partyUpInstructions}”</p>
                <footer className="adm-card-actions">
                  <span className="adm-updated">Updated {relativeTime(format.updatedAt)}</span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setEditing({ draft: format, isNew: false })}
                  >
                    <Pencil size={14} /> Edit
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm adm-btn-danger-ghost"
                    onClick={() => setDeleteTarget(format)}
                  >
                    <Trash2 size={14} /> Delete
                  </button>
                </footer>
              </article>
            ))}
          </div>
        )}
      </Panel>

      {editing && (
        <FormatEditor
          key={editing.draft.id || 'new-format'}
          initial={editing.draft}
          isNew={editing.isNew}
          onClose={() => setEditing(null)}
        />
      )}

      <ReasonDialog
        open={deleteTarget !== null}
        title={deleteTarget ? `Delete "${deleteTarget.name}"?` : 'Delete format'}
        description="The format card is removed from H2H Match Setup and open challenges. Existing matches keep their history. This is written to the audit log."
        confirmLabel="Delete format"
        tone="danger"
        onConfirm={(reason) => {
          if (!deleteTarget) return null;
          const result = deleteFormat(deleteTarget.id, reason);
          return result.ok ? null : result.error ?? 'Could not delete the format.';
        }}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}

function FormatEditor({
  initial,
  isNew,
  onClose,
}: {
  initial: H2hFormat;
  isNew: boolean;
  onClose: () => void;
}) {
  const { db, upsertFormat } = useApp();
  const [draft, setDraft] = useState<H2hFormat>({
    ...initial,
    badge: initial.badge ?? '',
    teamSizes: formatTeamSizes(initial),
    rulePills: [...(initial.rulePills ?? [])],
    supportsRestrictedTeams: Boolean(initial.supportsRestrictedTeams),
    sortOrder: initial.sortOrder ?? 0,
    tiebreakers: [...initial.tiebreakers],
    entryFeeTiers: [...initial.entryFeeTiers],
  });
  const [tiers, setTiers] = useState<number[]>([...initial.entryFeeTiers]);
  const [customTier, setCustomTier] = useState('');
  const [pillInput, setPillInput] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');

  const set = (patch: Partial<H2hFormat>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setError('');
  };

  const sizes = formatTeamSizes(draft);

  /** Change the default team size; a leading size in the badge pill (e.g. 1V1 S&D) follows it on multi-size cards. */
  const chooseTeamSize = (size: number) => {
    setDraft((prev) => ({
      ...prev,
      teamSize: size,
      teamSizes: formatTeamSizes({ teamSize: size, teamSizes: prev.teamSizes }),
      badge: formatBadgeFor(prev.badge, size, prev.teamSizes),
    }));
    setError('');
  };

  /** Add or remove one of the allowed team sizes (1v1 up to 6v6). */
  const toggleTeamSize = (size: number) => {
    setError('');
    if (sizes.includes(size)) {
      if (sizes.length === 1) {
        setError('Keep at least one team size on the card.');
        return;
      }
      const nextSizes = sizes.filter((item) => item !== size);
      const nextDefault = draft.teamSize === size ? nextSizes[0] : draft.teamSize;
      setDraft((prev) => ({
        ...prev,
        teamSizes: nextSizes,
        teamSize: nextDefault,
        badge: formatBadgeFor(prev.badge, nextDefault, nextSizes),
      }));
      return;
    }
    const nextSizes = [...sizes, size].sort((a, b) => a - b);
    setDraft((prev) => ({ ...prev, teamSizes: nextSizes }));
  };

  const gameName = db.games.find((game) => game.id === draft.gameId)?.shortName ?? draft.gameId;
  const brLocked = isBattleRoyaleGame(draft.gameId);

  const changeGame = (gameId: string) => {
    const battleRoyale = isBattleRoyaleGame(gameId);
    setDraft((prev) => {
      if (!battleRoyale) return { ...prev, gameId };
      const pills = [
        'Most kills wins',
        ...prev.rulePills.filter((pill) => BR_SAFE_PILLS.has(pill) && !/most kills wins/i.test(pill)),
      ].slice(0, 8);
      return { ...prev, gameId, scoreType: 'kill-race', rulePills: pills };
    });
    setError('');
  };

  const toggleTier = (value: number) => {
    setError('');
    setTiers((prev) => {
      if (prev.includes(value)) return prev.filter((tier) => tier !== value);
      if (prev.length >= 6) {
        setError('Keep up to 6 entry fee tiers for a clean match creator.');
        return prev;
      }
      return [...prev, value].sort((a, b) => a - b);
    });
  };

  const addCustomTier = () => {
    const value = Math.round(Number(customTier));
    if (!customTier.trim() || !Number.isFinite(value) || value < FEE_TIER_MIN || value > FEE_TIER_MAX) {
      setError(`Custom tier must be a whole dollar amount from $${FEE_TIER_MIN} to $${FEE_TIER_MAX}.`);
      return;
    }
    if (tiers.includes(value)) {
      setError('That tier is already in the list.');
      return;
    }
    if (tiers.length >= 6) {
      setError('Keep up to 6 entry fee tiers for a clean match creator.');
      return;
    }
    setTiers((prev) => [...prev, value].sort((a, b) => a - b));
    setCustomTier('');
    setError('');
  };

  const addPill = (raw?: string) => {
    const value = (raw ?? pillInput).trim();
    if (!value) return;
    if (value.length > 40) {
      setError('Rule pills must be 40 characters or fewer.');
      return;
    }
    if (brLocked && /most kills wins/i.test(value)) {
      setError('Battle Royale H2H formats always include “Most kills wins” — it cannot be added twice.');
      return;
    }
    if (brLocked && BR_BLOCKED_PILL.test(value)) {
      setError(
        'Battle Royale H2H is strictly a Kill Race — highest kills wins. Remove scoring rules that are not part of a Kill Race.',
      );
      return;
    }
    if (draft.rulePills.includes(value)) {
      setError('That rule pill is already on this card.');
      return;
    }
    if (draft.rulePills.length >= 8) {
      setError('Keep up to 8 rule pills per format card.');
      return;
    }
    setDraft((prev) => ({ ...prev, rulePills: [...prev.rulePills, value] }));
    setPillInput('');
    setError('');
  };

  const removePill = (pill: string) => {
    if (brLocked && /most kills wins/i.test(pill)) {
      setError('Battle Royale H2H formats must keep “Most kills wins”.');
      return;
    }
    setDraft((prev) => ({ ...prev, rulePills: prev.rulePills.filter((item) => item !== pill) }));
    setError('');
  };

  const save = () => {
    setError('');
    if (draft.rulePills.length === 0 && pillInput.trim()) {
      setError('Click "Add pill" to add the rule pill you typed before saving.');
      return;
    }
    const normalizedPills = brLocked
      ? ['Most kills wins', ...draft.rulePills.filter((pill) => !/most kills wins/i.test(pill))]
      : draft.rulePills;
    if (brLocked && normalizedPills.some((pill) => BR_BLOCKED_PILL.test(pill))) {
      setError(
        'Battle Royale H2H is strictly a Kill Race — highest kills wins. Remove scoring rules that are not part of a Kill Race.',
      );
      return;
    }
    const result = upsertFormat(
      {
        ...draft,
        badge: formatBadgeFor(draft.badge, draft.teamSize, draft.teamSizes),
        teamSizes: formatTeamSizes(draft),
        scoreType: brLocked ? 'kill-race' : draft.scoreType,
        rulePills: normalizedPills,
        description: draft.description.trim()
          ? draft.description.trim()
          : brLocked
            ? 'Battle Royale H2H Kill Race — highest kills wins.'
            : draft.description,
        entryFeeTiers: tiers,
        updatedAt: Date.now(),
      },
      reason,
    );
    if (!result.ok) {
      setError(result.error ?? 'Could not save the format.');
      return;
    }
    onClose();
  };

  return (
    <Modal open onClose={onClose} size="lg" labelledBy="adm-format-editor-title" className="adm-editor-modal">
      <div className="adm-editor">
        <ModalClose onClose={onClose} />
        <header className="adm-editor-head">
          <span className="eyebrow">
            OWNER GAME &amp; H2H FORMAT BUILDER // {isNew ? 'NEW FORMAT CARD' : 'EDIT FORMAT CARD'}
          </span>
          <h2 id="adm-format-editor-title">{isNew ? 'Add H2H Format Card' : `Edit ${initial.name}`}</h2>
          <p>
            Format cards, badge pills and rule pills feed H2H Match Setup (Matchmaking and Challenge
            tabs), open challenge cards and the Live Match Room. Changes apply live.
          </p>
        </header>

        <div className="adm-editor-grid">
          <div className="adm-editor-fields">
            <div className="adm-field-row">
              <label className="adm-field">
                <span>GAME *</span>
                <select
                  className="field-input"
                  value={draft.gameId}
                  onChange={(event) => changeGame(event.target.value)}
                >
                  {db.games.map((game) => (
                    <option key={game.id} value={game.id}>
                      {game.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="adm-field">
                <span>FORMAT CARD NAME *</span>
                <input
                  className="field-input"
                  value={draft.name}
                  onChange={(event) => set({ name: event.target.value })}
                  placeholder="e.g. 1v1 Battle Royale Kill Race"
                  maxLength={40}
                />
              </label>
            </div>

            <label className="adm-field">
              <span>CARD BADGE PILL (OPTIONAL)</span>
              <input
                className="field-input"
                value={draft.badge}
                onChange={(event) => set({ badge: event.target.value })}
                placeholder="e.g. TDM, GUNFIGHT, REGULAR, 6 INNINGS"
                maxLength={24}
              />
              <em className="adm-hint">
                Short pill shown at the top of the selectable radio card (24 characters max). On cards with
                more than one team size, a leading team size (e.g. 1V1 S&amp;D) follows the default team
                size: 1V1 S&amp;D → 6V6 S&amp;D.
              </em>
            </label>

            <div className="adm-field">
              <span>RULE PILLS — WIN CONDITIONS, MODES, LENGTHS, DIFFICULTY, DEFENDING, PARK SIZES</span>
              <div className="adm-pill-chips">
                {draft.rulePills.length === 0 ? (
                  <span className="adm-inline-error">
                    No rule pills yet — add the match rules shown on the card, challenge and match room.
                  </span>
                ) : (
                  draft.rulePills.map((pill) => (
                    <span key={pill} className="adm-pill-chip">
                      {pill}
                      <button
                        type="button"
                        onClick={() => removePill(pill)}
                        disabled={brLocked && /most kills wins/i.test(pill)}
                        aria-label={`Remove rule pill ${pill}`}
                      >
                        ×
                      </button>
                    </span>
                  ))
                )}
              </div>
              <div className="adm-inline-add">
                <input
                  className="field-input"
                  value={pillInput}
                  onChange={(event) => {
                    setPillInput(event.target.value);
                    setError('');
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      addPill();
                    }
                  }}
                  placeholder="Type a rule pill e.g. First to 6 wins"
                  aria-label="Add rule pill"
                  maxLength={40}
                />
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => addPill()}>
                  <Plus size={14} /> Add pill
                </button>
              </div>
              <div className="adm-pill-presets">
                <span className="field-label">QUICK-ADD PILLS</span>
                <div className="adm-toggle-row">
                  {PILL_PRESETS.filter(
                    (pill) =>
                      !draft.rulePills.includes(pill) && !(brLocked && !BR_SAFE_PILLS.has(pill)),
                  ).map((pill) => (
                    <button
                      key={pill}
                      type="button"
                      className="adm-toggle-chip"
                      onClick={() => addPill(pill)}
                    >
                      + {pill}
                    </button>
                  ))}
                </div>
              </div>
              <p className="adm-hint">
                Up to 8 pills per card (40 characters each). Use pills for win conditions (Most kills wins,
                First to 6 wins), modes (Battle Royale, Resurgence, Team Deathmatch), inning/quarter/half
                lengths, difficulty/defending rules and Park team sizes (1v1, 2v2, or 3v3).
              </p>
            </div>

            <div className="adm-field">
              <span>RESTRICTED TEAMS CHECKBOX OPTION</span>
              <div className="adm-toggle-row">
                <button
                  type="button"
                  className={`adm-toggle-chip on-emerald ${draft.supportsRestrictedTeams ? 'on' : ''}`}
                  aria-pressed={draft.supportsRestrictedTeams}
                  onClick={() => set({ supportsRestrictedTeams: !draft.supportsRestrictedTeams })}
                >
                  {draft.supportsRestrictedTeams
                    ? 'Option ON — Additional Rules can show Restricted Teams for this format'
                    : 'Option OFF — click to allow Restricted Teams on this format'}
                </button>
              </div>
              <p className="adm-hint">
                When ON and the game&apos;s Restricted Teams option is ON, selecting this format shows
                Additional Rules → Restricted Teams with the game&apos;s banned teams list (for example
                NBA 2K27 Play Now (Regular Teams): Oklahoma City Thunder and San Antonio Spurs). The
                banned teams list itself is edited per game in the Game Builder tab.
              </p>
            </div>

            <div className="adm-field">
              <span>TEAM SIZES — 1v1 UP TO 6v6</span>
              <div className="adm-toggle-row">
                {TEAM_OPTIONS.map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className={`adm-toggle-chip on-emerald ${sizes.includes(value) ? 'on' : ''}`}
                    aria-pressed={sizes.includes(value)}
                    onClick={() => toggleTeamSize(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <p className="adm-hint">
                Pick every team size this card allows (Solo / 1v1 up to 6v6). When a card allows more than
                one size, the Card Badge Pill prefix (e.g. 1V1 S&amp;D → 6V6 S&amp;D) follows the default
                team size.
              </p>
            </div>

            <div className="adm-field-row">
              <label className="adm-field">
                <span>DEFAULT TEAM SIZE</span>
                <select
                  className="field-input"
                  value={draft.teamSize}
                  onChange={(event) => chooseTeamSize(Number(event.target.value))}
                >
                  {sizes.map((value) => (
                    <option key={value} value={value}>
                      {TEAM_OPTIONS.find(([option]) => option === value)?.[1] ?? `${value}v${value}`}
                    </option>
                  ))}
                </select>
                <em className="adm-hint">
                  Badge pill follows this size: {formatBadgeFor(draft.badge, draft.teamSize, sizes) || 'FORMAT'}
                </em>
              </label>
              <label className="adm-field">
                <span>SCORING TYPE {brLocked ? '— LOCKED FOR BATTLE ROYALE' : ''}</span>
                <select
                  className="field-input"
                  value={brLocked ? 'kill-race' : draft.scoreType}
                  disabled={brLocked}
                  onChange={(event) => set({ scoreType: event.target.value as FormatScoreType })}
                >
                  <option value="kill-race">
                    {brLocked ? 'Kill Race — Most kills wins (locked)' : 'Kill Race (score = eliminations)'}
                  </option>
                  {!brLocked && <option value="direct">Direct Match (score = rounds / goals)</option>}
                </select>
                {brLocked && (
                  <em className="adm-hint">
                    Battle Royale H2H is strictly a Kill Race — highest kills wins.
                    Tournament brackets run 1v1 Solo or 2v2 Duo Kill-Race formats configured in Tournament Builder.
                  </em>
                )}
              </label>
            </div>

            <label className="adm-field">
              <span>DESCRIPTION</span>
              <input
                className="field-input"
                value={draft.description}
                onChange={(event) => set({ description: event.target.value })}
                placeholder="Short description shown in the lobby and match creator"
                maxLength={200}
              />
            </label>

            <div className="adm-field">
              <span>ALLOWED ENTRY FEE TIERS ($5–$500) *</span>
              <div className="adm-toggle-row">
                {PRESET_TIERS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={`adm-toggle-chip ${tiers.includes(value) ? 'on' : ''}`}
                    aria-pressed={tiers.includes(value)}
                    onClick={() => toggleTier(value)}
                  >
                    ${value}
                  </button>
                ))}
              </div>
              <div className="adm-inline-add">
                <input
                  className="field-input"
                  inputMode="numeric"
                  value={customTier}
                  onChange={(event) => setCustomTier(event.target.value.replace(/[^0-9]/g, ''))}
                  placeholder="Custom tier $ (5–500)"
                  aria-label="Custom entry fee tier"
                />
                <button type="button" className="btn btn-ghost btn-sm" onClick={addCustomTier}>
                  <Plus size={14} /> Add tier
                </button>
              </div>
              <div className="adm-tier-chips">
                {tiers.length === 0 ? (
                  <span className="adm-inline-error">No tiers selected — add at least one.</span>
                ) : (
                  tiers.map((value) => (
                    <span key={value} className="adm-tier-chip active">
                      {money(value)}
                      <button
                        type="button"
                        onClick={() => toggleTier(value)}
                        aria-label={`Remove ${money(value)} tier`}
                      >
                        ×
                      </button>
                    </span>
                  ))
                )}
              </div>
              <p className="adm-hint">
                Players can only lock these entry amounts in the match creator for this format (max 6 tiers).
              </p>
            </div>

            <div className="adm-field">
              <span>TIMERS (MINUTES) *</span>
              <div className="adm-triple">
                <label className="adm-field">
                  <span>MATCH COMPLETION</span>
                  <input
                    className="field-input"
                    type="number"
                    min={5}
                    max={480}
                    value={draft.matchTimerMins}
                    onChange={(event) => set({ matchTimerMins: Number(event.target.value) })}
                  />
                  <em>{timerHint(draft.matchTimerMins)}</em>
                </label>
                <label className="adm-field">
                  <span>SCORE CONFIRMATION</span>
                  <input
                    className="field-input"
                    type="number"
                    min={1}
                    max={180}
                    value={draft.confirmTimerMins}
                    onChange={(event) => set({ confirmTimerMins: Number(event.target.value) })}
                  />
                  <em>default 30 min</em>
                </label>
                <label className="adm-field">
                  <span>DISPUTE WINDOW</span>
                  <input
                    className="field-input"
                    type="number"
                    min={1}
                    max={180}
                    value={draft.disputeWindowMins}
                    onChange={(event) => set({ disputeWindowMins: Number(event.target.value) })}
                  />
                  <em>default 10 min</em>
                </label>
              </div>
              <button
                type="button"
                className="adm-link-btn"
                onClick={() => set({ matchTimerMins: 120, confirmTimerMins: 30, disputeWindowMins: 10 })}
              >
                Reset timers to defaults (2 hrs / 30 min / 10 min)
              </button>
            </div>

            <label className="adm-field">
              <span>OFFICIAL TIEBREAKER (USED AUTOMATICALLY) *</span>
              <select
                className="field-input"
                value={draft.defaultTiebreaker}
                onChange={(event) => {
                  const next = event.target.value as Tiebreaker;
                  set({ defaultTiebreaker: next, tiebreakers: [next] });
                }}
              >
                {ALL_TIEBREAKERS.map((tiebreaker) => (
                  <option key={tiebreaker} value={tiebreaker}>
                    {tiebreaker}
                  </option>
                ))}
              </select>
              <em>
                Pulled automatically into every match on this format (H2H Match Setup, open challenges and the
                Live Match Room). Players cannot pick or change it.
              </em>
            </label>

            <label className="adm-field">
              <span>PARTY-UP INSTRUCTIONS *</span>
              <textarea
                className="field-input adm-textarea"
                rows={3}
                value={draft.partyUpInstructions}
                onChange={(event) => set({ partyUpInstructions: event.target.value })}
                placeholder="Tell both players how to party up, which lobby settings to use and who hosts…"
              />
            </label>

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
                    ? 'Active — shown in lobby & match creator'
                    : 'Hidden — click to show in lobby & match creator'}
                </button>
              </div>
            </div>
          </div>

          <aside className="adm-editor-preview">
            <span className="field-label">LIVE FORMAT CARD PREVIEW</span>
            <div className="adm-format-preview">
              <span className="adm-config-game">{gameName}</span>
              {draft.badge && <span className="adm-badge-pill">{formatBadgeFor(draft.badge, draft.teamSize, sizes)}</span>}
              <h3>{draft.name || 'New Format Card'}</h3>
              <p>{draft.description || 'Format description appears here.'}</p>
              {draft.rulePills.length > 0 && (
                <div className="adm-format-pills">
                  {draft.rulePills.map((pill) => (
                    <span key={pill} className="adm-rule-pill">{pill}</span>
                  ))}
                </div>
              )}
              {draft.supportsRestrictedTeams && (
                <div className="adm-format-pills">
                  <span className="adm-rule-pill restricted">
                    <ShieldAlert size={11} /> Restricted Teams option
                  </span>
                </div>
              )}
              <div className="adm-tag-row">
                <span className="adm-mini-tag">{teamLabel(draft.teamSize)}</span>
                {sizes.length > 1 && <span className="adm-mini-tag">Team sizes {teamSizesLabel(sizes)}</span>}
                <span className="adm-mini-tag">
                  {draft.scoreType === 'kill-race' ? 'Kill Race' : 'Direct Match'}
                </span>
                <span className="adm-mini-tag">{draft.isActive ? 'ACTIVE' : 'HIDDEN'}</span>
              </div>
              <ul className="adm-editor-facts">
                <li>
                  <span>Match timer</span>
                  <strong>{timerHint(draft.matchTimerMins)}</strong>
                </li>
                <li>
                  <span>Confirmation</span>
                  <strong>{draft.confirmTimerMins} min</strong>
                </li>
                <li>
                  <span>Dispute window</span>
                  <strong>{draft.disputeWindowMins} min</strong>
                </li>
                <li>
                  <span>Official tiebreaker</span>
                  <strong>{draft.defaultTiebreaker}</strong>
                </li>
                <li>
                  <span>Entry tiers</span>
                  <strong>{tiers.length ? tiers.map((value) => money(value)).join(' · ') : 'None'}</strong>
                </li>
              </ul>
              <p className="adm-config-quote">
                “{draft.partyUpInstructions || 'Party-up instructions appear here.'}”
              </p>
            </div>
          </aside>
        </div>

        <label className="adm-field">
          <span>AUDIT REASON *</span>
          <input
            className="field-input"
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
              setError('');
            }}
            placeholder="Why are you adding or changing this format? (written to the audit log)"
          />
        </label>
        {error && (
          <p className="adm-error" role="alert">
            <AlertTriangle size={14} /> {error}
          </p>
        )}
        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={save}>
            <Save size={15} /> {isNew ? 'Add Format to Game' : 'Save Format Changes'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
