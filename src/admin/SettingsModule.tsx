import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Crown,
  Gamepad2,
  Layers,
  MapPin,
  Pencil,
  Plus,
  RotateCcw,
  Save,
  ShieldAlert,
  SlidersHorizontal,
  Swords,
  Wrench,
  Zap,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { GameConfig, PlatformSettings, StaffRole } from '../types';
import { ACCOUNT_META } from '../data/games';
import {
  DEFAULT_PLATFORM_SETTINGS,
  achDepositFee,
  h2hFeeAmount,
  h2hNetPayout,
  h2hPot,
  pctLabel,
  tournamentFinance,
} from '../lib/fees';
import { gameArt } from '../lib/platform';
import { money, relativeTime } from '../lib/format';
import { Panel, ReasonDialog, StatusPill } from './AdminUi';
import { GameEditor, blankGame } from './GameEditor';
import { FormatsPanel } from './FormatBuilder';
import { TournamentBuilderPanel } from './TournamentBuilderPanel';
import { MonetizationPanel } from './MonetizationPanel';
import { MatchRulesPanel } from './MatchRulesPanel';
import { StateCompliancePanel } from './StateCompliancePanel';
import { AiWorkerCard } from './AiWorkerCard';
import { EmergencyCircuitBreakersCard } from './EmergencyCircuitBreakersCard';
import { MasterRulebooksPanel } from './MasterRulebooksPanel';
import { TournamentRulesPanel } from './TournamentRulesPanel';
import { latestRulebookPublication } from '../lib/rulebooks';
import { paidModesFor } from '../lib/stateCompliance';
import { isBattleRoyaleGame } from '../lib/tournamentRules';

type SubTab =
  | 'games'
  | 'tournament'
  | 'formats'
  | 'builder'
  | 'rulebooks'
  | 'fees'
  | 'monetization'
  | 'rules'
  | 'states';

const SUB_TABS: Array<{ id: SubTab; label: string; icon: typeof Gamepad2 }> = [
  { id: 'games', label: 'Game Builder', icon: Gamepad2 },
  { id: 'tournament', label: 'Tournament Rules', icon: Swords },
  { id: 'formats', label: 'H2H Format Builder', icon: Layers },
  { id: 'builder', label: 'Tournament Builder', icon: Zap },
  { id: 'rulebooks', label: 'Master Game Rulebooks', icon: BookOpen },
  { id: 'fees', label: 'Fees & Limits', icon: SlidersHorizontal },
  { id: 'monetization', label: 'VIP & Affiliate', icon: Crown },
  { id: 'rules', label: 'Match Rules & Penalties', icon: ShieldAlert },
  { id: 'states', label: 'State Permissions', icon: MapPin },
];

