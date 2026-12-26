import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BookOpen,
  Crown,
  FileText,
  History,
  Plus,
  RotateCcw,
  Save,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { RulebookSection } from '../types';
import { relativeTime } from '../lib/format';
import {
  RULEBOOK_SECTION_PRESETS,
  cloneRulebookSections,
  defaultTemplateSections,
  normalizeRulebookSections,
  rulebookScopeId,
  rulebookSectionDraft,
  validateRulebookSections,
} from '../lib/rulebooks';
import { Panel, ReasonDialog, StatusPill } from './AdminUi';

type EditorTab = 'game' | 'template';

const ADD_OPTIONS = [...RULEBOOK_SECTION_PRESETS, 'Overview'];

function contentSignature(sections: RulebookSection[]): string {
  return JSON.stringify(
    sections.map((section) => [
      String(section.title ?? '').trim().replace(/\s+/g, ' '),
      String(section.content ?? '').replace(/\r\n/g, '\n').trim(),
    ]),
  );
}

function formatTimestamp(value: number | null | undefined): string {
  return value ? relativeTime(value) : 'not yet';
}

/** Reusable structured-section editor (title, body, reorder, delete, add). */
function SectionEditorList({
  sections,
  onChange,
  idPrefix,
  disabled = false,
}: {
  sections: RulebookSection[];
  onChange: (next: RulebookSection[]) => void;
  idPrefix: string;
  disabled?: boolean;
}) {
  const [preset, setPreset] = useState(ADD_OPTIONS[0]);
  const [customTitle, setCustomTitle] = useState('');
  const [addError, setAddError] = useState<string | null>(null);

  const updateSection = (index: number, patch: Partial<RulebookSection>) => {
    onChange(sections.map((section, i) => (i === index ? { ...section, ...patch } : section)));
  };

  const moveSection = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= sections.length) return;
    const next = [...sections];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  };

  const removeSection = (index: number) => {
    if (sections.length <= 1) return;
    onChange(sections.filter((_, i) => i !== index));
  };

  const addSection = () => {
    const title = preset === '__custom__' ? customTitle.trim().replace(/\s+/g, ' ') : preset;
    if (preset === '__custom__' && !title) {
      setAddError('Enter a title for the custom section.');
      return;
    }
    if (title.length > 80) {
      setAddError('Section titles must be 80 characters or fewer.');
      return;
    }
    if (sections.some((section) => section.title.trim().toLowerCase() === title.toLowerCase())) {
      setAddError(`"${title}" is already in this rulebook. Edit that section or pick another title.`);
      return;
    }
    if (sections.length >= 30) {
      setAddError('Keep up to 30 sections per rulebook.');
      return;
    }
    onChange([...sections, rulebookSectionDraft(title)]);
    setAddError(null);
    setCustomTitle('');
    if (preset === '__custom__') setPreset(ADD_OPTIONS[0]);
  };

  return (
    <div className="mrules-layout">
      <p className="mrules-help">
        Formatting: leave a blank line between paragraphs, start bullets with <code>- </code>,
        indent sub-bullets with two spaces, wrap words in <code>**bold**</code> or{' '}
        <code>*italic*</code>. Everything renders as safe text in the Game Rules panel.
      </p>

      {sections.map((section, index) => (
        <div key={section.id} className="mrules-section-card">
          <div className="mrules-section-head">
            <span className="mrules-num">{String(index + 1).padStart(2, '0')}</span>
            <input
              className="field-input"
              type="text"
              value={section.title}
              maxLength={80}
              placeholder="Section title"
              aria-label={`Section ${index + 1} title`}
              id={`${idPrefix}-title-${index}`}
              disabled={disabled}
              onChange={(event) => updateSection(index, { title: event.target.value })}
            />
            <button
              type="button"
              className="adm-icon-btn"
              title="Move section up"
              aria-label={`Move ${section.title || `section ${index + 1}`} up`}
              disabled={disabled || index === 0}
              onClick={() => moveSection(index, -1)}
            >
              <ArrowUp size={14} />
            </button>
            <button
              type="button"
              className="adm-icon-btn"
              title="Move section down"
              aria-label={`Move ${section.title || `section ${index + 1}`} down`}
              disabled={disabled || index === sections.length - 1}
              onClick={() => moveSection(index, 1)}
            >
              <ArrowDown size={14} />
            </button>
            <button
              type="button"
              className="adm-icon-btn danger"
              title={
                sections.length <= 1
                  ? 'Keep at least one rule section'
                  : `Delete ${section.title || `section ${index + 1}`}`
              }
              aria-label={`Delete ${section.title || `section ${index + 1}`}`}
              disabled={disabled || sections.length <= 1}
              onClick={() => removeSection(index)}
            >
              <Trash2 size={14} />
            </button>
          </div>
          <textarea
            className="field-input"
            value={section.content}
            rows={section.content.length > 320 ? 6 : 3}
            placeholder="Write the exact rule text players will read in the Match Room…"
            aria-label={`Section ${index + 1} rule text`}
            id={`${idPrefix}-content-${index}`}
            disabled={disabled}
            onChange={(event) => updateSection(index, { content: event.target.value })}
          />
        </div>
      ))}

      <div className="mrules-add-row">
        <select
          className="field-input"
          aria-label={`Add a section to ${idPrefix}`}
          value={preset}
          disabled={disabled}
          onChange={(event) => {
            setPreset(event.target.value);
            setAddError(null);
          }}
        >
          {ADD_OPTIONS.map((title) => (
            <option key={title} value={title}>
              {title}
            </option>
          ))}
          <option value="__custom__">Custom section title…</option>
        </select>
        {preset === '__custom__' && (
          <input
            className="field-input"
            type="text"
            value={customTitle}
            maxLength={80}
            placeholder="Custom section title"
            aria-label="Custom section title"
            disabled={disabled}
            onChange={(event) => {
              setCustomTitle(event.target.value);
              setAddError(null);
            }}
          />
        )}
        <button type="button" className="btn btn-ghost btn-sm" onClick={addSection} disabled={disabled}>
          <Plus size={14} /> Add Section
        </button>
      </div>
      {addError && (
        <p className="mr-error" role="alert">
          <AlertTriangle size={14} /> {addError}
        </p>
      )}
    </div>
  );
}

