import { useState } from 'react';
import {
  AlertTriangle,
  BadgeDollarSign,
  Check,
  Clock,
  Coins,
  Lock,
  Play,
  Plus,
  Swords,
  Trophy,
  Users,
  XCircle,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { BracketMode, PrizePoolMode, Tournament, TournamentDivision } from '../types';
import type { CreateTournamentInput } from '../lib/staffOps';
import { pctLabel, tournamentFinance } from '../lib/fees';
import { ordinal } from '../lib/platform';
import { gamertagRequirement } from '../lib/gamertags';
import {
  DEFAULT_BRACKET_PAYOUT_SPLIT,
  MAX_BRACKET_CAPACITY,
  MAX_PAID_PLACES,
  MIN_BRACKET_CAPACITY,
  bracketModeForGame,
  bracketModeLabel,
  bracketRuleLines,
  isBattleRoyaleGame,
  isBracketCapacity,
  resizePayoutSplit,
} from '../lib/tournamentRules';
import { prizeSlotsFor } from '../lib/tournamentEngine';
import { formatDateTime, money, round2 } from '../lib/format';
import { Modal, ModalClose } from '../components/ui';
import { EmptyState, Panel, ReasonDialog, StatusPill, type AdmTone } from './AdminUi';
import { PayoutSplitEditor } from './PayoutSplitEditor';

const TOURNAMENT_STATUS: Record<string, { label: string; tone: AdmTone }> = {
  scheduled: { label: 'SCHEDULED', tone: 'cyan' },
  live: { label: 'LIVE', tone: 'emerald' },
  completed: { label: 'COMPLETED', tone: 'violet' },
  cancelled: { label: 'CANCELLED · REFUNDED', tone: 'crimson' },
};

type DialogState =
  | { kind: 'create' }
  | { kind: 'launch'; tournament: Tournament }
  | { kind: 'cancel'; tournament: Tournament }
  | null;

/** Local date-time string for <input type="datetime-local"> (24 hours from now, on the hour). */
function defaultStartValue(): string {
  const date = new Date(Date.now() + 24 * 3_600_000);
  date.setMinutes(0, 0, 0);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function TournamentsModule() {
  const { db, createTournament, setTournamentStatus } = useApp();
  const activeGames = db.games.filter((game) => game.status === 'active');
  const gameOptions = activeGames.length ? activeGames : db.games;
  const initialGame = gameOptions[0];

  const [form, setForm] = useState({
    title: '',
    tagline: '',
    game: initialGame?.id ?? '',
    bracketMode: '1v1' as BracketMode,
    division: 'Open Division' as TournamentDivision,
    entryFee: '50',
    capacity: '16',
    startsAt: defaultStartValue(),
    prizePoolMode: 'dynamic' as PrizePoolMode,
    guaranteedPool: '500',
    templateId: '',
    payoutSplit: [...DEFAULT_BRACKET_PAYOUT_SPLIT],
  });
  const [formError, setFormError] = useState('');
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [dialog, setDialog] = useState<DialogState>(null);

  const set = (patch: Partial<typeof form>) => {
    setForm((prev) => ({ ...prev, ...patch }));
    setFormError('');
  };

  const gameShort = (id: string) => db.games.find((game) => game.id === id)?.shortName ?? id;
  const gameIndex = (id: string) => db.games.findIndex((game) => game.id === id);

  const activeTemplates = db.tournamentTemplates
    .filter((tpl) => tpl.isActive)
    .sort(
      (a, b) =>
        gameIndex(a.gameId) - gameIndex(b.gameId) ||
        (a.bracketMode === b.bracketMode ? 0 : a.bracketMode === '1v1' ? -1 : 1) ||
        a.bracketSize - b.bracketSize ||
        a.name.localeCompare(b.name),
    );
  const selectedTemplate = form.templateId.startsWith('bracket:')
    ? db.tournamentTemplates.find((item) => item.id === form.templateId.slice('bracket:'.length)) ?? null
    : null;

  const selectedGame = db.games.find((game) => game.id === form.game);
  const battleRoyale = isBattleRoyaleGame(form.game);
  const bracketMode: BracketMode = bracketModeForGame(form.game, selectedTemplate?.bracketMode ?? form.bracketMode);
  const entryNoun = bracketMode === '2v2' ? 'Teams' : 'Players';
  const payoutSplitLabel = form.payoutSplit
    .map((pct, index) => `${pct}% ${ordinal(index + 1)}`)
    .join(' / ');
  const splitSum = round2(
    form.payoutSplit.reduce((sum, part) => sum + (Number.isFinite(Number(part)) ? Number(part) : 0), 0),
  );
  const splitOk =
    Math.abs(splitSum - 100) <= 0.01 &&
    form.payoutSplit.length >= 1 &&
    form.payoutSplit.length <= MAX_PAID_PLACES;
  const structureSummary = (structure?: 'dynamic' | 'guaranteed') =>
    structure === 'guaranteed'
      ? 'Guaranteed Fixed Prize Pool'
      : `Dynamic ${Math.round(100 - db.settings.tournamentFeePct)}% Pool`;
  const gamertagLabel = selectedGame ? gamertagRequirement(selectedGame).label : 'gamertag';
  const entryFeeNum = Math.max(0, Number(form.entryFee) || 0);
  const capacityNum = Math.max(0, Math.round(Number(form.capacity) || 0));
  const guaranteedNum = Math.max(0, Number(form.guaranteedPool) || 0);
  // Guaranteed-prize tournaments are always free to enter ($0) and pay a fixed cash prize.
  // A $0 Dynamic event is a free reward tournament (Play Credits, RP and badges).
  const effectiveMode: PrizePoolMode = form.prizePoolMode === 'guaranteed' ? 'guaranteed' : 'dynamic';
  const isFreeReward = effectiveMode === 'dynamic' && entryFeeNum <= 0;
  const previewFinance = tournamentFinance(
    capacityNum,
    effectiveMode === 'guaranteed' ? 0 : entryFeeNum,
    db.settings,
    effectiveMode,
    effectiveMode === 'guaranteed' ? guaranteedNum : null,
  );
  const splitPreviewSlots =
    !isFreeReward && splitOk
      ? prizeSlotsFor(
          previewFinance.pool,
          form.payoutSplit.map((pct) => Number(pct) / 100),
        )
      : [];

  const setPrizeMode = (mode: PrizePoolMode) => {
    if (form.templateId) return;
    setForm((prev) => ({
      ...prev,
      prizePoolMode: mode,
      entryFee:
        mode === 'guaranteed'
          ? '0'
          : prev.prizePoolMode === 'guaranteed' && (prev.entryFee === '0' || prev.entryFee === '')
            ? '50'
            : prev.entryFee,
    }));
    setFormError('');
  };

  const setPaidPlaces = (count: number) => {
    setForm((prev) => ({ ...prev, payoutSplit: resizePayoutSplit(prev.payoutSplit, count) }));
    setFormError('');
  };

  const setPayoutPct = (index: number, value: string) => {
    setForm((prev) => {
      const next = [...prev.payoutSplit];
      const parsed = value === '' ? 0 : Number(value);
      next[index] = Number.isFinite(parsed) ? Math.min(100, Math.max(0, parsed)) : 0;
      return { ...prev, payoutSplit: next };
    });
    setFormError('');
  };

  const tournaments = [...db.tournaments].sort((a, b) => {
    const rank = (item: Tournament) =>
      item.status === 'live' ? 0 : !item.status || item.status === 'scheduled' ? 1 : item.status === 'completed' ? 2 : 3;
    return rank(a) - rank(b) || a.startsAt - b.startsAt;
  });

  const handleGameChange = (gameId: string) => {
    setForm((prev) => {
      const currentCapacity = Math.round(Number(prev.capacity) || 0);
      return {
        ...prev,
        game: gameId,
        bracketMode: bracketModeForGame(gameId, prev.bracketMode),
        capacity: isBracketCapacity(currentCapacity) ? String(currentCapacity) : '16',
        templateId: '',
        payoutSplit: [...DEFAULT_BRACKET_PAYOUT_SPLIT],
      };
    });
    setFormError('');
  };

  const handleModeChange = (mode: BracketMode) => {
    if (mode === '2v2' && !battleRoyale) return;
    setForm((prev) => ({
      ...prev,
      bracketMode: mode,
      templateId: '',
      payoutSplit: [...DEFAULT_BRACKET_PAYOUT_SPLIT],
    }));
    setFormError('');
  };

  /** Load a saved Tournament Builder bracket template into the creator form. */
  const applyTemplate = (templateKey: string) => {
    setFormError('');
    if (!templateKey) {
      setForm((prev) => {
        const currentCapacity = Math.round(Number(prev.capacity) || 0);
        return {
          ...prev,
          templateId: '',
          capacity: isBracketCapacity(currentCapacity) ? String(currentCapacity) : '16',
          payoutSplit: [...DEFAULT_BRACKET_PAYOUT_SPLIT],
        };
      });
      return true;
    }
    if (!templateKey.startsWith('bracket:')) {
      setFormError('Invalid Tournament Builder template.');
      return false;
    }
    const tpl = db.tournamentTemplates.find((item) => item.id === templateKey.slice('bracket:'.length));
    if (!tpl) {
      setFormError('Tournament Builder bracket template not found.');
      return false;
    }
    setForm((prev) => ({
      ...prev,
      game: tpl.gameId,
      bracketMode: bracketModeForGame(tpl.gameId, tpl.bracketMode),
      capacity: String(tpl.bracketSize),
      prizePoolMode: tpl.prizeStructure,
      entryFee:
        tpl.prizeStructure === 'guaranteed'
          ? '0'
          : prev.entryFee === '0' || prev.entryFee === ''
            ? '50'
            : prev.entryFee,
      payoutSplit: [...(tpl.payoutSplit?.length ? tpl.payoutSplit : DEFAULT_BRACKET_PAYOUT_SPLIT)],
      templateId: templateKey,
    }));
    return true;
  };

  const buildInput = (): CreateTournamentInput => ({
    title: form.title,
    tagline: form.tagline,
    game: form.game,
    format: 'Single Elimination',
    bracketMode,
    division: form.division,
    entryFee: effectiveMode === 'guaranteed' ? 0 : Number(form.entryFee),
    capacity: Number(form.capacity),
    startsAt: new Date(form.startsAt).getTime(),
    prizeSplit: form.payoutSplit.map((pct) => pct / 100),
    prizePoolMode: effectiveMode,
    guaranteedPrizePool: effectiveMode === 'guaranteed' ? guaranteedNum : null,
    templateId: form.templateId || undefined,
  });

  const handleConfirm = (reason: string): string | null => {
    if (!dialog) return null;
    if (dialog.kind === 'create') {
      if (!form.game) return 'Pick a game for the tournament.';
      if (!splitOk) return `Prize split must add up to 100% (currently ${splitSum}%). Adjust the paid places or percentages.`;
      const result = createTournament(buildInput(), reason);
      if (!result.ok) return result.error ?? 'Could not create the tournament.';
      setForm((prev) => ({ ...prev, title: '', tagline: '' }));
      return null;
    }
    const action = dialog.kind;
    const result = setTournamentStatus(dialog.tournament.id, action, reason);
    if (!result.ok) return result.error ?? `Could not ${action} the tournament.`;
    return null;
  };

  const dialogTitle =
    dialog?.kind === 'create'
      ? `Publish "${form.title.trim() || 'new tournament'}"?`
      : dialog?.kind === 'launch'
        ? `Launch "${dialog.tournament.title}"?`
        : dialog?.kind === 'cancel'
          ? dialog.tournament.status === 'live'
            ? `Cancel live "${dialog.tournament.title}"? No refunds.`
            : `Cancel "${dialog.tournament.title}" & issue 100% Mass Refund?`
          : '';
  const dialogDescription =
    dialog?.kind === 'create'
      ? `The event opens for registration on ${selectedGame?.name ?? 'the platform'} — Win-and-Advance Single-Elimination Bracket · ${bracketModeLabel(bracketMode)} · ${money(effectiveMode === 'guaranteed' ? 0 : entryFeeNum)} entry · max ${capacityNum} ${entryNoun.toLowerCase()} · starts ${form.startsAt ? formatDateTime(new Date(form.startsAt).getTime()) : 'at the scheduled date and time'} with all registered teams (capacity does not need to fill; minimum 2 teams required to start, otherwise the event auto-cancels and any paid entry is refunded). ${
          effectiveMode === 'guaranteed'
            ? `Free entry ($0) · Guaranteed Fixed Prize Pool: ${money(guaranteedNum)} is guaranteed regardless of entrants and funded by the platform.`
            : isFreeReward
              ? 'Free ($0) reward tournament — awards Play Credits, RP and badges for the top 3.'
              : `Dynamic Prize Pool: entrants × entry fee × (1 − ${pctLabel(db.settings.tournamentFeePct)}), projected at ${money(previewFinance.pool)} when full.`
        }`
      : dialog?.kind === 'launch'
        ? 'Registration locks immediately, the countdown switches to LIVE NOW, and the Win-and-Advance Single-Elimination bracket is armed. Round 1 match rooms open; matching or confirmed scores advance winners instantly with zero countdown wait, and the 10-minute silent-opponent fallback auto-confirms at 00:00.'
        : dialog?.kind === 'cancel'
          ? dialog.tournament.status === 'live'
            ? 'This event has already started. Live cancellations and missed tournament matches are non-refundable — cancelling closes the event with NO refunds to any player. Entry fees stay in the prize pool.'
            : `The event is cancelled before start and removed from the public tournaments page. 100% Mass Refund: every registered player is refunded in full — ${dialog.tournament.registeredPlayers.some((player) => player.isUser) ? `the demo player's ${money(dialog.tournament.entryFee)} entry returns to its original Play Credits / Available Cash buckets and VIP cashback on the entry is reversed.` : 'registered players are notified and refunded.'}`
          : '';

  const rulePreview = bracketRuleLines(gamertagLabel, form.game, bracketMode)[0];

  return (
    <div className="adm-tournaments">
      <Panel
        eyebrow="TOURNAMENT DIRECTOR // CREATE"
        title="Create a tournament"
        subtitle="Owner and Manager can create, launch and cancel events. Every event is a Win-and-Advance Single-Elimination bracket. Pick a saved Tournament Builder bracket template for any game: 1v1 Solo Brackets and 2v2 Duo Team Kill-Race Brackets for COD: Warzone, Fortnite and Battlefield 6; 1v1 Win-and-Advance brackets for Sports and Gunfight titles. Every round advances the winner immediately."
        actions={
          <>
            <StatusPill tone="cyan">MANAGER + OWNER</StatusPill>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setTemplatePickerOpen(true)}
            >
              <Plus size={15} /> Create Tournament
            </button>
          </>
        }
      >
        <div className="adm-form-grid">
          <label className="adm-field adm-form-wide">
            <span>TOURNAMENT BUILDER TEMPLATE</span>
            <select
              className="field-input"
              value={form.templateId}
              onChange={(event) => applyTemplate(event.target.value)}
              aria-label="Tournament Builder template"
            >
              <option value="">Custom — no template (manual setup)</option>
              <optgroup label={`Win-and-Advance Bracket Templates (${activeTemplates.length})`}>
                {activeTemplates.map((tpl) => (
                  <option key={`bracket:${tpl.id}`} value={`bracket:${tpl.id}`}>
                    {gameShort(tpl.gameId)} · {tpl.bracketMode === '2v2' ? '2v2 Duo' : '1v1 Solo'} · {tpl.bracketSize}{' '}
                    {tpl.bracketMode === '2v2' ? 'Teams' : 'Players'} · {tpl.name}
                  </option>
                ))}
              </optgroup>
            </select>
            <em className="adm-hint">
              {selectedTemplate
                ? `Loaded bracket template: ${bracketModeLabel(selectedTemplate.bracketMode)} · ${selectedTemplate.bracketSize} entrants · Format Card: ${selectedTemplate.formatCard} · ${structureSummary(selectedTemplate.prizeStructure)} · ${selectedTemplate.payoutSplit.length} paid place${selectedTemplate.payoutSplit.length === 1 ? '' : 's'} (${selectedTemplate.payoutSplit.join('/')}%).`
                : battleRoyale
                  ? 'Pick a saved 1v1 Solo or 2v2 Duo Kill-Race bracket template for Warzone, Fortnite and Battlefield 6. You can also click + Create Tournament above to browse templates.'
                  : 'Pick a saved bracket template to auto-load Format Card, bracket size, prize structure and prize split. You can also click + Create Tournament above to browse templates.'}
            </em>
          </label>
          <label className="adm-field adm-span-2">
            <span>TOURNAMENT TITLE *</span>
            <input
              className="field-input"
              value={form.title}
              onChange={(event) => set({ title: event.target.value })}
              placeholder="e.g. Warzone 1v1 Kill Race (Uncapped)"
              maxLength={60}
            />
          </label>
          <label className="adm-field adm-span-2">
            <span>TAGLINE</span>
            <input
              className="field-input"
              value={form.tagline}
              onChange={(event) => set({ tagline: event.target.value })}
              placeholder="One-line hook shown on cards and the event page"
              maxLength={90}
            />
          </label>
          <label className="adm-field">
            <span>GAME *</span>
            <select className="field-input" value={form.game} onChange={(event) => handleGameChange(event.target.value)}>
              {gameOptions.map((game) => (
                <option key={game.id} value={game.id}>
                  {game.name}
                  {game.status === 'maintenance' ? ' (maintenance)' : ''}
                </option>
              ))}
            </select>
          </label>
          <div className="adm-field">
            <span>
              BRACKET MODE (WIN &amp; MOVE ON) * <Lock size={12} aria-hidden="true" />
            </span>
            <div className="adm-toggle-row">
              {(['1v1', '2v2'] as BracketMode[]).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`adm-toggle-chip on-emerald ${bracketMode === mode ? 'on' : ''}`}
                  aria-pressed={bracketMode === mode}
                  disabled={Boolean(selectedTemplate) || (mode === '2v2' && !battleRoyale)}
                  onClick={() => handleModeChange(mode)}
                >
                  {bracketModeLabel(mode)}
                </button>
              ))}
            </div>
            <p className="adm-hint">
              <Lock size={12} />{' '}
              {selectedTemplate
                ? 'Bracket mode is loaded from the selected bracket template. Choose Custom or another template to change it.'
                : battleRoyale
                  ? '1v1 Solo or 2v2 Duo Team Kill-Race. Pick a matching Kill-Race bracket template to create the event.'
                  : `${selectedGame?.name ?? 'This title'} runs 1v1 Win-and-Advance brackets only.`}
            </p>
          </div>
          <label className="adm-field">
            <span>DIVISION *</span>
            <select
              className="field-input"
              value={form.division}
              onChange={(event) => set({ division: event.target.value as TournamentDivision })}
            >
              <option value="Open Division">Open Division</option>
              <option value="Gold &amp; Under">Gold &amp; Under</option>
              <option value="Silver &amp; Under">Silver &amp; Under</option>
            </select>
          </label>
          <label className="adm-field">
            <span>ENTRY FEE ($) *</span>
            <input
              className="field-input"
              type="number"
              min={0}
              max={500}
              disabled={effectiveMode === 'guaranteed'}
              value={effectiveMode === 'guaranteed' ? '0' : form.entryFee}
              onChange={(event) => set({ entryFee: event.target.value })}
            />
            <em className="adm-hint">
              {effectiveMode === 'guaranteed'
                ? 'Guaranteed prize tournaments are free to enter ($0). Winners still get the guaranteed cash prize.'
                : 'Set $0 with Dynamic Pool for a free reward tournament (Play Credits, RP and badges).'}
            </em>
          </label>
          <label className="adm-field">
            <span>MAX {entryNoun.toUpperCase()} (CAPACITY) *</span>
            <input
              className="field-input"
              type="number"
              min={MIN_BRACKET_CAPACITY}
              max={MAX_BRACKET_CAPACITY}
              step={1}
              value={form.capacity}
              onChange={(event) => set({ capacity: event.target.value })}
            />
            <em className="adm-hint">
              Type any maximum team count from {MIN_BRACKET_CAPACITY} to {MAX_BRACKET_CAPACITY.toLocaleString()} — for
              example 2000. At the start date and time, the bracket starts with only the teams that registered. It does
              not need to fill the maximum.
            </em>
          </label>
          <label className="adm-field">
            <span>START DATE &amp; TIME *</span>
            <input
              className="field-input"
              type="datetime-local"
              step={60}
              value={form.startsAt}
              onChange={(event) => set({ startsAt: event.target.value })}
            />
            <em className="adm-hint">
              Your local date and time. Registration closes and the bracket starts automatically when this time arrives,
              using all teams registered at that moment (minimum 2; fewer than 2 auto-cancels and refunds any paid entry).
            </em>
          </label>
          <div className="adm-field adm-span-2">
            <span>PRIZE STRUCTURE *</span>
            <div className="adm-pool-mode" role="radiogroup" aria-label="Prize structure">
              <button
                type="button"
                role="radio"
                aria-checked={effectiveMode === 'dynamic'}
                disabled={Boolean(form.templateId)}
                className={`adm-pool-option ${effectiveMode === 'dynamic' ? 'active' : ''}`}
                onClick={() => setPrizeMode('dynamic')}
                title={
                  form.templateId
                    ? 'Prize Structure comes from the selected Tournament Builder template.'
                    : undefined
                }
              >
                <span className="adm-pool-icon">
                  <Coins size={19} />
                </span>
                <span className="adm-pool-copy">
                  <strong>Dynamic Pool — {pctLabel(100 - db.settings.tournamentFeePct)} of Entry Fees</strong>
                  <em>
                    Pool = entrants × entry fee × (1 − {pctLabel(db.settings.tournamentFeePct)} platform fee). Grows
                    with every registration. With a $0 entry fee it becomes a free reward event (Play Credits, RP and
                    badges).
                  </em>
                </span>
                {effectiveMode === 'dynamic' && <Check size={17} className="adm-pool-check" />}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={effectiveMode === 'guaranteed'}
                disabled={Boolean(form.templateId)}
                className={`adm-pool-option guaranteed ${effectiveMode === 'guaranteed' ? 'active' : ''}`}
                onClick={() => setPrizeMode('guaranteed')}
                title="Free entry ($0). Fixed $X cash prize pool guaranteed regardless of how many teams enter."
              >
                <span className="adm-pool-icon">
                  <BadgeDollarSign size={19} />
                </span>
                <span className="adm-pool-copy">
                  <strong>
                    Guaranteed Fixed Prize Pool ({money(guaranteedNum)} Guaranteed Regardless of Entrants)
                  </strong>
                  <em>
                    Free entry ($0). Fixed $X cash prize pool guaranteed regardless of entrants. Paid to the top
                    finishers even if fewer teams register — the platform funds the full guaranteed pool.
                  </em>
                </span>
                {effectiveMode === 'guaranteed' && <Check size={17} className="adm-pool-check" />}
              </button>
            </div>
            {form.templateId && (
              <p className="adm-hint">
                <Lock size={12} /> Prize Structure is loaded from the selected bracket template. Switch to Custom (no
                template) or edit the template to change it.
              </p>
            )}
            {effectiveMode === 'guaranteed' && (
              <div className="adm-guaranteed-input">
                <label htmlFor="adm-guaranteed-pool">GUARANTEED FIXED PRIZE POOL ($) *</label>
                <div className="money-input">
                  <span className="money-prefix">$</span>
                  <input
                    id="adm-guaranteed-pool"
                    type="number"
                    min={1}
                    max={1000000}
                    step={25}
                    value={form.guaranteedPool}
                    onChange={(event) => set({ guaranteedPool: event.target.value })}
                    placeholder="500"
                  />
                  <span className="money-suffix">USD</span>
                </div>
                <span className="adm-hint">
                  Entry is free ($0). The platform funds the full {money(previewFinance.pool)} guaranteed pool. Split{' '}
                  {payoutSplitLabel} across the {form.payoutSplit.length} paid places — winners get paid when the final
                  is confirmed.
                </span>
              </div>
            )}
            {isFreeReward && (
              <p className="adm-hint">
                <Lock size={12} /> Entry fee is $0 with Dynamic Pool — this is a free reward tournament (Play Credits,
                RP and badges). To pay a guaranteed cash prize, switch Prize Structure to Guaranteed Fixed Prize Pool.
              </p>
            )}
          </div>
          <div className="adm-field adm-span-2">
            <div className="adm-range-head">
              <span>TOP-PLACE PRIZE SPLIT {form.templateId ? '· LOADED FROM TEMPLATE (EDITABLE)' : ''}</span>
              <strong className={splitOk ? '' : 'adm-inline-error'}>Total {splitSum}%</strong>
            </div>
            <PayoutSplitEditor
              split={form.payoutSplit}
              disabled={isFreeReward}
              idPrefix="form"
              onCountChange={setPaidPlaces}
              onPercentChange={setPayoutPct}
            />
            {splitPreviewSlots.length > 0 && (
              <div className="adm-split-preview adm-split-preview-paid">
                {splitPreviewSlots.map((slot, index) => (
                  <span key={`form-payout-preview-${slot.place}`}>
                    <strong>{money(slot.amount)}</strong> {ordinal(index + 1)} place · {form.payoutSplit[index]}%
                  </span>
                ))}
              </div>
            )}
            <em className={isFreeReward || splitOk ? 'adm-hint' : 'adm-inline-error'}>
              {isFreeReward ? (
                'Free reward event ($0 Dynamic) uses fixed Top-3 rewards (Play Credits, RP and badges). Cash paid places and percentages apply to paid Dynamic events and Guaranteed Fixed Prize Pool events.'
              ) : (
                <>
                  {form.templateId
                    ? 'Loaded from the selected bracket template. You can change paid places and percentages for this event. '
                    : ''}
                  Choose 1–{MAX_PAID_PLACES} winning places (1st, 2nd, 3rd/4th and more) and set the % each place wins.
                  Percentages must add up to 100%{splitOk ? '' : ` (currently ${splitSum}%).`}
                  {form.templateId ? '' : ' · Defaults: Top 3 (50 / 30 / 20%).'}
                </>
              )}
            </em>
          </div>
        </div>

        <div className={`adm-tourn-preview ${effectiveMode === 'guaranteed' ? 'is-guaranteed' : ''}`}>
          <div>
            <span className="eyebrow">
              {effectiveMode === 'guaranteed'
                ? 'GUARANTEED POOL PREVIEW // FREE ENTRY · FIXED $X GUARANTEED'
                : isFreeReward
                  ? 'FREE ($0) TOURNAMENT // PLAY CREDITS, RP & BADGES'
                  : 'LIVE POOL PREVIEW // FULL CAPACITY'}
            </span>
            {effectiveMode === 'guaranteed' ? (
              <strong>
                Free entry ($0). Fixed pool <em>{money(previewFinance.pool)}</em> guaranteed and paid to the top
                finishers regardless of entrants · platform funds{' '}
                <em>{money(previewFinance.platformTopUp)}</em>
              </strong>
            ) : isFreeReward ? (
              <strong>Free ($0) entry — awards Play Credits, RP and badges. No cash prize pool and no platform fee.</strong>
            ) : (
              <strong>
                {previewFinance.entrants} entrants × {money(entryFeeNum)} = {money(previewFinance.gross)} → fee{' '}
                {money(previewFinance.fee)} ({pctLabel(db.settings.tournamentFeePct)}) → pool{' '}
                <em>{money(previewFinance.pool)}</em>
              </strong>
            )}
          </div>
          <div className="adm-tourn-scoring adm-tourn-bracket-engine">
            <Swords size={14} />
            <span>
              <strong>Win-and-Advance Bracket</strong> · {bracketModeLabel(bracketMode)} · Single Elimination · max{' '}
              {capacityNum} {entryNoun.toLowerCase()}
              {selectedTemplate ? ` · Format Card: ${selectedTemplate.formatCard}` : ''} · bracket starts automatically
              at the scheduled date &amp; time with all registered teams · 10-minute silent-opponent fallback at 00:00 ·
              Linked {gamertagLabel} required at registration
            </span>
          </div>
          {rulePreview && <p className="adm-hint">{rulePreview}</p>}
        </div>

        {selectedGame?.status === 'maintenance' && (
          <p className="adm-error" role="alert">
            <AlertTriangle size={14} /> {selectedGame.name} is in maintenance. Set it Active in Platform Settings before
            creating an event.
          </p>
        )}
        {formError && (
          <p className="adm-error" role="alert">
            <AlertTriangle size={14} /> {formError}
          </p>
        )}

        <div className="adm-form-foot">
          <span className="adm-hint">
            Launch and cancel are audited. Scheduled events start automatically at their start date and time using all
            registered teams (the capacity is only a maximum; minimum 2 teams required to start). Winners advance with
            zero wait on matching/confirmed scores and a 10-minute silent-opponent fallback.
          </span>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              if (!form.title.trim()) {
                setFormError('Add a tournament title before continuing.');
                return;
              }
              if (battleRoyale && !selectedTemplate) {
                setFormError(
                  'COD: Warzone, Fortnite and Battlefield 6 tournaments need a saved 1v1 Solo or 2v2 Duo Kill-Race bracket template. Pick a bracket template.',
                );
                return;
              }
              if (!isBracketCapacity(capacityNum)) {
                setFormError(
                  `Enter a whole-number maximum team capacity from ${MIN_BRACKET_CAPACITY} to ${MAX_BRACKET_CAPACITY.toLocaleString()} (for example 2000).`,
                );
                return;
              }
              const startTime = new Date(form.startsAt).getTime();
              if (!form.startsAt || !Number.isFinite(startTime)) {
                setFormError('Pick a start date and time.');
                return;
              }
              if (startTime <= Date.now()) {
                setFormError('Start date and time must be in the future.');
                return;
              }
              if (effectiveMode === 'guaranteed' && guaranteedNum < 1) {
                setFormError('Enter a guaranteed fixed prize pool of at least $1, or switch to Dynamic Prize Pool.');
                return;
              }
              if (!splitOk) {
                setFormError(
                  `Prize split must add up to 100% (currently ${splitSum}%). Adjust the paid places or percentages.`,
                );
                return;
              }
              setDialog({ kind: 'create' });
            }}
          >
            <Plus size={16} /> Review &amp; Create Tournament
          </button>
        </div>
      </Panel>

      <Panel
        eyebrow="TOURNAMENT CONTROL // LAUNCH & CANCEL"
        title="All tournaments"
        subtitle="Scheduled events start automatically at their start date and time with all registered teams (minimum 2) — the capacity is only a maximum. Guaranteed Fixed Prize Pool events are free to enter ($0) and pay a fixed cash prize funded by the platform. Dynamic pools recalculate from the live Tournament Platform Fee. Cancelling before start or auto-cancelling an underfilled event issues a 100% Mass Refund; cancelling a live event or missed tournament matches are non-refundable."
        actions={<StatusPill tone="emerald">{tournaments.filter((item) => item.status === 'live').length} LIVE</StatusPill>}
      >
        {tournaments.length === 0 ? (
          <EmptyState icon={Trophy} title="No tournaments yet." hint="Create the first event above." />
        ) : (
          <div className="adm-tourn-list">
            {tournaments.map((tournament) => {
              const status = tournament.status ?? 'scheduled';
              const meta = TOURNAMENT_STATUS[status] ?? TOURNAMENT_STATUS.scheduled;
              const filled = tournament.registeredPlayers.length;
              const guaranteedEvent = tournament.prizePoolMode === 'guaranteed';
              const finance = tournamentFinance(
                filled,
                tournament.entryFee,
                db.settings,
                guaranteedEvent ? 'guaranteed' : 'dynamic',
                guaranteedEvent ? tournament.guaranteedPrizePool ?? null : null,
              );
              const gameName = db.games.find((game) => game.id === tournament.game)?.shortName ?? tournament.game;
              const mode = bracketModeForGame(tournament.game, tournament.bracketMode);
              return (
                <article key={tournament.id} className="adm-tourn-row">
                  <div className="adm-tourn-main">
                    <div className="adm-tourn-title">
                      <StatusPill tone={meta.tone}>{meta.label}</StatusPill>
                      {guaranteedEvent && (
                        <StatusPill tone="amber">GUARANTEED {money(tournament.guaranteedPrizePool ?? 0)}</StatusPill>
                      )}
                      <strong>{tournament.title}</strong>
                    </div>
                    <span className="adm-tourn-sub">
                      {tournament.id} · {gameName} · {bracketModeLabel(mode)} · {tournament.format}
                      {tournament.formatCard ? ` · ${tournament.formatCard}` : ''} · {tournament.division}
                    </span>
                    <div className="adm-tourn-stats">
                      <span>
                        <Users size={13} /> {filled}/{tournament.capacity} entrants
                      </span>
                      <span>
                        Entry <strong>{money(tournament.entryFee)}</strong>
                      </span>
                      <span>
                        {guaranteedEvent ? 'Guaranteed pool' : 'Live pool'}{' '}
                        <strong className="emerald">{money(finance.pool)}</strong>{' '}
                        {guaranteedEvent
                          ? `(platform top-up ${money(finance.platformTopUp)})`
                          : `(fee ${money(finance.fee)})`}
                      </span>
                      <span>
                        <Clock size={13} /> {status === 'live' ? 'Live now' : formatDateTime(tournament.startsAt)}
                      </span>
                      <span>
                        <Swords size={13} /> Win-and-Advance Bracket ·{' '}
                        {isBattleRoyaleGame(tournament.game)
                          ? mode === '2v2'
                            ? '2v2 Kill Race'
                            : '1v1 Kill Race'
                          : 'Single Elimination'}
                      </span>
                    </div>
                  </div>
                  <div className="adm-tourn-actions">
                    {status === 'scheduled' && (
                      <button
                        type="button"
                        className="btn btn-emerald-outline btn-sm"
                        onClick={() => setDialog({ kind: 'launch', tournament })}
                      >
                        <Play size={14} /> Launch
                      </button>
                    )}
                    {status === 'scheduled' && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm adm-btn-danger-ghost"
                        onClick={() => setDialog({ kind: 'cancel', tournament })}
                      >
                        <XCircle size={14} /> 100% Mass Refund
                      </button>
                    )}
                    {status === 'live' && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm adm-btn-danger-ghost"
                        onClick={() => setDialog({ kind: 'cancel', tournament })}
                      >
                        <XCircle size={14} /> Cancel — No Refunds
                      </button>
                    )}
                    {status === 'completed' && <span className="adm-hint">Event finished.</span>}
                    {status === 'cancelled' && (
                      <span className="adm-hint">Cancelled · refund policy recorded in audit log.</span>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </Panel>

      <Modal
        open={templatePickerOpen}
        onClose={() => setTemplatePickerOpen(false)}
        size="lg"
        labelledBy="adm-create-template-picker-title"
      >
        <div className="adm-editor">
          <ModalClose onClose={() => setTemplatePickerOpen(false)} />
          <header className="adm-editor-head">
            <span className="eyebrow">TOURNAMENTS // + CREATE TOURNAMENT</span>
            <h2 id="adm-create-template-picker-title">Pick a bracket template</h2>
            <p>
              Every template loads a Win-and-Advance Single-Elimination bracket: game, bracket mode (1v1 Solo or 2v2
              Duo Team), Format Card, max team capacity (any number from 2 to 10,000), prize structure and prize split.
              You can still change the capacity, paid places and percentages in the form.
            </p>
          </header>

          <section className="adm-picker-section">
            <span className="eyebrow">WIN-AND-ADVANCE BRACKET TEMPLATES · ALL GAMES</span>
            <p className="adm-hint">
              COD: Warzone, Fortnite and Battlefield 6 run 1v1 Solo &amp; 2v2 Duo Kill-Race brackets; Sports and 1v1
              Gunfight titles run 1v1 brackets. Win-and-Advance only.
            </p>
            {activeTemplates.length === 0 ? (
              <p className="adm-hint">
                No active bracket templates. Add or activate one in Platform Settings → Tournament Builder.
              </p>
            ) : (
              <div className="adm-template-picker-grid">
                {activeTemplates.map((tpl) => (
                  <button
                    key={`pick-bracket-${tpl.id}`}
                    type="button"
                    className="adm-template-choice"
                    onClick={() => {
                      setTemplatePickerOpen(false);
                      applyTemplate(`bracket:${tpl.id}`);
                    }}
                  >
                    <span className="eyebrow">
                      {gameShort(tpl.gameId)} · {bracketModeLabel(tpl.bracketMode)} · {tpl.bracketSize}{' '}
                      {tpl.bracketMode === '2v2' ? 'Teams' : 'Players'}
                    </span>
                    <strong>{tpl.name}</strong>
                    <span>
                      Win-and-Advance Single Elimination · Format Card: {tpl.formatCard} ·{' '}
                      {structureSummary(tpl.prizeStructure)} · {tpl.payoutSplit.length} paid place
                      {tpl.payoutSplit.length === 1 ? '' : 's'} split {tpl.payoutSplit.join('/')}%
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>

          <div className="modal-foot">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setTemplatePickerOpen(false);
                applyTemplate('');
              }}
            >
              Start without a template
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setTemplatePickerOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      </Modal>

      <ReasonDialog
        open={dialog !== null}
        title={dialogTitle}
        description={dialogDescription}
        confirmLabel={
          dialog?.kind === 'create'
            ? 'Create tournament'
            : dialog?.kind === 'launch'
              ? 'Launch & lock registration'
              : dialog?.tournament.status === 'live'
                ? 'Cancel — no refunds'
                : 'Cancel & issue 100% Mass Refund'
        }
        tone={dialog?.kind === 'cancel' ? 'danger' : 'primary'}
        onConfirm={handleConfirm}
        onClose={() => setDialog(null)}
      />
    </div>
  );
}
