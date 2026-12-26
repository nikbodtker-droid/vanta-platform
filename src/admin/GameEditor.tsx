import { useState } from 'react';
import { AlertTriangle, Plus, Save } from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { AccountKey, GameConfig, PlatformId } from '../types';
import { ACCOUNT_META } from '../data/games';
import { MODERATE_RISK_LABEL, NON_AFFILIATION_DISCLAIMER } from '../data/gameCatalog';
import { ACCOUNT_OPTIONS, PLATFORM_OPTIONS, gameArt, slugify } from '../lib/platform';
import { Modal, ModalClose } from '../components/ui';

export function blankGame(): GameConfig {
  return {
    id: '',
    name: '',
    shortName: '',
    slug: '',
    genre: 'Battle Royale',
    icon: '',
    accent: '#00f0ff',
    art: '',
    platforms: ['PC', 'Xbox', 'Crossplay'],
    gamertagType: 'epic',
    twitchCategoryId: '',
    status: 'active',
    queueBase: 250,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    category: 'Custom',
    riskTier: 1,
    disclaimer: '',
    createdAt: 0,
    updatedAt: 0,
  };
}

/** Owner-only game configurator form. Updates lobby, match creator and scoring live. */
export function GameEditor({
  initial,
  isNew,
  onClose,
}: {
  initial: GameConfig;
  isNew: boolean;
  onClose: () => void;
}) {
  const { upsertGame } = useApp();
  const [draft, setDraft] = useState<GameConfig>({
    ...initial,
    platforms: [...initial.platforms],
    restrictedTeams: [...(initial.restrictedTeams ?? [])],
    restrictedTeamsEnabled: Boolean(initial.restrictedTeamsEnabled),
  });
  const [teamInput, setTeamInput] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');

  const set = (patch: Partial<GameConfig>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setError('');
  };

  const togglePlatform = (platform: PlatformId) => {
    setDraft((prev) => ({
      ...prev,
      platforms: prev.platforms.includes(platform)
        ? prev.platforms.filter((item) => item !== platform)
        : [...prev.platforms, platform],
    }));
    setError('');
  };

  const addRestrictedTeam = () => {
    const value = teamInput.trim();
    if (!value) return;
    if (value.length > 40) {
      setError('Restricted team names must be 40 characters or fewer.');
      return;
    }
    if (draft.restrictedTeams.some((team) => team.toLowerCase() === value.toLowerCase())) {
      setError('That team is already on the Restricted Teams list.');
      return;
    }
    if (draft.restrictedTeams.length >= 20) {
      setError('Keep up to 20 restricted teams per game.');
      return;
    }
    setDraft((prev) => ({ ...prev, restrictedTeams: [...prev.restrictedTeams, value] }));
    setTeamInput('');
    setError('');
  };

  const removeRestrictedTeam = (team: string) => {
    setDraft((prev) => ({
      ...prev,
      restrictedTeams: prev.restrictedTeams.filter((item) => item !== team),
    }));
    setError('');
  };

  const accentValid = /^#[0-9a-fA-F]{6}$/.test(draft.accent);

  const save = () => {
    setError('');
    const result = upsertGame(
      {
        ...draft,
        name: draft.name.trim(),
        shortName: draft.shortName.trim() || draft.name.trim(),
        slug: draft.slug.trim() || draft.name.trim(),
        updatedAt: Date.now(),
      },
      reason,
    );
    if (!result.ok) {
      setError(result.error ?? 'Could not save the game.');
      return;
    }
    onClose();
  };

  return (
    <Modal open onClose={onClose} size="lg" labelledBy="adm-game-editor-title" className="adm-editor-modal">
      <div className="adm-editor">
        <ModalClose onClose={onClose} />
        <header className="adm-editor-head">
          <span className="eyebrow">
            {isNew
              ? 'OWNER GAME & H2H FORMAT BUILDER // GAME // NEW TITLE'
              : 'OWNER GAME & H2H FORMAT BUILDER // GAME // EDIT'}
          </span>
          <h2 id="adm-game-editor-title">{isNew ? 'Add New Game' : `Edit ${initial.name}`}</h2>
          <p>
            Configure the title, supported platforms, required gamertag, tournament engine, the Restricted Teams
            banned list and whether the Restricted Teams checkbox option is available for its sports formats.
            Saving updates the Tournaments lobby, Tournament Creator, H2H Match Setup, open challenge cards and
            the Live Match Room instantly.
          </p>
        </header>

        <div className="adm-editor-grid">
          <div className="adm-editor-fields">
            <label className="adm-field">
              <span>GAME TITLE *</span>
              <input
                className="field-input"
                value={draft.name}
                onChange={(event) => set({ name: event.target.value })}
                placeholder="e.g. Rocket League"
                maxLength={48}
              />
            </label>
            <div className="adm-field-row">
              <label className="adm-field">
                <span>SHORT NAME *</span>
                <input
                  className="field-input"
                  value={draft.shortName}
                  onChange={(event) => set({ shortName: event.target.value })}
                  placeholder="Rocket League"
                  maxLength={20}
                />
              </label>
              <label className="adm-field">
                <span>GENRE</span>
                <input
                  className="field-input"
                  value={draft.genre}
                  onChange={(event) => set({ genre: event.target.value })}
                  placeholder="Sports"
                  maxLength={24}
                />
              </label>
            </div>
            <div className="adm-field-row">
              <label className="adm-field">
                <span>SLUG</span>
                <input
                  className="field-input"
                  value={draft.slug}
                  onChange={(event) => set({ slug: event.target.value })}
                  placeholder="auto from title"
                />
              </label>
              <label className="adm-field">
                <span>ICON / SHORT CODE</span>
                <input
                  className="field-input"
                  value={draft.icon}
                  onChange={(event) => set({ icon: event.target.value.slice(0, 4) })}
                  placeholder="RL"
                  maxLength={4}
                />
              </label>
            </div>

            <div className="adm-field-row">
              <label className="adm-field">
                <span>ACCENT COLOR</span>
                <div className="adm-color-row">
                  <input
                    type="color"
                    value={accentValid ? draft.accent : '#00f0ff'}
                    onChange={(event) => set({ accent: event.target.value })}
                    aria-label="Accent color picker"
                  />
                  <input
                    className="field-input"
                    value={draft.accent}
                    onChange={(event) => set({ accent: event.target.value })}
                    placeholder="#00f0ff"
                    maxLength={7}
                  />
                  <span
                    className="adm-color-dot"
                    style={{ background: accentValid ? draft.accent : 'transparent' }}
                    aria-hidden="true"
                  />
                </div>
              </label>
              <label className="adm-field">
                <span>TWITCH CATEGORY ID</span>
                <input
                  className="field-input"
                  inputMode="numeric"
                  value={draft.twitchCategoryId}
                  onChange={(event) => set({ twitchCategoryId: event.target.value.replace(/[^0-9]/g, '') })}
                  placeholder="e.g. 509658"
                />
              </label>
            </div>

            <label className="adm-field">
              <span>COVER BANNER URL (OPTIONAL)</span>
              <input
                className="field-input"
                value={draft.art}
                onChange={(event) => set({ art: event.target.value })}
                placeholder="https://…/banner.jpg — leave empty for a generated cover"
              />
            </label>

            <div className="adm-field">
              <span>SUPPORTED PLATFORMS *</span>
              <div className="adm-toggle-row">
                {PLATFORM_OPTIONS.map((platform) => {
                  const on = draft.platforms.includes(platform);
                  return (
                    <button
                      key={platform}
                      type="button"
                      className={`adm-toggle-chip ${on ? 'on' : ''}`}
                      aria-pressed={on}
                      onClick={() => togglePlatform(platform)}
                    >
                      {platform}
                    </button>
                  );
                })}
              </div>
            </div>

            <label className="adm-field">
              <span>REQUIRED GAMERTAG TYPE *</span>
              <select
                className="field-input"
                value={draft.gamertagType}
                onChange={(event) => set({ gamertagType: event.target.value as AccountKey })}
              >
                {ACCOUNT_OPTIONS.map((key) => (
                  <option key={key} value={key}>
                    {ACCOUNT_META[key].label}
                  </option>
                ))}
              </select>
            </label>

            <div className="adm-field">
              <span>RESTRICTED TEAMS — BANNED TEAMS LIST &amp; CHECKBOX OPTION</span>
              <div className="adm-toggle-row">
                <button
                  type="button"
                  className={`adm-toggle-chip on-emerald ${draft.restrictedTeamsEnabled ? 'on' : ''}`}
                  aria-pressed={draft.restrictedTeamsEnabled}
                  onClick={() => set({ restrictedTeamsEnabled: !draft.restrictedTeamsEnabled })}
                >
                  {draft.restrictedTeamsEnabled
                    ? 'Option ON — Restricted Teams checkbox available for formats that support it'
                    : 'Option OFF — click to make Restricted Teams available on this title'}
                </button>
              </div>
              <div className="adm-team-chips">
                {draft.restrictedTeams.length === 0 ? (
                  <span className="adm-inline-error">No restricted teams yet — add banned teams below.</span>
                ) : (
                  draft.restrictedTeams.map((team) => (
                    <span key={team} className="adm-team-chip">
                      {team}
                      <button
                        type="button"
                        onClick={() => removeRestrictedTeam(team)}
                        aria-label={`Remove restricted team ${team}`}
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
                  value={teamInput}
                  onChange={(event) => {
                    setTeamInput(event.target.value);
                    setError('');
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      addRestrictedTeam();
                    }
                  }}
                  placeholder="e.g. Oklahoma City Thunder"
                  aria-label="Add restricted team"
                  maxLength={40}
                />
                <button type="button" className="btn btn-ghost btn-sm" onClick={addRestrictedTeam}>
                  <Plus size={14} /> Add team
                </button>
              </div>
              <p className="adm-hint">
                When ON (and the format supports it), selecting a sports format such as NBA 2K27
                Play Now (Regular Teams) shows Additional Rules → Restricted Teams with this banned list (for example
                Oklahoma City Thunder and San Antonio Spurs). A Restricted Teams rule badge appears on the
                Open Challenge card and inside the Live Match Room. Add or remove teams here anytime as
                rosters update — up to 20 teams, 40 characters each.
              </p>
            </div>

            <div className="adm-field">
              <span>RISK TIER &amp; NON-AFFILIATION DISCLAIMER</span>
              <div className="adm-toggle-row">
                <button
                  type="button"
                  className={`adm-toggle-chip ${draft.riskTier !== 2 ? 'on' : ''}`}
                  aria-pressed={draft.riskTier !== 2}
                  onClick={() => set({ riskTier: 1, disclaimer: '' })}
                >
                  Standard-Risk (Tier 1)
                </button>
                <button
                  type="button"
                  className={`adm-toggle-chip on-amber ${draft.riskTier === 2 ? 'on' : ''}`}
                  aria-pressed={draft.riskTier === 2}
                  onClick={() =>
                    set({
                      riskTier: 2,
                      disclaimer: draft.disclaimer?.trim() ? draft.disclaimer : NON_AFFILIATION_DISCLAIMER,
                    })
                  }
                >
                  {MODERATE_RISK_LABEL} — show disclaimer
                </button>
              </div>
              {draft.riskTier === 2 && (
                <input
                  className="field-input"
                  value={draft.disclaimer ?? ''}
                  onChange={(event) => set({ disclaimer: event.target.value })}
                  placeholder={NON_AFFILIATION_DISCLAIMER}
                  aria-label="Non-affiliation disclaimer"
                  maxLength={240}
                />
              )}
              <p className="adm-hint">
                Moderate-Risk (Tier 2) titles show the standard non-affiliation disclaimer on H2H Match
                Setup, game selection, open challenge cards and inside the Live Match Room.
              </p>
            </div>

            <div className="adm-field">
              <span>ACTIVE / MAINTENANCE</span>
              <div className="adm-toggle-row">
                <button
                  type="button"
                  className={`adm-toggle-chip on-emerald ${draft.status === 'active' ? 'on' : ''}`}
                  aria-pressed={draft.status === 'active'}
                  onClick={() => set({ status: 'active' })}
                >
                  Active — live in lobby
                </button>
                <button
                  type="button"
                  className={`adm-toggle-chip on-amber ${draft.status === 'maintenance' ? 'on' : ''}`}
                  aria-pressed={draft.status === 'maintenance'}
                  onClick={() => set({ status: 'maintenance' })}
                >
                  Maintenance — hidden from players
                </button>
              </div>
            </div>
          </div>

          <aside className="adm-editor-preview">
            <span className="field-label">LIVE COVER PREVIEW</span>
            <div className="adm-cover-preview">
              <img
                src={gameArt({
                  art: draft.art,
                  shortName: draft.shortName || draft.name || 'New Game',
                  name: draft.name || 'New Game',
                  accent: accentValid ? draft.accent : '#00f0ff',
                })}
                alt="Game cover preview"
              />
              <div className="adm-cover-badge">
                <i style={{ background: accentValid ? draft.accent : '#00f0ff' }} />
                {draft.name || 'New Game Title'}
              </div>
            </div>
            <ul className="adm-editor-facts">
              <li>
                <span>Slug</span>
                <strong>{slugify(draft.slug || draft.name || 'new-game')}</strong>
              </li>
              <li>
                <span>Platforms</span>
                <strong>{draft.platforms.length ? draft.platforms.join(', ') : 'None selected'}</strong>
              </li>
              <li>
                <span>Gamertag</span>
                <strong>{ACCOUNT_META[draft.gamertagType]?.label}</strong>
              </li>
              <li>
                <span>Tournaments</span>
                <strong>Win-and-Advance Single-Elimination brackets only</strong>
              </li>
              <li>
                <span>Twitch category</span>
                <strong>{draft.twitchCategoryId || 'Not set'}</strong>
              </li>
              <li>
                <span>Restricted Teams</span>
                <strong>
                  {draft.restrictedTeamsEnabled
                    ? draft.restrictedTeams.length
                      ? `Option ON · ${draft.restrictedTeams.length} banned: ${draft.restrictedTeams.join(', ')}`
                      : 'Option ON · no teams listed yet'
                    : 'Option OFF'}
                </strong>
              </li>
              <li>
                <span>Risk tier</span>
                <strong>
                  {draft.riskTier === 2
                    ? `${MODERATE_RISK_LABEL} · disclaimer ON`
                    : 'Standard-Risk (Tier 1)'}
                </strong>
              </li>
              <li>
                <span>Status</span>
                <strong>{draft.status === 'active' ? 'Active' : 'Maintenance'}</strong>
              </li>
            </ul>
            <p className="adm-hint">
              A new title needs at least one H2H format. Every tournament runs as a Win-and-Advance Single-Elimination
              bracket: 1v1 Solo and 2v2 Duo Kill-Race brackets for Call of Duty: Warzone, Fortnite and Battlefield 6: Redsec, and 1v1
              brackets for all other titles. Missing values fall back to safe defaults.
            </p>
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
            placeholder="Why are you adding or changing this game? (written to the audit log)"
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
            <Save size={15} /> {isNew ? 'Add Game to Platform' : 'Save Game Changes'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