/**
 * Owner-only "Master Game Rulebooks" editor. Every publish, template change
 * and delete writes a `rulebook.*` entry to staff_audit_logs with a reason and
 * before/after snapshot, and updates Live Match Rooms immediately.
 */
export function MasterRulebooksPanel() {
  const {
    db,
    viewRole,
    publishGameRulebook,
    deleteGameRulebook,
    saveRulebookTemplate,
  } = useApp();
  const [tab, setTab] = useState<EditorTab>('game');
  const [gameId, setGameId] = useState(() => db.games.find((game) => game.id === 'warzone')?.id ?? db.games[0]?.id ?? '');
  const [formatScope, setFormatScope] = useState<string>('all');

  const game = db.games.find((item) => item.id === gameId) ?? db.games[0];
  const resolvedGameId = game?.id ?? gameId;
  const formats = useMemo(
    () => db.h2hFormats.filter((format) => format.gameId === resolvedGameId),
    [db.h2hFormats, resolvedGameId],
  );

  useEffect(() => {
    if (formatScope !== 'all' && !formats.some((format) => format.name === formatScope)) {
      setFormatScope('all');
    }
  }, [formats, formatScope]);

  const formatName = formatScope === 'all' ? null : formatScope;
  const scopeId = rulebookScopeId(resolvedGameId, formatName);
  const existing = db.gameRulebooks.find((book) => book.id === scopeId) ?? null;
  const gameMaster = db.gameRulebooks.find(
    (book) => book.gameId === resolvedGameId && book.formatName === null,
  ) ?? null;

  const bookBaseline = useMemo(() => {
    if (existing) return cloneRulebookSections(existing.sections);
    if (formatName && gameMaster) return cloneRulebookSections(gameMaster.sections, true);
    return cloneRulebookSections(db.rulebookTemplate.sections, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existing?.id, existing?.version, formatName, gameMaster?.id, gameMaster?.version, db.rulebookTemplate?.version]);

  const [bookDraft, setBookDraft] = useState<RulebookSection[]>(() => cloneRulebookSections(bookBaseline));
  const [templateDraft, setTemplateDraft] = useState<RulebookSection[]>(() =>
    cloneRulebookSections(db.rulebookTemplate.sections),
  );
  const [bookError, setBookError] = useState<string | null>(null);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'publish' | 'delete' | 'template' | null>(null);

  // Reload the game/format draft whenever the selected scope or published data changes.
  useEffect(() => {
    setBookDraft(cloneRulebookSections(bookBaseline));
    setBookError(null);
  }, [bookBaseline]);

  useEffect(() => {
    setTemplateDraft(cloneRulebookSections(db.rulebookTemplate.sections));
    setTemplateError(null);
  }, [db.rulebookTemplate]);

  const bookDirty = useMemo(
    () => contentSignature(bookDraft) !== contentSignature(bookBaseline),
    [bookDraft, bookBaseline],
  );
  const templateDirty = useMemo(
    () => contentSignature(templateDraft) !== contentSignature(db.rulebookTemplate.sections),
    [templateDraft, db.rulebookTemplate.sections],
  );

  const fallbackLabel =
    formatName && gameMaster
      ? `the ${game?.shortName ?? game?.name ?? 'game'} master rulebook (all formats)`
      : 'the Master Default Rulebook Template';

  const templatesInUse = useMemo(() => {
    const formatOverrides = db.gameRulebooks
      .filter((book) => book.formatName !== null)
      .map((book) => `${book.gameId}::${book.formatName}`);
    const fallbackGames = db.games.filter(
      (item) => !db.gameRulebooks.some((book) => book.gameId === item.id && book.formatName === null),
    );
    const coveredByOverrides = db.h2hFormats.filter((format) => {
      const formatCount = db.h2hFormats.filter((f) => f.gameId === format.gameId).length;
      const overridesForGame = formatOverrides.filter((key) => key.startsWith(`${format.gameId}::`)).length;
      return !db.gameRulebooks.some((book) => book.gameId === format.gameId && book.formatName === null) &&
        formatCount > 0 &&
        overridesForGame >= formatCount;
    });
    return {
      fallbackGames: fallbackGames.filter(
        (item) => !coveredByOverrides.some((format) => format.gameId === item.id),
      ),
      formatOverrides: formatOverrides.length,
    };
  }, [db.games, db.gameRulebooks, db.h2hFormats]);

  const rulebookAudit = useMemo(
    () => db.auditLogs.filter((entry) => entry.actionType.startsWith('rulebook.')).slice(0, 6),
    [db.auditLogs],
  );

  if (viewRole !== 'owner') {
    return (
      <Panel eyebrow="MASTER GAME RULEBOOKS" title="Owner access required">
        <p className="adm-hint">
          Only the platform Owner can view, edit, publish or delete Master Game Rulebooks. Switch
          to Owner in the Demo View Switcher.
        </p>
      </Panel>
    );
  }

  const requestPublish = () => {
    const normalized = normalizeRulebookSections(bookDraft);
    const error = validateRulebookSections(normalized);
    if (error) {
      setBookError(error);
      return;
    }
    setBookError(null);
    setDialog('publish');
  };

  const requestTemplateSave = () => {
    const normalized = normalizeRulebookSections(templateDraft);
    const error = validateRulebookSections(normalized);
    if (error) {
      setTemplateError(error);
      return;
    }
    setTemplateError(null);
    setDialog('template');
  };

  const scopeTitle = game
    ? formatName
      ? `${game.name} · ${formatName}`
      : `${game.name} · All Formats`
    : 'Game rulebook';

  const applyMasterTemplate = () => {
    setBookDraft(cloneRulebookSections(db.rulebookTemplate.sections, true));
    setBookError(null);
  };

  const applyGameMaster = () => {
    if (!gameMaster) return;
    setBookDraft(cloneRulebookSections(gameMaster.sections, true));
    setBookError(null);
  };

  return (
    <div className="mrules-panel">
      <Panel
        eyebrow="OWNER ONLY // MASTER GAME RULEBOOKS"
        title="Master Game Rulebooks"
        subtitle="Edit the exact rules, tiebreaker and disconnect policy players read inside every Live Match Room, Match Setup screen and Accept screen. Publish per game or per format, or update the Master Default Rulebook Template that covers games without a custom rulebook. Every edit is logged to staff_audit_logs with your reason and a before/after snapshot."
        actions={
          <span className="adm-pill status-pill emerald">
            <span className="status-dot" /> OWNER CONTROLLED
          </span>
        }
      >
        <div className="mrules-tabs" role="tablist" aria-label="Master rulebook editors">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'game'}
            className={`adm-chip ${tab === 'game' ? 'active' : ''}`}
            onClick={() => setTab('game')}
          >
            <BookOpen size={14} /> Game Rulebooks
            <em>{db.gameRulebooks.length}</em>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'template'}
            className={`adm-chip ${tab === 'template' ? 'active' : ''}`}
            onClick={() => setTab('template')}
          >
            <FileText size={14} /> Master Default Template
            <em>v{db.rulebookTemplate.version}</em>
          </button>
        </div>

        {tab === 'game' && (
          <>
            <div className="mrules-scope-bar">
              <label className="adm-field">
                <span>GAME</span>
                <select
                  className="field-input"
                  value={resolvedGameId}
                  aria-label="Game"
                  disabled={bookDirty}
                  title={bookDirty ? 'Discard unsaved changes before switching game' : 'Game'}
                  onChange={(event) => {
                    setGameId(event.target.value);
                    setFormatScope('all');
                    setBookError(null);
                  }}
                >
                  {db.games.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="adm-field">
                <span>RULEBOOK SCOPE</span>
                <select
                  className="field-input"
                  value={formatScope}
                  aria-label="Rulebook scope"
                  disabled={bookDirty}
                  title={bookDirty ? 'Discard unsaved changes before switching scope' : 'Rulebook scope'}
                  onChange={(event) => {
                    setFormatScope(event.target.value);
                    setBookError(null);
                  }}
                >
                  <option value="all">All Formats — Game Master Rulebook</option>
                  {formats.map((format) => (
                    <option key={format.id} value={format.name}>
                      {format.name} — Format Override
                    </option>
                  ))}
                </select>
              </label>
              {bookDirty && (
                <span className="mrules-help" role="status">
                  Unsaved changes — use Discard Changes below before switching game or scope.
                </span>
              )}
            </div>

            <div className="mrules-status" style={{ marginTop: 12 }}>
              {existing ? (
                <>
                  <StatusPill tone="emerald">PUBLISHED · v{existing.version}</StatusPill>
                  <span>
                    Live in every {game?.name ?? 'game'} Match Room for{' '}
                    {formatName ? `“${formatName}”` : 'all formats'} · published{' '}
                    {formatTimestamp(existing.publishedAt)}
                    {existing.publishedBy ? ` by ${existing.publishedBy}` : ''}.
                  </span>
                </>
              ) : (
                <>
                  <StatusPill tone="amber">NOT PUBLISHED · USING FALLBACK</StatusPill>
                  <span>
                    {formatName
                      ? `“${formatName}” currently shows ${fallbackLabel}. Publish to create a format-specific override.`
                      : `${game?.name ?? 'This game'} currently shows the Master Default Rulebook Template. Publish to create its game master rulebook.`}
                  </span>
                </>
              )}
            </div>

            <p className="mrules-help" style={{ marginTop: 8 }}>
              Resolution order in live Match Rooms: <strong>Format override → Game master rulebook → Master Default
              Template</strong>. Publishing increments the version and updates the live rules in every Match Room
              immediately — no player click is needed. {formatName ? 'Format override edits never change the game master.' : 'Game master edits apply to every format that has no format override.'}
            </p>

            <SectionEditorList
              sections={bookDraft}
              onChange={(next) => {
                setBookDraft(next);
                setBookError(null);
              }}
              idPrefix={`rulebook-${scopeId}`}
            />

            {(bookError || validateRulebookSections(normalizeRulebookSections(bookDraft))) && (
              <p className="mr-error" role="alert">
                <AlertTriangle size={14} />{' '}
                {bookError ?? validateRulebookSections(normalizeRulebookSections(bookDraft))}
              </p>
            )}

            <div className="mrules-toolbar" style={{ marginTop: 12 }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={applyMasterTemplate}
                title="Copy the Master Default Rulebook Template into this draft"
              >
                <FileText size={14} /> Apply Master Template
              </button>
              {formatName && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={applyGameMaster}
                  disabled={!gameMaster}
                  title={
                    gameMaster
                      ? 'Copy this game’s all-formats rulebook into this format override draft'
                      : 'This game has no published game master rulebook yet'
                  }
                >
                  <BookOpen size={14} /> Apply Game Master
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setBookDraft(cloneRulebookSections(bookBaseline));
                  setBookError(null);
                }}
                disabled={!bookDirty}
              >
                <RotateCcw size={14} /> Discard Changes
              </button>
            </div>

            <div className="mr-save glass-panel" style={{ marginTop: 12 }}>
              <div>
                <span className="eyebrow">
                  {scopeTitle.toUpperCase()} // {bookDirty ? 'UNSAVED CHANGES' : existing ? 'LIVE VERSION' : 'FALLBACK PREVIEW'}
                </span>
                <strong>
                  {bookDirty
                    ? 'Save & Publish to Live Match Pages updates every active Match Room, Match Setup card and Accept screen for this scope immediately.'
                    : existing
                      ? `Live version v${existing.version} is published with ${existing.sections.length} sections.`
                      : `Draft mirrors ${fallbackLabel} with ${bookDraft.length} sections. Publish to make it this scope’s own rulebook.`}
                </strong>
                <em>
                  {existing
                    ? `Last published ${formatTimestamp(existing.publishedAt)}${existing.publishedBy ? ` by ${existing.publishedBy}` : ''} · v${existing.version}`
                    : 'No published rulebook for this scope yet — players see the fallback rulebook live.'}
                </em>
              </div>
              <div className="mr-save-actions">
                {existing && (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => setDialog('delete')}
                    title="Delete this published rulebook and fall back to the game master / template"
                  >
                    <Trash2 size={14} /> Delete Rulebook
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={requestPublish}
                  disabled={existing !== null && !bookDirty}
                >
                  <Save size={15} /> Save &amp; Publish to Live Match Pages
                </button>
              </div>
            </div>
          </>
        )}

        {tab === 'template' && (
          <>
            <div className="mrules-status">
              <StatusPill tone="cyan">TEMPLATE · v{db.rulebookTemplate.version}</StatusPill>
              <span>
                Last published {formatTimestamp(db.rulebookTemplate.updatedAt)}
                {db.rulebookTemplate.updatedBy ? ` by ${db.rulebookTemplate.updatedBy}` : ''} ·{' '}
                {db.rulebookTemplate.sections.length} sections · live fallback for{' '}
                {templatesInUse.fallbackGames.length} game{templatesInUse.fallbackGames.length === 1 ? '' : 's'} (
                {templatesInUse.fallbackGames.map((item) => item.name).join(', ') || 'none'})
                {templatesInUse.formatOverrides > 0
                  ? ` · ${templatesInUse.formatOverrides} format override${templatesInUse.formatOverrides === 1 ? ' still takes priority' : 's still take priority'}`
                  : ''}
                .
              </span>
            </div>

            <p className="mrules-help" style={{ marginTop: 8 }}>
              The Master Default Rulebook Template is shown in any game or format without a published custom
              rulebook. Tokens are replaced live in the Game Rules panel: <code>{'{{game}}'}</code>,{' '}
              <code>{'{{format}}'}</code> and <code>{'{{tiebreaker}}'}</code> (the format’s official tiebreaker).
              To customize for one game, open <strong>Game Rulebooks</strong>, pick the game and click{' '}
              <strong>Apply Master Template</strong>, then edit and publish. To restore the shipped starter text,
              use <strong>Load Built-in Starter Template</strong>.
            </p>

            <SectionEditorList
              sections={templateDraft}
              onChange={(next) => {
                setTemplateDraft(next);
                setTemplateError(null);
              }}
              idPrefix="rulebook-template"
            />

            {(templateError || validateRulebookSections(normalizeRulebookSections(templateDraft))) && (
              <p className="mr-error" role="alert">
                <AlertTriangle size={14} />{' '}
                {templateError ?? validateRulebookSections(normalizeRulebookSections(templateDraft))}
              </p>
            )}

            <div className="mrules-toolbar" style={{ marginTop: 12 }}>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setTemplateDraft(defaultTemplateSections());
                  setTemplateError(null);
                }}
                title="Replace the draft with the built-in starter template text"
              >
                <RotateCcw size={14} /> Load Built-in Starter Template
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setTemplateDraft(cloneRulebookSections(db.rulebookTemplate.sections));
                  setTemplateError(null);
                }}
                disabled={!templateDirty}
              >
                <RotateCcw size={14} /> Discard Changes
              </button>
            </div>

            <div className="mr-save glass-panel" style={{ marginTop: 12 }}>
              <div>
                <span className="eyebrow">
                  MASTER DEFAULT TEMPLATE // {templateDirty ? 'UNSAVED CHANGES' : 'LIVE VERSION'}
                </span>
                <strong>
                  {templateDirty
                    ? 'Saving publishes a new template version and immediately updates every game and format that has no custom rulebook.'
                    : `Live template v${db.rulebookTemplate.version} is published with ${db.rulebookTemplate.sections.length} sections.`}
                </strong>
                <em>
                  Games with a published game master rulebook keep their own copy. Format overrides keep priority.
                </em>
              </div>
              <div className="mr-save-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={requestTemplateSave}
                  disabled={!templateDirty}
                >
                  <Save size={15} /> Save &amp; Publish Master Template
                </button>
              </div>
            </div>
          </>
        )}

        <div className="mrules-audit">
          <div className="mrules-audit-head">
            <span className="eyebrow">
              <History size={13} /> RECENT RULEBOOK AUDIT LOG // staff_audit_logs
            </span>
            <span className="mrules-status">
              <Crown size={13} /> Owner only
            </span>
          </div>
          {rulebookAudit.length === 0 ? (
            <p className="mrules-help">
              No rulebook edits logged yet. Publishing a game rulebook, updating the Master Default Template or
              deleting a rulebook writes an immutable entry with the actor, reason and before/after snapshot.
            </p>
          ) : (
            <ul className="mrules-audit-list">
              {rulebookAudit.map((entry) => (
                <li key={entry.id}>
                  <div>
                    <span className="mrules-audit-action">
                      <ShieldAlert size={12} /> {entry.actionType}
                    </span>
                    <strong>{entry.summary}</strong>
                    <em>
                      Reason: {entry.reason} · {entry.actorName} · {relativeTime(entry.createdAt)}
                    </em>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Panel>

      <ReasonDialog
        open={dialog === 'publish'}
        title={`Save & Publish ${scopeTitle} Rulebook`}
        description={`Increments the rulebook version for ${scopeTitle} and immediately updates every Live Match Room, Match Setup card and Accept screen that resolves to this rulebook. The before/after snapshot is written to staff_audit_logs as rulebook.publish.`}
        confirmLabel="Save & Publish to Live Match Pages"
        onConfirm={(reason) => {
          const normalized = normalizeRulebookSections(bookDraft);
          const error = validateRulebookSections(normalized);
          if (error) return error;
          const result = publishGameRulebook(
            { gameId: resolvedGameId, formatName, sections: normalized },
            reason,
          );
          return result.ok ? null : result.error ?? 'Could not publish the rulebook.';
        }}
        onClose={() => setDialog(null)}
      />

      <ReasonDialog
        open={dialog === 'delete'}
        title={`Delete ${scopeTitle} Rulebook`}
        description={
          formatName
            ? `Deletes this format override. “${formatName}” will immediately fall back to the game master rulebook or Master Default Template in live Match Rooms.`
            : `Deletes this game master rulebook. All formats without their own override will immediately fall back to the Master Default Rulebook Template.`
        }
        confirmLabel="Delete Rulebook"
        tone="danger"
        onConfirm={(reason) => {
          const result = deleteGameRulebook(resolvedGameId, formatName, reason);
          return result.ok ? null : result.error ?? 'Could not delete the rulebook.';
        }}
        onClose={() => setDialog(null)}
      />

      <ReasonDialog
        open={dialog === 'template'}
        title="Save & Publish Master Default Rulebook Template"
        description="Publishes a new template version live to every game and format that has no custom rulebook. Games with a published game master rulebook or format override keep their own copy. The before/after snapshot is written to staff_audit_logs as rulebook.template.publish."
        confirmLabel="Save & Publish Template"
        onConfirm={(reason) => {
          const normalized = normalizeRulebookSections(templateDraft);
          const error = validateRulebookSections(normalized);
          if (error) return error;
          const result = saveRulebookTemplate(normalized, reason);
          return result.ok ? null : result.error ?? 'Could not save the template.';
        }}
        onClose={() => setDialog(null)}
      />
    </div>
  );
}