/** Owner-only no-code Platform Settings configurator. */
export function SettingsModule({ role }: { role: StaffRole }) {
  const { db, allowed } = useApp();
  const [searchParams] = useSearchParams();
  const [sub, setSub] = useState<SubTab>(() => {
    const requested = searchParams.get('sub');
    return SUB_TABS.some((item) => item.id === requested) ? (requested as SubTab) : 'games';
  });
  const [builderFocus, setBuilderFocus] = useState<{
    gameId?: string;
    nonce: number;
  } | null>(null);

  useEffect(() => {
    if (!builderFocus) {
      window.scrollTo(0, 0);
      return;
    }
    // Bring the focused Tournament Builder section into view below the sticky admin header.
    const timer = window.setTimeout(() => {
      const anchor = document.querySelector('.adm-tb-filters') ?? document.querySelector('.adm-tb-focus-note');
      if (anchor) {
        const top = anchor.getBoundingClientRect().top + window.scrollY - 136;
        window.scrollTo(0, Math.max(0, top));
      } else {
        window.scrollTo(0, 0);
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [sub, builderFocus]);

  if (!allowed('settings.edit')) {
    return (
      <Panel eyebrow="PLATFORM SETTINGS" title="Owner access required">
        <p className="adm-hint">
          Only the Owner can change games, H2H formats, Tournament Builder templates, Master Game Rulebooks, fee controls,
          monetization, VIP & affiliate settings, Match Rules, Timers & Penalty Ladder or the 50-state mode permissions.
          Switch to Owner in the Demo View Switcher.
        </p>
      </Panel>
    );
  }

  const activeTemplates = db.tournamentTemplates.filter((tpl) => tpl.isActive).length;
  const counts: Record<SubTab, number | undefined> = {
    games: db.games.length,
    tournament: undefined,
    formats: db.h2hFormats.length,
    builder: db.tournamentTemplates.length,
    rulebooks: db.gameRulebooks.length,
    fees: undefined,
    monetization: db.monetization.perks.filter((perk) => perk.enabled).length,
    rules: db.rules.strikeTiers.length,
    states: db.stateCompliance.states.filter((row) => paidModesFor(row).length === 0).length,
  };

  return (
    <div className="adm-settings">
      <EmergencyCircuitBreakersCard role={role} />
      <AiWorkerCard />
      <div className="adm-settings-bar">
        <div className="adm-chip-row" role="tablist" aria-label="Platform settings sections">
          {SUB_TABS.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={sub === item.id}
                className={`adm-chip ${sub === item.id ? 'active' : ''}`}
                onClick={() => {
                  if (item.id === 'builder') setBuilderFocus(null);
                  setSub(item.id);
                }}
              >
                <Icon size={14} /> {item.label}
                {counts[item.id] !== undefined && <em>{counts[item.id]}</em>}
              </button>
            );
          })}
        </div>
        <span className="adm-hint">
          {sub === 'monetization'
            ? db.monetization.updatedAt
              ? `VIP & affiliate settings saved ${relativeTime(db.monetization.updatedAt)} by ${db.monetization.updatedBy}`
              : 'VIP & affiliate settings use default values'
            : sub === 'tournament'
              ? `${db.games.length} titles · Win-and-Advance Single-Elimination brackets only · 1v1 Solo + 2v2 Duo Kill-Race for Warzone, Fortnite & Battlefield 6`
            : sub === 'rules'
              ? db.rules.updatedAt
                ? `Match rules saved ${relativeTime(db.rules.updatedAt)} by ${db.rules.updatedBy}`
                : 'Match rules, timers & penalty ladder use default values'
              : sub === 'rulebooks'
                ? latestRulebookPublication(db)
                  ? `${db.gameRulebooks.length} published rulebook scopes · Master Default Template v${db.rulebookTemplate.version} · last published ${relativeTime(latestRulebookPublication(db))} · logged to staff_audit_logs`
                  : 'Master Game Rulebooks use preloaded defaults · logged to staff_audit_logs'
              : sub === 'builder'
                ? `${activeTemplates} active Win-and-Advance bracket templates · ${db.tournamentTemplates.length} total · logged to staff_audit_logs`
              : sub === 'games' || sub === 'formats'
                ? `${db.games.length} titles · ${db.h2hFormats.length} format cards · ${db.games.filter((game) => game.restrictedTeamsEnabled).length} Restricted Teams option ON · logged to staff_audit_logs`
              : sub === 'states'
                ? db.stateCompliance.updatedAt
                  ? `State permissions saved ${relativeTime(db.stateCompliance.updatedAt)} by ${db.stateCompliance.updatedBy}`
                  : 'State permissions use pre-configured defaults (14 restricted · 36 states + D.C. open)'
                : db.settings.updatedAt
                ? `Fee engine saved ${relativeTime(db.settings.updatedAt)} by ${db.settings.updatedBy}`
                : 'Fee engine uses default values'}
        </span>
      </div>

      {sub === 'games' && <GamesPanel />}
      {sub === 'tournament' && (
        <TournamentRulesPanel
          onOpenBuilder={(gameId) => {
            setBuilderFocus({ gameId, nonce: Date.now() });
            setSub('builder');
          }}
        />
      )}
      {sub === 'formats' && <FormatsPanel />}
      {sub === 'builder' && (
        <TournamentBuilderPanel
          key={builderFocus?.nonce ?? 'builder'}
          initialGame={builderFocus?.gameId}
        />
      )}
      {sub === 'rulebooks' && <MasterRulebooksPanel />}
      {sub === 'fees' && <FeesPanel />}
      {sub === 'monetization' && <MonetizationPanel />}
      {sub === 'rules' && <MatchRulesPanel />}
      {sub === 'states' && <StateCompliancePanel />}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Games manager                                                       */
/* ------------------------------------------------------------------ */

function GamesPanel() {
  const { db, upsertGame } = useApp();
  const [editing, setEditing] = useState<{ draft: GameConfig; isNew: boolean } | null>(null);
  const [toggleTarget, setToggleTarget] = useState<GameConfig | null>(null);

  const nextStatus = toggleTarget?.status === 'active' ? 'maintenance' : 'active';

  return (
    <div className="adm-settings-panel">
      <Panel
        eyebrow="OWNER GAME & H2H FORMAT BUILDER // GAMES"
        title="Games, format cards & Restricted Teams"
        subtitle={`${db.games.length} titles are pre-loaded from the Master Game Catalog across 7 categories — Call of Duty Franchise, Sports & Combat Titles, Tactical, Arena & Extraction Shooters, Battle Royales & Car Soccer, Fighting Games, PC Competitive MOBAs & Tactical, and Mobile & Cross-Platform Casual Titles — with their format cards, rule pills, required gamertag tags and Moderate-Risk (Tier 2) disclaimers. Edit titles, platforms, gamertag type, risk tier, Restricted Teams banned teams/availability or status anytime. Every tournament runs as a Win-and-Advance Single-Elimination bracket: 1v1 or 2v2 Kill-Race for Call of Duty: Warzone, Fortnite and Battlefield 6: Redsec, 1v1 for all Sports and private-match titles. Every change is written to staff_audit_logs.`}
        
        actions={
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setEditing({ draft: blankGame(), isNew: true })}
          >
            <Plus size={15} /> Add New Game
          </button>
        }
      >
        <div className="adm-game-grid">
          {db.games.map((game) => {
            const formats = db.h2hFormats.filter((format) => format.gameId === game.id);
            const battleRoyale = isBattleRoyaleGame(game.id);
            const active = game.status === 'active';
            return (
              <article key={game.id} className={`adm-game-card ${active ? '' : 'is-maint'}`}>
                <div
                  className="adm-game-cover"
                  style={{
                    backgroundImage: `linear-gradient(180deg, rgba(7,9,14,.08) 0%, rgba(7,9,14,.4) 48%, rgba(7,9,14,.95) 100%), url("${gameArt(game)}")`,
                  }}
                >
                  <div className="adm-game-cover-top">
                    <StatusPill tone={active ? 'emerald' : 'amber'}>
                      {active ? 'ACTIVE' : 'MAINTENANCE'}
                    </StatusPill>
                    <span className="adm-game-genre">{game.genre}</span>
                  </div>
                  <div className="adm-game-cover-title">
                    <strong>{game.name}</strong>
                    <em>/{game.slug}</em>
                  </div>
                </div>
                <div className="adm-game-body">
                  <div className="adm-tag-row">
                    {game.platforms.map((platform) => (
                      <span key={platform} className="adm-mini-tag">
                        {platform}
                      </span>
                    ))}
                  </div>
                  <ul className="adm-editor-facts compact">
                    <li>
                      <span>Gamertag</span>
                      <strong>{ACCOUNT_META[game.gamertagType]?.label ?? game.gamertagType}</strong>
                    </li>
                    <li>
                      <span>Category</span>
                      <strong>{game.category || 'Custom'}</strong>
                    </li>
                    <li>
                      <span>Risk tier</span>
                      <strong>
                        {game.riskTier === 2
                          ? 'Moderate-Risk (Tier 2) · publisher disclaimer ON'
                          : 'Standard-Risk (Tier 1)'}
                      </strong>
                    </li>
                    <li>
                      <span>Twitch category</span>
                      <strong>{game.twitchCategoryId || 'Not set'}</strong>
                    </li>
                    <li>
                      <span>H2H formats</span>
                      <strong>{formats.length ? `${formats.length} configured` : 'Fallback defaults'}</strong>
                    </li>
                    <li>
                      <span>Tournaments</span>
                      <strong>
                        {battleRoyale
                          ? '1v1 Solo & 2v2 Duo Kill-Race Brackets · Win & Move On'
                          : '1v1 Win-and-Advance Single-Elimination Bracket'}
                      </strong>
                    </li>
                    <li>
                      <span>Restricted Teams</span>
                      <strong title={(game.restrictedTeams ?? []).join(', ')}>
                        {game.restrictedTeamsEnabled
                          ? (game.restrictedTeams?.length ?? 0) > 0
                            ? `Option ON · ${game.restrictedTeams.length} banned team${game.restrictedTeams.length === 1 ? '' : 's'}`
                            : 'Option ON · list empty'
                          : 'Option OFF'}
                      </strong>
                    </li>
                  </ul>
                  {(game.restrictedTeams?.length ?? 0) > 0 && (
                    <p className="adm-hint">
                      <strong>Restricted Teams list:</strong> {game.restrictedTeams.join(' · ')}
                    </p>
                  )}
                  <footer className="adm-card-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => setEditing({ draft: game, isNew: false })}
                    >
                      <Pencil size={14} /> Edit
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setToggleTarget(game)}
                    >
                      {active ? (
                        <>
                          <Wrench size={14} /> Put in Maintenance
                        </>
                      ) : (
                        <>
                          <CheckCircle2 size={14} /> Set Active
                        </>
                      )}
                    </button>
                  </footer>
                </div>
              </article>
            );
          })}
        </div>
      </Panel>

      {editing && (
        <GameEditor
          key={editing.draft.id || 'new-game'}
          initial={editing.draft}
          isNew={editing.isNew}
          onClose={() => setEditing(null)}
        />
      )}

      <ReasonDialog
        open={toggleTarget !== null}
        title={
          toggleTarget
            ? nextStatus === 'maintenance'
              ? `Put ${toggleTarget.name} into Maintenance?`
              : `Set ${toggleTarget.name} Active?`
            : ''
        }
        description={
          toggleTarget
            ? nextStatus === 'maintenance'
              ? 'Players can no longer see or create matches for this title in the lobby, Quick Match or match creator. Existing matches are unaffected.'
              : 'The title returns to the Player Lobby and Match Creator immediately.'
            : ''
        }
        confirmLabel={nextStatus === 'maintenance' ? 'Enter maintenance' : 'Set active'}
        tone={nextStatus === 'maintenance' ? 'danger' : 'primary'}
        onConfirm={(reason) => {
          if (!toggleTarget) return null;
          const result = upsertGame({ ...toggleTarget, status: nextStatus }, reason);
          return result.ok ? null : result.error ?? 'Could not update the game status.';
        }}
        onClose={() => setToggleTarget(null)}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Fees & wallet limits                                                */
/* ------------------------------------------------------------------ */

type FeeKey =
  | 'h2hFeePct'
  | 'tournamentFeePct'
  | 'achFeePct'
  | 'achFeeCap'
  | 'minDeposit'
  | 'minWithdrawal'
  | 'freeMonthlyWithdrawals'
  | 'extraWithdrawalFee'
  | 'highDollarPayoutThreshold'
  | 'maxDeposit';

const FEE_FIELDS: Array<[FeeKey, string]> = [
  ['h2hFeePct', 'H2H Platform Fee'],
  ['tournamentFeePct', 'Tournament Platform Fee'],
  ['achFeePct', 'ACH Deposit Fee'],
  ['achFeeCap', 'ACH Fee Cap'],
  ['minDeposit', 'Minimum Deposit'],
  ['minWithdrawal', 'Minimum Withdrawal'],
  ['freeMonthlyWithdrawals', 'Free Monthly Withdrawals'],
  ['extraWithdrawalFee', 'Extra Withdrawal Fee'],
  ['highDollarPayoutThreshold', 'Owner Approval Threshold'],
  ['maxDeposit', 'Maximum Deposit'],
];

function FeeControl({
  label,
  hint,
  value,
  min,
  max,
  step,
  prefix,
  suffix,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  prefix?: string;
  suffix?: string;
  onChange: (value: number) => void;
}) {
  const safe = Number.isFinite(value) ? value : min;
  const fmt = (v: number) => `${prefix ?? ''}${v}${suffix ?? ''}`;
  return (
    <div className="adm-fee-control">
      <div className="adm-fee-head">
        <div>
          <strong>{label}</strong>
          {hint && <span>{hint}</span>}
        </div>
        <div className="adm-fee-value">
          {prefix && <i>{prefix}</i>}
          <input
            className="field-input"
            type="number"
            min={min}
            max={max}
            step={step}
            value={value}
            onChange={(event) => onChange(event.target.value === '' ? 0 : Number(event.target.value))}
            aria-label={`${label} value`}
          />
          {suffix && <em>{suffix}</em>}
        </div>
      </div>
      <input
        className="adm-range"
        type="range"
        min={min}
        max={max}
        step={step}
        value={Math.min(max, Math.max(min, safe))}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label={`${label} slider`}
      />
      <div className="adm-range-scale">
        <span>{fmt(min)}</span>
        <span>{fmt(max)}</span>
      </div>
    </div>
  );
}

function FeesPanel() {
  const { db, savePlatformSettings } = useApp();
  const [draft, setDraft] = useState<PlatformSettings>({ ...db.settings });
  const [dialogOpen, setDialogOpen] = useState(false);

  const set = (patch: Partial<PlatformSettings>) => setDraft((prev) => ({ ...prev, ...patch }));

  const changes = FEE_FIELDS.filter(([key]) => Number(draft[key]) !== Number(db.settings[key]));
  const dirty = changes.length > 0;

  const pot = h2hPot(100);
  const h2hFee = h2hFeeAmount(pot, draft);
  const h2hNet = h2hNetPayout(pot, draft);
  const tour = tournamentFinance(10, 50, draft);
  const ach100 = achDepositFee(100, draft);
  const ach1000 = achDepositFee(1000, draft);

  const reset = () => setDraft({ ...db.settings });
  const resetDefaults = () =>
    setDraft((prev) => ({
      ...DEFAULT_PLATFORM_SETTINGS,
      updatedAt: prev.updatedAt,
      updatedBy: prev.updatedBy,
    }));

  return (
    <div className="adm-fees">
      <div className="adm-fee-grid">
        <Panel
          eyebrow="H2H & TOURNAMENT FEES"
          title="Platform fees"
          subtitle="Applied live to match creator previews, prize pools, prizes, tournament pools and prize breakdowns."
        >
          <div className="adm-fee-live">
            <span>
              <em>H2H preview</em>
              <strong>
                $100 entry → {money(pot)} prize pool → fee {money(h2hFee)} → winner {money(h2hNet)}
              </strong>
            </span>
            <span>
              <em>Tournament preview</em>
              <strong>
                10 entrants × $50 = {money(tour.gross)} → fee {money(tour.fee)} ({pctLabel(draft.tournamentFeePct)}) →
                pool {money(tour.pool)}
              </strong>
            </span>
          </div>
          <FeeControl
            label="H2H Platform Fee"
            hint="Default 10%. Taken from the head-to-head prize pool."
            value={draft.h2hFeePct}
            min={0}
            max={30}
            step={0.5}
            suffix="%"
            onChange={(value) => set({ h2hFeePct: value })}
          />
          <FeeControl
            label="Tournament Platform Fee"
            hint="Default 10%. Pool = entrants × entry fee × (1 − fee) — 90% of entry fees goes to winners."
            value={draft.tournamentFeePct}
            min={0}
            max={40}
            step={0.5}
            suffix="%"
            onChange={(value) => set({ tournamentFeePct: value })}
          />
        </Panel>

        <Panel
          eyebrow="GOCARDLESS ACH DEPOSITS"
          title="Deposit fee & limits"
          subtitle="Applied to deposit fee quotes, receipts and the minimum ACH deposit gate."
        >
          <div className="adm-fee-live">
            <span>
              <em>ACH fee preview</em>
              <strong>
                $100 deposit → fee {money(ach100)} · $1,000 deposit → fee {money(ach1000)} (capped at{' '}
                {money(draft.achFeeCap)})
              </strong>
            </span>
          </div>
          <FeeControl
            label="GoCardless ACH Deposit Fee"
            hint="Default 0.5% of the deposit."
            value={draft.achFeePct}
            min={0}
            max={5}
            step={0.05}
            suffix="%"
            onChange={(value) => set({ achFeePct: value })}
          />
          <FeeControl
            label="ACH Fee Cap"
            hint="Default $5.00 maximum fee per deposit."
            value={draft.achFeeCap}
            min={0}
            max={50}
            step={0.5}
            prefix="$"
            onChange={(value) => set({ achFeeCap: value })}
          />
          <FeeControl
            label="Minimum Deposit"
            hint="Default $10. Lower deposits are blocked in the deposit modal."
            value={draft.minDeposit}
            min={5}
            max={500}
            step={1}
            prefix="$"
            onChange={(value) => set({ minDeposit: value })}
          />
        </Panel>

        <Panel
          eyebrow="WALLET & WITHDRAWAL CONTROLS"
          title="Withdrawal limits"
          subtitle="Applied to the withdraw modal, fee allowance and withdrawal approval workflow."
        >
          <FeeControl
            label="Minimum Withdrawal"
            hint="Default $0.00 — any positive amount up to Available Cash can be withdrawn."
            value={draft.minWithdrawal}
            min={0}
            max={500}
            step={1}
            prefix="$"
            onChange={(value) => set({ minWithdrawal: value })}
          />
          <FeeControl
            label="Free Monthly Withdrawals"
            hint="Default 1 per month. Later withdrawals pay the extra fee."
            value={draft.freeMonthlyWithdrawals}
            min={0}
            max={10}
            step={1}
            suffix="/month"
            onChange={(value) => set({ freeMonthlyWithdrawals: Math.round(value) })}
          />
          <FeeControl
            label="Extra Withdrawal Fee"
            hint="Charged after the free monthly allowance."
            value={draft.extraWithdrawalFee}
            min={0}
            max={25}
            step={0.5}
            prefix="$"
            onChange={(value) => set({ extraWithdrawalFee: value })}
          />
        </Panel>

        <Panel
          eyebrow="TREASURY GUARDRAILS"
          title="Withdrawal & deposit ceilings"
          subtitle="High-dollar withdrawals route to the Owner for final approval."
        >
          <FeeControl
            label="Owner Approval Threshold"
            hint="Default $250. Manager approvals above this go to the Owner."
            value={draft.highDollarPayoutThreshold}
            min={0}
            max={10000}
            step={25}
            prefix="$"
            onChange={(value) => set({ highDollarPayoutThreshold: value })}
          />
          <FeeControl
            label="Maximum Deposit"
            hint="Upper limit for a single ACH deposit."
            value={draft.maxDeposit}
            min={5}
            max={25000}
            step={100}
            prefix="$"
            onChange={(value) => set({ maxDeposit: value })}
          />
          <p className="adm-hint">
            Ranges: H2H 0–30% · Tournament 0–40% · ACH 0–5% · cap $0–$50 · minimums $5–$500 · withdrawals
            0–10/month. Invalid values are rejected on save.
          </p>
        </Panel>
      </div>

      <div className="glass-panel adm-fee-save">
        <div>
          <span className="eyebrow">UNSAVED CHANGES // {changes.length}</span>
          <strong>
            {dirty
              ? changes.map(([key, label]) => `${label}: ${db.settings[key]} → ${draft[key]}`).join(' · ')
              : 'Fee engine matches the live platform settings.'}
          </strong>
          <em>
            {db.settings.updatedAt
              ? `Last saved ${relativeTime(db.settings.updatedAt)} by ${db.settings.updatedBy}`
              : 'No saved changes yet'}
          </em>
        </div>
        <div className="adm-fee-save-actions">
          <button type="button" className="btn btn-ghost" onClick={reset} disabled={!dirty}>
            <RotateCcw size={15} /> Discard
          </button>
          <button type="button" className="btn btn-ghost" onClick={resetDefaults}>
            <RotateCcw size={15} /> Load defaults
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => setDialogOpen(true)}
            disabled={!dirty}
          >
            <Save size={15} /> Save Fee Engine
          </button>
        </div>
      </div>

      {changes.length > 0 && (
        <p className="adm-hint adm-fee-warning">
          <AlertTriangle size={13} /> Unsaved changes: review the diff above, then save with an audit reason to apply
          them live.
        </p>
      )}

      <ReasonDialog
        open={dialogOpen}
        title="Save platform fees & wallet controls"
        description={
          dirty
            ? `This updates ${changes.length} live setting${changes.length === 1 ? '' : 's'} across the lobby, match creator, deposits, withdrawals and tournament pools.`
            : ''
        }
        confirmLabel="Save & apply live"
        onConfirm={(reason) => {
          const result = savePlatformSettings(draft, reason);
          return result.ok ? null : result.error ?? 'Could not save the platform settings.';
        }}
        onClose={() => setDialogOpen(false)}
      />
    </div>
  );
}
