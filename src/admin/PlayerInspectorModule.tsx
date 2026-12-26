import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  BadgeCheck,
  Ban,
  CalendarDays,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Crown,
  ExternalLink,
  FileText,
  Fingerprint,
  Gamepad2,
  Link2,
  Lock,
  RefreshCw,
  ScrollText,
  Save,
  Search,
  ShieldAlert,
  ShieldCheck,
  Swords,
  Trophy,
  Tv,
  UserRound,
  UserX,
  Wallet,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { MOCK_PLAYERS } from '../data/seed';
import { buildDemoDisciplineLogs, summarizeDisciplineLogs } from '../lib/playerIntegrity';
import { computeWithdrawalEligibilityQuote } from '../lib/withdrawals';
import {
  CREATOR_COMPLIMENTARY_VIP_PLAN,
  CREATOR_LEDGER_LABEL,
  CREATOR_PAYOUT_DEFAULT_PCT,
  CREATOR_PAYOUT_MAX_PCT,
  CREATOR_PAYOUT_MIN_PCT,
  CREATOR_PAYOUT_STEP_PCT,
  creatorCommissionsForYear,
  creatorLifetimeCommissions,
  creatorLink,
  creatorPartnerForUser,
  creatorPayoutPct,
  creatorRateBadgeLabel,
  creatorReferredPlayers,
  isValidCreatorPayoutPct,
} from '../lib/creatorProgram';
import { w9RowFor } from '../lib/treasury';
import { can, ROLE_META } from '../lib/rbac';
import { formatDateTime, formatWinRate, money, round2 } from '../lib/format';
import {
  fetchStaffCreatorCommissionLedger,
  fetchStaffPlayerInspector,
  issueStaffPlayerDiscipline,
  searchStaffPlayers,
  type BanRiskLevel,
  type DisciplineAction,
  type DisciplineLogItem,
  type MatchAuditItem,
  type PlayerDisciplineSummary,
  type PlayerInspectorData,
  type StaffSearchResult,
  type WithdrawalBreakdown,
} from '../lib/playerProfile';
import {
  fetchStaffCreatorAffiliates,
  fetchStaffPlayerTermsEsign,
  staffSaveCreatorPartnerTermsLive,
  type LiveStaffCreatorAffiliates,
} from '../lib/backend';
import type { AppDatabase, StaffRole, TermsEsignStaffRecord } from '../types';

function utcStamp(value: string | null | undefined): string {
  if (!value) return '—';
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  return `${new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')}`;
}

interface DemoOverride {
  logs: DisciplineLogItem[];
  accountStatus?: string;
  suspendedUntil?: string | null;
  bannedAt?: string | null;
}

function safeDate(value: string | null | undefined): string {
  if (!value) return '—';
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? formatDateTime(ms) : '—';
}

function riskTone(level: BanRiskLevel | string): 'clean' | 'warning' | 'danger' {
  if (level === 'clean') return 'clean';
  if (level === 'warning') return 'warning';
  return 'danger';
}

type InfractionCategory = 'standard' | 'confirmed_cheating';

const CONFIRMED_CHEATING_LABEL = 'Confirmed Cheating / Hacking (Immediate Permanent Ban Recommendation)';
const CONFIRMED_CHEATING_MARKER = `[${CONFIRMED_CHEATING_LABEL}]`;

/** Confirmed cheating elevates the UI ban-risk badge to critical without changing the numeric count rules. */
function isConfirmedCheatingLog(item: DisciplineLogItem): boolean {
  if (item.metadata) {
    if (item.metadata.confirmed_cheating === true) return true;
    if (item.metadata.category === 'confirmed_cheating') return true;
  }
  if (typeof item.notes === 'string' && item.notes.includes(CONFIRMED_CHEATING_LABEL)) return true;
  return /confirmed cheating\s*\/\s*hacking/i.test(item.infraction_type);
}

const DISCIPLINE_NOTES_MAX = 1000;

/** Keeps the live notes payload (marker + user notes) within the DB 1000-character check. */
function composeDisciplineNotes(marker: string, userNotes: string, fallback: string): string {
  const body = userNotes.trim() || fallback;
  const text = [marker, body].filter(Boolean).join(' ');
  return text.length > DISCIPLINE_NOTES_MAX ? text.slice(0, DISCIPLINE_NOTES_MAX).trimEnd() : text;
}

/* ------------------------------------------------------------------ */
/* Sandbox preview builders (used only when no live staff session)    */
/* ------------------------------------------------------------------ */

function demoDirectory(db: AppDatabase): StaffSearchResult[] {
  const created = new Date().toISOString();
  const p = db.profile;
  const rows: StaffSearchResult[] = [
    {
      id: p.id,
      username: p.username,
      display_name: p.username,
      avatar_url: null,
      in_game_gamertag: p.gamertag,
      twitch_login: p.twitchHandle ?? null,
      twitch_user_id: p.twitchUserId ?? null,
      email: p.email,
      created_at: new Date(p.createdAt ?? Date.now() - 186 * 86_400_000).toISOString(),
      role: p.role,
      account_status: p.status ?? 'active',
      skill_rating: p.sr,
      wins: p.wins,
      losses: p.losses,
      vip_active: db.membership.active,
    },
  ];
  for (const m of MOCK_PLAYERS) {
    const mockPartner = creatorPartnerForUser(db, m.id);
    const mockCompVip = Boolean(mockPartner?.status === 'active' && mockPartner.complimentaryVip !== false);
    rows.push({
      id: m.id,
      username: m.username,
      display_name: m.username,
      avatar_url: null,
      in_game_gamertag: m.gamertag,
      twitch_login: m.twitchHandle ?? m.username,
      twitch_user_id: m.twitchHandle ? `demo-${m.id}` : null,
      email: `${m.username.toLowerCase()}@sandbox.vanta`,
      created_at: created,
      role: 'player',
      account_status: 'active',
      skill_rating: m.sr,
      wins: m.wins,
      losses: m.losses,
      vip_active: mockCompVip,
    });
  }
  return rows;
}

function demoInspector(db: AppDatabase, entry: StaffSearchResult, override?: DemoOverride): PlayerInspectorData {
  const own = entry.id === db.profile.id;
  const mock = MOCK_PLAYERS.find((m) => m.id === entry.id);
  const logs = [...(override?.logs ?? []), ...buildDemoDisciplineLogs(db, entry)].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
  );
  const discipline = summarizeDisciplineLogs(logs);
  const quote = computeWithdrawalEligibilityQuote(db, entry.id);
  const wins = own ? db.profile.wins : mock?.wins ?? entry.wins;
  const losses = own ? db.profile.losses : mock?.losses ?? entry.losses;
  const completed = own ? db.matches.filter((m) => m.status === 'completed' && m.result) : [];
  const mockPending = own
    ? 0
    : db.withdrawals
        .filter(
          (item) =>
            (item.playerId ?? db.profile.id) === entry.id &&
            ['Pending Review', 'Pending Owner Approval', 'Approved'].includes(item.status),
        )
        .reduce((sum, item) => sum + Math.max(0, item.amount), 0);
  const totalEarnings = own
    ? db.transactions
        .filter(
          (t) =>
            t.type === 'winnings' &&
            t.status === 'Completed' &&
            (!t.playerId || t.playerId === db.profile.id),
        )
        .reduce((sum, t) => sum + Math.max(0, t.amount), 0)
    : Math.round((quote.available + mockPending) * 100) / 100;
  const available = quote.available;
  const playCredits = own ? db.wallet.playCredits : 0;
  const lockedEscrow = own
    ? db.matches
        .filter((m) => ['open', 'in_progress', 'awaiting_confirmation'].includes(m.status))
        .reduce((sum, m) => sum + (m.status === 'in_progress' ? m.entryFee : 0), 0)
    : 0;
  const w9Threshold = db.settings.irsW9Threshold ?? db.treasury?.w9Threshold ?? 2000;
  const currentYear = new Date().getFullYear();
  const standardAffiliateYtd = round2(
    db.affiliate.commissions
      .filter(
        (item) =>
          item.status === 'Credited' &&
          new Date(item.createdAt).getFullYear() === currentYear &&
          (own || db.affiliate.friends.some((friend) => friend.id === item.friendId)),
      )
      .reduce((sum, item) => sum + item.amount, 0),
  );
  const creatorYtd = creatorCommissionsForYear(db, entry.id, currentYear);
  const w9Row = w9RowFor(db, entry.id);
  const creatorLedger = db.transactions
    .filter(
      (t) =>
        (t.reference?.startsWith('creator-commission:') ||
          (t.title.startsWith('Creator ') && t.title.includes('Match Commission') && t.title.includes('0x Play-Through'))) &&
        t.status === 'Completed' &&
        (t.playerId ?? db.profile.id) === entry.id,
    )
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 6)
    .map((t) => ({
      id: t.id,
      title: t.title,
      amount: t.amount,
      detail: t.detail,
      created_at: new Date(t.createdAt).toISOString(),
    }));
  const withdrawal: WithdrawalBreakdown = {
    amount: quote.available,
    legal_name: own ? db.profile.legalName : entry.display_name || entry.username,
    fee: quote.nextFee,
    net: quote.net,
    min_withdrawal: quote.minWithdrawal,
    extra_withdrawal_fee: db.settings.extraWithdrawalFee,
    free_monthly_withdrawals: quote.freeMonthlyAllowance,
    allowance: quote.allowance,
    free_remaining: quote.freeRemaining,
    used_this_month: quote.usedThisMonth,
    available_balance: quote.available,
    play_credits_balance: playCredits,
    is_vip: quote.isVip,
    tax_year: currentYear,
    w9_threshold: w9Threshold,
    net_winnings: own ? totalEarnings : 0,
    affiliate_commissions: round2(standardAffiliateYtd + creatorYtd),
    creator_commissions: creatorYtd,
    creator_commission_cash: quote.creatorCommissionCash,
    w9_on_file: w9Row?.hasW9 ?? (own ? db.profile.kycStatus === 'verified' : false),
    w9_required: w9Row?.w9Required ?? false,
    eligible_for_request: quote.eligible,
    block_reason: quote.blockReason,
    geo_eligible: true,
    geo_state: own ? db.profile.stateCode ?? 'CA' : null,
    geo_block_reason: null,
  };

  const matchAudit: MatchAuditItem[] = own
    ? db.matches
        .filter((m) => m.status === 'completed' || m.status === 'disputed' || m.status === 'cancelled' || m.status === 'expired')
        .slice(0, 12)
        .map((m) => {
          const opp = MOCK_PLAYERS.find((pl) => pl.id === m.opponentId);
          const game = db.games.find((g) => g.id === m.game);
          const status = m.status === 'completed' ? 'COMPLETED' : m.status === 'disputed' ? 'DISPUTED' : m.status === 'expired' ? 'FORFEIT' : 'VOIDED';
          const cases = db.disputes
            .filter((d) => d.matchId === m.id)
            .map((d) => ({
              id: d.id,
              source: 'legacy_dispute',
              case_type: 'legacy_dispute',
              status: d.status,
              reason: d.reason,
              resolution: d.resolution ?? null,
              created_at: new Date(d.openedAt).toISOString(),
            }));
          return {
            id: m.id,
            match_id: m.id,
            match_type: 'H2H',
            tournament_id: null,
            tournament_match_id: null,
            tournament_title: null,
            opponent_username: opp?.username ?? 'Opponent',
            game_id: m.game,
            game_title: game?.name ?? m.game,
            format: m.format,
            status,
            result: m.result === 'win' ? 'WIN' : m.result === 'loss' ? 'LOSS' : m.status === 'cancelled' ? 'VOID' : 'DRAW',
            entry_fee: m.entryFee,
            payout: m.result === 'win' ? m.netPayout : 0,
            score_own: m.myScore,
            score_opponent: m.oppScore,
            primary_label: 'Score',
            ai_verified: false,
            ai_readings: null,
            blind_submissions:
              m.myScore !== null && m.oppScore !== null
                ? [
                    {
                      player_slot: 'player1',
                      round_no: 0,
                      phase: 'primary',
                      claim_1: m.myScore,
                      claim_2: m.oppScore,
                      claim_damage: null,
                      submitted_at: new Date(m.reportSubmittedAt ?? m.createdAt).toISOString(),
                    },
                  ]
                : [],
            clips: [],
            ledger_entries: db.transactions
              .filter(
                (t) =>
                  t.reference === m.id ||
                  ((t.reference?.startsWith('creator-commission:') ||
                    (t.title.startsWith('Creator ') && t.title.includes('Match Commission') && t.title.includes('0x Play-Through'))) &&
                    (t.reference?.includes(`:${m.id}:`) ||
                      (m.roomCode ? t.detail.includes(`Match ${m.roomCode}`) : false))),
              )
              .map((t) => ({
                id: t.id,
                type: t.type,
                amount: t.amount,
                status: t.status,
                reference: t.reference ?? null,
                title: t.title,
                detail: t.detail,
                metadata:
                  t.reference?.startsWith('creator-commission:') ||
                  (t.title.startsWith('Creator ') && t.title.includes('Match Commission') && t.title.includes('0x Play-Through'))
                    ? { creator_program: true, play_through: 0, bucket: 'available_cash' }
                    : null,
                created_at: new Date(t.createdAt).toISOString(),
              })),
            dispute_cases: cases,
            created_at: new Date(m.createdAt).toISOString(),
            occurred_at: new Date(m.createdAt).toISOString(),
          };
        })
    : [];

  const created = new Date(entry.created_at).toISOString();
  return {
    profile: {
      id: entry.id,
      username: entry.username,
      display_name: entry.display_name,
      avatar_url: entry.avatar_url,
      created_at: created,
      skill_rating: entry.skill_rating,
      mmr_rating: entry.skill_rating,
      account_level: 1,
      in_game_gamertag: entry.in_game_gamertag,
      twitch_login: entry.twitch_login,
      twitch_username: entry.twitch_login,
      twitch_user_id: entry.twitch_user_id,
      twitch_connected: Boolean(entry.twitch_user_id),
      twitch_avatar_url: null,
      twitch_broadcaster_type: entry.twitch_login ? 'affiliate' : null,
      twitch_account_created_at: null,
      vip_active: entry.vip_active,
      vip_plan: entry.vip_active
        ? creatorPartnerForUser(db, entry.id)?.status === 'active' &&
          creatorPartnerForUser(db, entry.id)?.complimentaryVip !== false
          ? CREATOR_COMPLIMENTARY_VIP_PLAN
          : db.monetization.tierName || 'VIP Pass'
        : null,
      wins,
      losses,
      win_rate: wins + losses > 0 ? Math.round((wins / (wins + losses)) * 1000) / 10 : 0,
      win_streak: mock?.recentForm.findIndex((f) => f !== 'W') === 0 ? 0 : (mock?.recentForm.findIndex((f) => f !== 'W') ?? 0),
      total_earnings: totalEarnings,
      per_game_stats: [],
      email: entry.email,
      role: entry.role,
      staff_status: 'active',
      account_status: override?.accountStatus ?? entry.account_status,
      suspended_until: override?.suspendedUntil ?? null,
      banned_at: override?.bannedAt ?? null,
      false_report_strikes: own ? db.profile.falseReportStrikes ?? 0 : 0,
      fair_play_score: 100,
      kyc_status: own ? db.profile.kycStatus : 'unverified',
      state_code: own ? db.profile.stateCode : null,
      gamertag_history: [{ gamertag: entry.in_game_gamertag ?? '', replaced_at: created }],
      device_fingerprint: null,
      multi_account_flags: [],
      linked_accounts_on_device: [],
      twitch_scopes: [],
      twitch_token_updated_at: null,
      vip_renews_at: null,
    },
    wallet: {
      available_balance: available,
      play_credits_balance: playCredits,
      pending_ach_balance: own ? db.wallet.pendingAch : 0,
      locked_escrow_balance: lockedEscrow,
      currency: 'USD',
      withdrawals_this_month: quote.usedThisMonth,
      withdrawal_month_key: own ? db.wallet.withdrawalMonthKey : '',
      // Sandbox demo: Total Won = Already Paid/Pending + Available ($1,010.00 = $680.00 + $330.00).
      pending_withdrawals: own
        ? Math.max(0, Math.round((totalEarnings - available) * 100) / 100)
        : Math.round(mockPending * 100) / 100,
    },
    totals: {
      total_wagered: completed.reduce((sum, m) => sum + m.entryFee, 0),
      total_won: totalEarnings,
      total_refunded: own ? db.transactions.filter((t) => t.type === 'refund' && t.status === 'Completed').reduce((sum, t) => sum + Math.abs(t.amount), 0) : 0,
      total_lost: 0,
      pending_escrow: lockedEscrow,
      available_withdrawable: available,
    },
    withdrawal,
    discipline,
    match_audit: matchAudit,
    creator_commission_ledger: creatorLedger,
    terms_esign: own
      ? {
          onboarding_completed: db.profile.onboarding_completed === true,
          accepted_terms_version: db.profile.accepted_terms_version ?? null,
          accepted_terms_at:
            typeof db.profile.accepted_terms_at === 'number'
              ? new Date(db.profile.accepted_terms_at).toISOString()
              : db.profile.accepted_terms_at ?? null,
          terms_esign_signature: db.profile.terms_esign_signature ?? null,
          terms_esign_ip: db.profile.terms_esign_ip ?? null,
          signed_legal_name:
            db.profile.verified_legal_name || db.profile.legalName || db.profile.username,
          signature_history: (db.profile.terms_signature_history ?? []).map((item) => ({
            version: item.version,
            signature: item.signature,
            signed_at: new Date(item.signedAt).toISOString(),
            ip: item.ip,
            legal_name: item.legalName,
          })),
        }
      : null,
    audit_log_id: 0,
  };
}

/* ------------------------------------------------------------------ */
/* Small presentational pieces                                         */
/* ------------------------------------------------------------------ */

function SectionCard({
  icon: Icon,
  eyebrow,
  title,
  children,
  className = '',
}: {
  icon: LucideIcon;
  eyebrow: string;
  title: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`glass-panel pi-card ${className}`}>
      <header className="pi-card-head">
        <span className="pi-card-icon">
          <Icon size={16} />
        </span>
        <div>
          <span className="eyebrow">{eyebrow}</span>
          <h3>{title}</h3>
        </div>
      </header>
      {children}
    </section>
  );
}

function MatchAuditRow({ match }: { match: MatchAuditItem }) {
  const [open, setOpen] = useState(false);
  const statusTone =
    match.status === 'COMPLETED'
      ? 'completed'
      : match.status === 'DISPUTED'
        ? 'disputed'
        : match.status === 'FORFEIT'
          ? 'forfeit'
          : match.status === 'VOIDED'
            ? 'voided'
            : 'live';
  const score =
    match.score_own !== null || match.score_opponent !== null
      ? `${match.score_own ?? '—'} – ${match.score_opponent ?? '—'}`
      : '—';
  const ai = match.ai_readings;
  return (
    <article className={`pi-match ${open ? 'is-open' : ''}`}>
      <button type="button" className="pi-match-summary" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className={`pi-status-badge st-${statusTone}`}>{match.status}</span>
        <span className="pi-match-type">
          {match.match_type === 'TOURNAMENT' ? <Trophy size={12} /> : <Swords size={12} />}
          {match.match_type === 'TOURNAMENT' ? 'BRACKET' : 'H2H'}
        </span>
        <span className="pi-match-main">
          <strong>{match.game_title}</strong>
          <em>
            {match.format} · vs {match.opponent_username || 'Opponent'}
            {match.tournament_title ? ` · ${match.tournament_title}` : ''}
          </em>
        </span>
        <span className="pi-match-metrics">
          <b>{score}</b>
          <em>{match.result}</em>
          <em>{money(Number(match.payout) || 0)} payout</em>
        </span>
        {match.ai_verified && (
          <span className="pi-ai-badge" title="AI verified settlement">
            <ShieldCheck size={11} /> AI Verified
          </span>
        )}
        {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
      </button>
      {open && (
        <div className="pi-match-detail">
          <div className="pi-detail-grid">
            <div>
              <span className="pi-mini-label">MATCH ID</span>
              <code>{match.match_type === 'TOURNAMENT' ? `${match.tournament_id}:${match.tournament_match_id}` : match.match_id}</code>
            </div>
            <div>
              <span className="pi-mini-label">PLAYED</span>
              <strong>{safeDate(match.occurred_at)}</strong>
            </div>
            <div>
              <span className="pi-mini-label">ENTRY FEE</span>
              <strong>{money(Number(match.entry_fee) || 0)}</strong>
            </div>
            <div>
              <span className="pi-mini-label">SETTLEMENT</span>
              <strong>{ai?.resolution_rule || '—'}</strong>
            </div>
            <div>
              <span className="pi-mini-label">AI CONFIDENCE</span>
              <strong>{ai?.ai_confidence !== null && ai?.ai_confidence !== undefined ? `${Math.round(Number(ai.ai_confidence) * 100)}%` : '—'}</strong>
            </div>
            <div>
              <span className="pi-mini-label">RESULT</span>
              <strong>{match.result}</strong>
            </div>
          </div>

          <div className="pi-detail-columns">
            <div className="pi-subpanel">
              <span className="eyebrow">BLIND SUBMISSIONS (PLAYER CLAIMS)</span>
              {match.blind_submissions.length === 0 ? (
                <p className="pi-muted">No blind score submissions recorded.</p>
              ) : (
                <ul className="pi-blind-list">
                  {match.blind_submissions.map((b, i) => (
                    <li key={`${b.player_slot}-${b.round_no}-${b.phase}-${i}`}>
                      <span className={`pi-slot-tag slot-${b.player_slot === 'player1' ? 'p1' : 'p2'}`}>
                        {b.player_slot === 'player1' ? 'Player 1' : 'Player 2'}
                      </span>
                      <span>
                        {b.phase} · round {b.round_no + 1}
                      </span>
                      <strong className="mono">
                        Claim 1: {b.claim_1 ?? '—'} · Claim 2: {b.claim_2 ?? '—'}
                        {b.claim_damage !== null && b.claim_damage !== undefined ? ` · Damage: ${b.claim_damage}` : ''}
                      </strong>
                      <em>{safeDate(b.submitted_at)}</em>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="pi-subpanel">
              <span className="eyebrow">AI OCR READINGS</span>
              {ai && ai.settlement_id ? (
                <div className="pi-ai-grid">
                  <div>
                    <span>Player 1 {ai.primary_label || 'primary'}</span>
                    <strong>{ai.player1_primary ?? '—'}</strong>
                  </div>
                  <div>
                    <span>Player 2 {ai.primary_label || 'primary'}</span>
                    <strong>{ai.player2_primary ?? '—'}</strong>
                  </div>
                  <div>
                    <span>Player 1 damage</span>
                    <strong>{ai.player1_damage ?? '—'}</strong>
                  </div>
                  <div>
                    <span>Player 2 damage</span>
                    <strong>{ai.player2_damage ?? '—'}</strong>
                  </div>
                  <div>
                    <span>Status</span>
                    <strong>{ai.settlement_status || '—'}</strong>
                  </div>
                  <div>
                    <span>Rule</span>
                    <strong>{ai.resolution_rule || '—'}</strong>
                  </div>
                </div>
              ) : (
                <p className="pi-muted">No AI settlement row linked to this match yet.</p>
              )}
            </div>
          </div>

          <div className="pi-detail-columns">
            <div className="pi-subpanel">
              <span className="eyebrow">PAYOUT / ENTRY LEDGER ENTRIES</span>
              {match.ledger_entries.length === 0 ? (
                <p className="pi-muted">No linked ledger entries.</p>
              ) : (
                <ul className="pi-ledger-list">
                  {match.ledger_entries.map((l) => (
                    <li key={l.id}>
                      <span className="pi-ledger-type">{l.type.replace(/_/g, ' ')}</span>
                      <strong className={`mono ${Number(l.amount) < 0 ? 'neg' : 'pos'}`}>
                        {Number(l.amount) < 0 ? '-' : '+'}
                        {money(Math.abs(Number(l.amount) || 0))}
                      </strong>
                      <span className={`pi-ledger-status ${l.status === 'posted' ? 'ok' : ''}`}>{l.status}</span>
                      <em>{l.title || l.detail || '—'}</em>
                      <code>{l.reference || '—'}</code>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="pi-subpanel">
              <span className="eyebrow">LINKED DISPUTE CASES</span>
              {match.dispute_cases.length === 0 ? (
                <p className="pi-muted">No dispute cases linked to this match.</p>
              ) : (
                <ul className="pi-case-list">
                  {match.dispute_cases.map((c) => (
                    <li key={`${c.source}:${c.id}`}>
                      {c.source === 'ai_dispute' ? (
                        <Link to={`/admin?tab=disputes&case=${encodeURIComponent(c.id)}`} className="pi-case-link">
                          <span>
                            <strong>{c.case_type.replace(/_/g, ' ')}</strong>
                            <em>AI Dispute Console · {c.status}</em>
                          </span>
                          <code>{c.id}</code>
                          <ExternalLink size={13} />
                        </Link>
                      ) : (
                        <>
                          <div className="pi-case-link is-static">
                            <span>
                              <strong>{c.case_type.replace(/_/g, ' ')}</strong>
                              <em>Legacy dispute case · {c.status}</em>
                            </span>
                            <code>{c.id}</code>
                          </div>
                          <Link to="/admin?tab=disputes" className="pi-case-inline">
                            Open Disputes &amp; Anti-Cheat <ExternalLink size={10} />
                          </Link>
                        </>
                      )}
                      {c.reason && <p className="pi-case-reason">{c.reason}</p>}
                    </li>
                  ))}
                </ul>
              )}
              {match.clips.length > 0 && (
                <div className="pi-clips">
                  <span className="eyebrow">RETENTION-WINDOW CLIPS</span>
                  {match.clips.map((clip) => {
                    const url = clip.playable_url || clip.url;
                    return url ? (
                      <a key={clip.id} href={url} target="_blank" rel="noopener noreferrer" className="pi-clip-link">
                        <Tv size={12} /> {clip.label || 'Highlight clip'} · {clip.video_seconds ? `${clip.video_seconds}s` : 'clip'} <ExternalLink size={11} />
                      </a>
                    ) : null;
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </article>
  );
}

/* ------------------------------------------------------------------ */
/* Main module                                                         */
/* ------------------------------------------------------------------ */

type ActionOption = { value: DisciplineAction; label: string };

const ACTION_LABEL: Record<DisciplineAction, string> = {
  warning: 'Manual warning',
  strike: 'Manual strike',
  suspend: 'Suspend account',
  ban: 'Ban account',
  reinstate: 'Reinstate account',
};

export function PlayerInspectorModule({ role, liveStaff }: { role: StaffRole; liveStaff: boolean }) {
  const backend = useBackend();
  const { db, toast, saveCreatorPartnerTerms } = useApp();
  const liveMode = backend.ready && backend.signedIn && liveStaff;
  const [searchParams] = useSearchParams();
  const focusPlayerId = searchParams.get('player');

  const [query, setQuery] = useState('');
  const [liveResults, setLiveResults] = useState<StaffSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(() => focusPlayerId);
  const [inspector, setInspector] = useState<PlayerInspectorData | null>(null);
  const [loadingInspector, setLoadingInspector] = useState(false);
  const [inspectorError, setInspectorError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [demoOverrides, setDemoOverrides] = useState<Record<string, DemoOverride>>({});
  const [dialogAction, setDialogAction] = useState<DisciplineAction | null>(null);
  const [reason, setReason] = useState('');
  const [notes, setNotes] = useState('');
  const [suspendDays, setSuspendDays] = useState('7');
  const [linkMatch, setLinkMatch] = useState('');
  const [linkCase, setLinkCase] = useState('');
  const [infractionCategory, setInfractionCategory] = useState<InfractionCategory>('standard');
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  // Content Creator Partner controls — strictly Owner / Manager (payouts.review).
  const [creatorDraftOn, setCreatorDraftOn] = useState(false);
  const [creatorDraftPct, setCreatorDraftPct] = useState(CREATOR_PAYOUT_DEFAULT_PCT);
  const [creatorError, setCreatorError] = useState<string | null>(null);
  const [creatorNotice, setCreatorNotice] = useState<string | null>(null);
  const [creatorSaving, setCreatorSaving] = useState(false);
  const [liveCreatorAffiliates, setLiveCreatorAffiliates] = useState<LiveStaffCreatorAffiliates | null>(null);

  const canIssue = can(role, 'disputes.resolve') || can(role, 'enforcement.manage') || can(role, 'staff.manage');
  const canManageStatus = can(role, 'enforcement.manage');
  const canManageCreator = can(role, 'payouts.review');

  const demoAll = useMemo(() => demoDirectory(db), [db]);
  const demoResults = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return demoAll;
    return demoAll.filter((row) =>
      [row.username, row.display_name, row.in_game_gamertag, row.twitch_login, row.twitch_user_id, row.email, row.id]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(q)),
    );
  }, [demoAll, query]);

  const results = liveMode ? liveResults : demoResults;

  // Live directory search (debounced) / initial list.
  useEffect(() => {
    if (!liveMode) return;
    let cancelled = false;
    setSearching(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      searchStaffPlayers(query, 25)
        .then((rows) => {
          if (!cancelled) setLiveResults(rows);
        })
        .catch((err) => {
          if (cancelled) return;
          setLiveResults([]);
          setSearchError(err instanceof Error ? err.message : 'Search failed. Try again.');
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 260);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [liveMode, query, reloadNonce]);

  // Load the selected player inspector (the RPC writes PLAYER_INSPECTOR_VIEWED to Audit Log).
  useEffect(() => {
    if (!liveMode || !selectedId) {
      if (!selectedId) setInspector(null);
      return;
    }
    let cancelled = false;
    setLoadingInspector(true);
    setInspectorError(null);
    setInspector(null);
    Promise.all([
      fetchStaffPlayerInspector(selectedId),
      fetchStaffCreatorCommissionLedger(selectedId).catch(() => []),
      fetchStaffPlayerTermsEsign(selectedId).catch(() => null),
    ])
      .then(([data, creatorLedger, termsEsign]) => {
        if (cancelled) return;
        if (!data) {
          setInspectorError('The player inspector service is unavailable. Apply the latest profile migration.');
          return;
        }
        setInspector({
          ...data,
          creator_commission_ledger: creatorLedger,
          terms_esign: termsEsign ?? data.terms_esign ?? null,
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setInspectorError(err instanceof Error ? err.message : 'Could not load the player inspector.');
      })
      .finally(() => {
        if (!cancelled) setLoadingInspector(false);
      });
    return () => {
      cancelled = true;
    };
  }, [liveMode, selectedId]);

  // Live Creator Partner terms for the inspected player (Owner/Manager only).
  useEffect(() => {
    if (!liveMode || !selectedId || !canManageCreator) {
      setLiveCreatorAffiliates(null);
      return undefined;
    }
    let cancelled = false;
    fetchStaffCreatorAffiliates()
      .then((data) => {
        if (!cancelled) setLiveCreatorAffiliates(data);
      })
      .catch(() => {
        if (!cancelled) setLiveCreatorAffiliates(null);
      });
    return () => {
      cancelled = true;
    };
  }, [liveMode, selectedId, canManageCreator, reloadNonce]);

  const selectedEntry = results.find((r) => r.id === selectedId) ?? demoAll.find((r) => r.id === selectedId) ?? null;
  const demoData = useMemo(
    () => (!liveMode && selectedEntry ? demoInspector(db, selectedEntry, demoOverrides[selectedEntry.id]) : null),
    [liveMode, selectedEntry, db, demoOverrides],
  );
  const current = liveMode ? inspector : demoData;

  const inspectedId = current?.profile.id ?? selectedId ?? '';
  const demoCreatorPartner = current && !liveMode ? creatorPartnerForUser(db, inspectedId) : null;
  const liveCreatorPartner =
    current && liveMode
      ? liveCreatorAffiliates?.partners.find((item) => item.user_id === inspectedId) ?? null
      : null;
  const creatorPanel = {
    on: liveMode ? liveCreatorPartner?.status === 'active' : demoCreatorPartner?.status === 'active',
    payoutPct: liveMode
      ? Number(liveCreatorPartner?.payout_pct) > 0
        ? Number(liveCreatorPartner?.payout_pct)
        : CREATOR_PAYOUT_DEFAULT_PCT
      : creatorPayoutPct(demoCreatorPartner),
    code: liveMode ? liveCreatorPartner?.code ?? null : demoCreatorPartner?.code ?? null,
    complimentaryVip: liveMode
      ? liveCreatorPartner?.complimentary_vip === true || liveCreatorPartner?.status === 'active'
      : Boolean(demoCreatorPartner?.status === 'active' && demoCreatorPartner?.complimentaryVip !== false),
    referredPlayers: liveMode
      ? Number(liveCreatorPartner?.referred_players) || 0
      : creatorReferredPlayers(db, inspectedId).length,
    lifetimeEarnings: liveMode
      ? Number(liveCreatorPartner?.commission_earned) || 0
      : creatorLifetimeCommissions(db, inspectedId),
    settledMatches: liveMode
      ? (liveCreatorAffiliates?.referrals ?? [])
          .filter((row) => row.creator_user_id === inspectedId)
          .reduce((sum, row) => sum + (Number(row.paid_h2h) || 0) + (Number(row.paid_tournaments) || 0), 0)
      : creatorReferredPlayers(db, inspectedId).reduce((sum, row) => sum + row.paidH2h + row.paidTournaments, 0),
    creatorUserId: liveMode ? liveCreatorPartner?.user_id ?? inspectedId : demoCreatorPartner?.userId ?? inspectedId,
  };
  const creatorDraftKey = current
    ? `${inspectedId}:${creatorPanel.on}:${creatorPanel.payoutPct}:${creatorPanel.code ?? ''}:${liveMode && liveCreatorAffiliates ? 'live' : 'base'}`
    : '';
  useEffect(() => {
    if (!current) return;
    setCreatorDraftOn(creatorPanel.on);
    setCreatorDraftPct(creatorPanel.payoutPct);
    setCreatorError(null);
  }, [creatorDraftKey]);

  const saveCreatorTerms = async () => {
    if (!current) return;
    setCreatorError(null);
    setCreatorNotice(null);
    if (!isValidCreatorPayoutPct(creatorDraftPct)) {
      setCreatorError(
        `Agreed commission rate must be between ${CREATOR_PAYOUT_MIN_PCT.toFixed(1)}% and ${CREATOR_PAYOUT_MAX_PCT.toFixed(1)}% in ${CREATOR_PAYOUT_STEP_PCT.toFixed(1)}% steps.`,
      );
      return;
    }
    setCreatorSaving(true);
    try {
      if (liveMode) {
        await staffSaveCreatorPartnerTermsLive({
          userId: current.profile.id,
          isCreatorPartner: creatorDraftOn,
          payoutPct: creatorDraftPct,
        });
        const data = await fetchStaffCreatorAffiliates().catch(() => null);
        if (data) setLiveCreatorAffiliates(data);
        setReloadNonce((value) => value + 1);
      } else {
        const result = saveCreatorPartnerTerms({
          userId: current.profile.id,
          username: current.profile.username,
          isCreatorPartner: creatorDraftOn,
          payoutPct: creatorDraftPct,
        });
        if (!result.ok) {
          setCreatorError(result.error ?? 'Could not save Creator Partner terms.');
          return;
        }
      }
      const message = `@${current.profile.username}: Creator Partner ${creatorDraftOn ? 'ON' : 'OFF'} · ${creatorRateBadgeLabel(creatorDraftPct)}% agreed rate saved. CREATOR_PARTNER_UPDATED written to the Audit Log.`;
      setCreatorNotice(message);
      setActionNotice(message);
      toast(message, 'success');
    } catch (error) {
      setCreatorError(error instanceof Error ? error.message : 'Could not save Creator Partner terms.');
    } finally {
      setCreatorSaving(false);
    }
  };

  const openPlayer = (entry: StaffSearchResult) => {
    setSelectedId(entry.id);
    setInspector(null);
    setLoadingInspector(liveMode);
    setActionNotice(null);
    setActionError(null);
    setInspectorError(null);
    setDialogAction(null);
  };

  const closePlayer = () => {
    setSelectedId(null);
    setInspector(null);
    setDialogAction(null);
    setActionNotice(null);
    setActionError(null);
  };

  // Deep link from Withdrawals ("Inspect Player ↗"): /admin?tab=players&player=<id>.
  useEffect(() => {
    if (!focusPlayerId) return;
    setSelectedId(focusPlayerId);
    setInspector(null);
    setDialogAction(null);
    setActionNotice(null);
    setActionError(null);
    setInspectorError(null);
  }, [focusPlayerId]);

  useEffect(() => {
    if (!dialogAction) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) setDialogAction(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dialogAction, submitting]);

  const openActionDialog = (action: DisciplineAction) => {
    setDialogAction(action);
    setReason('');
    setNotes('');
    setSuspendDays('7');
    setLinkMatch('');
    setLinkCase('');
    setInfractionCategory('standard');
    setActionError(null);
  };

  const availableActions: ActionOption[] = [];
  if (canIssue) {
    availableActions.push({ value: 'warning', label: 'Manual warning' }, { value: 'strike', label: 'Manual strike' });
  }
  if (canManageStatus) {
    availableActions.push(
      { value: 'suspend', label: 'Suspend account' },
      { value: 'ban', label: 'Ban account' },
      { value: 'reinstate', label: 'Reinstate account' },
    );
  }

  const submitAction = async (event: FormEvent) => {
    event.preventDefault();
    if (!current || !selectedEntry || !dialogAction) return;
    if (reason.trim().length < 3) {
      setActionError('Add a reason (at least 3 characters). This reason is written to the Audit Log.');
      return;
    }
    if (dialogAction !== 'reinstate' && !availableActions.some((o) => o.value === dialogAction)) {
      setActionError('Your role cannot perform this action.');
      return;
    }
    const linked = linkMatch.startsWith('h2h:')
      ? { linkedMatchId: linkMatch.slice(4) }
      : linkMatch.startsWith('tour:')
        ? { linkedTournamentMatchId: linkMatch.slice(5) }
        : {};
    const categoryApplies = dialogAction === 'warning' || dialogAction === 'strike';
    const confirmedCheating = categoryApplies && infractionCategory === 'confirmed_cheating';
    setSubmitting(true);
    setActionError(null);
    try {
      if (liveMode) {
        const liveNotes = composeDisciplineNotes(
          confirmedCheating ? CONFIRMED_CHEATING_MARKER : '',
          notes.trim(),
          '',
        );
        const result = await issueStaffPlayerDiscipline({
          playerId: selectedEntry.id,
          action: dialogAction,
          reason: reason.trim(),
          notes: liveNotes || null,
          linkedCaseId: linkCase || null,
          suspendDays: dialogAction === 'suspend' ? Math.max(1, Math.min(365, Number(suspendDays) || 7)) : undefined,
          ...linked,
        });
        setInspector((prev) =>
          prev
            ? {
                ...prev,
                profile: { ...prev.profile, account_status: result.account_status },
                discipline: result.discipline,
                audit_log_id: result.audit_log_id,
              }
            : prev,
        );
        setLiveResults((prev) =>
          prev.map((row) => (row.id === selectedEntry.id ? { ...row, account_status: result.account_status } : row)),
        );
        setActionNotice(
          `${ACTION_LABEL[dialogAction]} recorded for @${selectedEntry.username}.${confirmedCheating ? ' Confirmed cheating: ban-risk badge elevated to Critical — Permanent Ban Recommended.' : ''} Written to Audit Log entry #${result.audit_log_id}.`,
        );
        toast(`${ACTION_LABEL[dialogAction]} recorded for @${selectedEntry.username}.`, 'success');
      } else {
        const actor = `Sandbox ${ROLE_META[role]?.short ?? 'Staff'}`;
        const now = new Date().toISOString();
        const rawNotes = composeDisciplineNotes(
          confirmedCheating ? CONFIRMED_CHEATING_MARKER : '',
          notes.trim(),
          reason.trim(),
        );
        const entryLog: DisciplineLogItem = {
          id: `demo-manual:${Date.now()}`,
          created_at: now,
          infraction_type: confirmedCheating
            ? 'Confirmed cheating / hacking'
            : dialogAction === 'warning'
              ? 'Manual staff warning'
              : dialogAction === 'strike'
                ? 'Manual staff strike'
                : dialogAction === 'suspend'
                  ? 'Account suspended'
                  : dialogAction === 'ban'
                    ? 'Account banned'
                    : 'Account reinstated',
          category: 'manual',
          match_id: linked.linkedMatchId ?? null,
          h2h_match_id: linked.linkedMatchId ?? null,
          tournament_id: null,
          tournament_match_id: linked.linkedTournamentMatchId ?? null,
          case_id: linkCase || null,
          issued_by_id: null,
          issued_by: actor,
          notes: rawNotes,
          status: dialogAction,
          counts_toward_total: dialogAction !== 'reinstate',
          metadata: {
            reason: reason.trim(),
            notes: notes.trim(),
            issued_by_role: role,
            sandbox: true,
            ...(confirmedCheating
              ? { category: 'confirmed_cheating', confirmed_cheating: true, ban_recommendation: 'permanent' }
              : {}),
          },
        };
        const suspendedUntil =
          dialogAction === 'suspend' ? new Date(Date.now() + Math.max(1, Number(suspendDays) || 7) * 86_400_000).toISOString() : null;
        setDemoOverrides((prev) => {
          const old = prev[selectedEntry.id] ?? { logs: [] };
          const nextLogs = [entryLog, ...old.logs];
          return {
            ...prev,
            [selectedEntry.id]: {
              logs: nextLogs,
              accountStatus: dialogAction === 'suspend' ? 'suspended' : dialogAction === 'ban' ? 'banned' : dialogAction === 'reinstate' ? 'active' : old.accountStatus,
              suspendedUntil,
              bannedAt: dialogAction === 'ban' ? now : dialogAction === 'reinstate' ? null : old.bannedAt,
            },
          };
        });
        setActionNotice(
          `${ACTION_LABEL[dialogAction]} recorded in this sandbox preview.${confirmedCheating ? ' Confirmed cheating: ban-risk badge elevated to Critical — Permanent Ban Recommended.' : ''} Connect an active staff session to write live Audit Log rows.`,
        );
        toast(`${ACTION_LABEL[dialogAction]} recorded (sandbox preview).`, 'info');
      }
      setDialogAction(null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not complete this discipline action.');
    } finally {
      setSubmitting(false);
    }
  };

  /* ----------------------------- Render ----------------------------- */
  const disc = current?.discipline;
  const cheatingConfirmed = Boolean(disc?.log.some(isConfirmedCheatingLog));
  const tone: 'clean' | 'warning' | 'danger' | 'critical' = cheatingConfirmed
    ? 'critical'
    : riskTone(disc?.ban_risk_level ?? 'clean');
  const riskLabel = cheatingConfirmed ? 'Critical — Permanent Ban Recommended' : disc?.ban_risk || 'Clean';
  const matchOptions = (current?.match_audit ?? []).map((m) =>
    m.match_type === 'TOURNAMENT'
      ? { value: `tour:${m.tournament_id}:${m.tournament_match_id}`, label: `${m.game_title} · ${m.tournament_title || 'Bracket'} · ${m.tournament_match_id}` }
      : { value: `h2h:${m.match_id}`, label: `${m.game_title} · ${m.format} · vs ${m.opponent_username}` },
  );
  const caseOptions = new Map<string, string>();
  for (const m of current?.match_audit ?? []) {
    for (const c of m.dispute_cases) caseOptions.set(c.id, `${c.case_type.replace(/_/g, ' ')} · ${c.status}`);
  }
  const tags = current?.profile.gamertag_history;
  const tagHistory = Array.isArray(tags) ? tags : [];
  const status = current?.profile.account_status ?? 'active';
  const quoteEligible = Boolean(current?.withdrawal.eligible_for_request);
  const geoBlocked = current?.withdrawal.geo_eligible === false;
  const canRequestWithdrawal = quoteEligible && !geoBlocked;
  const walletPaidOrPending = Math.max(
    0,
    (Number(current?.totals.total_won) || 0) - (Number(current?.totals.available_withdrawable) || 0),
  );

  return (
    <div className="pi-root">
      <div className="pi-mode-banner">
        <span className={`pi-mode-chip ${liveMode ? 'live' : 'demo'}`}>
          {liveMode ? <ShieldCheck size={13} /> : <AlertTriangle size={13} />}
          {liveMode ? 'LIVE STAFF SESSION' : 'SANDBOX PREVIEW'}
        </span>
        <p>
          {liveMode
            ? `Signed in as ${ROLE_META[role]?.label ?? role}. Search, sensitive views, discipline actions and status changes are written to the Audit Log.`
            : `Role preview: ${ROLE_META[role]?.label ?? role}. Directory data is sandbox demo data; connect an active Supabase staff session for live records and Audit Log writes.`}
        </p>
      </div>

      {!selectedId ? (
        <>
          <section className="glass-panel pi-search-card">
            <div className="pi-search-head">
              <div>
                <span className="eyebrow">PLAYER DIRECTORY // GLOBAL SEARCH</span>
                <h2>Find any player</h2>
              </div>
              <span className="pi-access-chip">
                <Lock size={12} /> Staff, HR, Manager &amp; Owner only
              </span>
            </div>
            <form
              className="pi-search-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (liveMode) setReloadNonce((n) => n + 1);
              }}
            >
              <span className="pi-search-icon">
                <Search size={17} />
              </span>
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Platform username, in-game gamertag, Twitch username, Twitch user ID, email or user ID"
                aria-label="Search players"
              />
              <button type="submit" className="btn btn-primary btn-sm" disabled={searching}>
                {searching ? <RefreshCw size={14} className="spin" /> : <Search size={14} />}
                {searching ? 'Searching…' : 'Search'}
              </button>
            </form>
            <p className="pi-search-fields">
              Searchable fields: Platform Username · In-Game Gamertag · Twitch Username · Twitch User ID · Email · User ID
            </p>
            {(searchError || inspectorError) && (
              <div className="pi-error" role="alert">
                {searchError || inspectorError}
              </div>
            )}
          </section>

          <section className="pi-results" aria-label="Player search results">
            <div className="pi-results-head">
              <span>
                {searching ? 'Searching player directory…' : `${results.length} player${results.length === 1 ? '' : 's'} found`}
              </span>
              <span className="pi-muted">{liveMode ? 'Live database · view logs to Audit Log' : 'Sandbox demo directory'}</span>
            </div>
            {results.length === 0 && !searching ? (
              <div className="glass-panel pi-empty">
                <UserRound size={22} />
                <strong>No players match “{query}”</strong>
                <span>Try a username, gamertag, Twitch login or ID, email, or exact user ID.</span>
              </div>
            ) : (
              <div className="pi-result-grid">
                {results.map((entry) => (
                  <button key={entry.id} type="button" className="glass-panel pi-result-card" onClick={() => openPlayer(entry)}>
                    <span className="pi-result-avatar">
                      <UserRound size={19} />
                    </span>
                    <span className="pi-result-main">
                      <strong>
                        {entry.username}
                        {entry.vip_active && (
                          <em className="pi-vip-chip">
                            <Crown size={10} /> VIP
                          </em>
                        )}
                        <em className={`pi-account-chip st-${entry.account_status}`}>{entry.account_status}</em>
                      </strong>
                      <span>
                        {entry.email || 'No email on file'} · {entry.in_game_gamertag || 'No gamertag'}
                      </span>
                      <span>
                        Twitch: {entry.twitch_login ? `@${entry.twitch_login}` : 'not connected'}
                        {entry.twitch_user_id ? ` · ID ${entry.twitch_user_id}` : ''}
                      </span>
                      <code>User ID {entry.id}</code>
                    </span>
                    <span className="pi-result-stats">
                      <b>{entry.wins}W – {entry.losses}L</b>
                      <em>{entry.skill_rating} SR</em>
                      <ChevronRight size={16} />
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>
        </>
      ) : loadingInspector || (liveMode && !current && !inspectorError) ? (
        <div className="glass-panel pi-loading">
          <RefreshCw size={20} className="spin" />
          <strong>Loading sensitive player inspector…</strong>
          <span>Writing PLAYER_INSPECTOR_VIEWED to the Audit Log.</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={closePlayer}>
            <ArrowLeft size={14} /> Back to directory
          </button>
        </div>
      ) : !current ? (
        <div className="glass-panel pi-loading">
          <AlertTriangle size={20} />
          <strong>Could not open player inspector</strong>
          <span>{inspectorError || 'The selected player could not be loaded.'}</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={closePlayer}>
            <ArrowLeft size={14} /> Back to directory
          </button>
        </div>
      ) : (
        <>
          <div className="pi-inspector-top">
            <button type="button" className="btn btn-ghost btn-sm" onClick={closePlayer}>
              <ArrowLeft size={14} /> Back to directory
            </button>
            <span className="pi-audit-note">
              <ScrollText size={13} />
              {liveMode
                ? `Sensitive view logged to Audit Log${current.audit_log_id ? ` (entry #${current.audit_log_id})` : ''}.`
                : 'Sandbox preview — no server Audit Log writes.'}
            </span>
          </div>

          <section className="glass-panel pi-hero">
            <div className="pi-hero-identity">
              <span className={`pi-hero-avatar ${current.profile.vip_active ? 'vip' : ''}`}>
                <UserRound size={26} />
              </span>
              <div>
                <span className="eyebrow">
                  PLAYER INSPECTOR // @{current.profile.username}
                  {!liveMode && <em className="pi-demo-tag">SANDBOX</em>}
                </span>
                <h2>
                  {current.profile.display_name || current.profile.username}
                  <code>{current.profile.id}</code>
                </h2>
                <div className="pi-hero-chips">
                  <span className={`pi-account-chip st-${status}`}>{status}</span>
                  {current.profile.vip_active && (
                    <span className="pi-vip-chip">
                      <Crown size={11} /> {current.profile.vip_plan || 'VIP active'}
                    </span>
                  )}
                  {current.profile.role !== 'player' && <span className="pi-neutral-chip">Role: {current.profile.role}</span>}
                  <span className="pi-neutral-chip">{current.profile.skill_rating} SR</span>
                  <span className="pi-neutral-chip">Joined {safeDate(current.profile.created_at)}</span>
                </div>
              </div>
            </div>
            <div className="pi-hero-actions">
              <Link to={`/admin?tab=audit`} className="btn btn-ghost btn-sm">
                <ScrollText size={14} /> Audit Log
              </Link>
            </div>
            {actionNotice && (
              <div className="pi-action-notice" role="status">
                <CheckCircle2 size={15} /> {actionNotice}
              </div>
            )}
          </section>

          <div className="pi-top-grid">
            {/* Account, Twitch & compliance */}
            <SectionCard icon={UserRound} eyebrow="ACCOUNT, TWITCH & COMPLIANCE" title="Full account overview" className="pi-overview-card">
                <dl className="pi-facts">
                  <div>
                    <dt>Platform username</dt>
                    <dd>@{current.profile.username}</dd>
                  </div>
                  <div>
                    <dt>Email</dt>
                    <dd>{current.profile.email || '—'}</dd>
                  </div>
                  <div>
                    <dt>User ID</dt>
                    <dd>
                      <code>{current.profile.id}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Account age</dt>
                    <dd>
                      {safeDate(current.profile.created_at)} <em>({Math.max(0, Math.floor((Date.now() - Date.parse(current.profile.created_at)) / 86_400_000))} days)</em>
                    </dd>
                  </div>
                  <div>
                    <dt>Account status</dt>
                    <dd>
                      <span className={`pi-account-chip st-${status}`}>{status}</span>
                      {current.profile.suspended_until && <em> until {safeDate(current.profile.suspended_until)}</em>}
                      {current.profile.banned_at && <em> since {safeDate(current.profile.banned_at)}</em>}
                    </dd>
                  </div>
                  <div>
                    <dt>VIP status</dt>
                    <dd>
                      {current.profile.vip_active ? (
                        <>
                          <span className="pi-vip-chip"><Crown size={11} /> {current.profile.vip_plan || 'VIP active'}</span>
                          {current.profile.vip_renews_at && <em> renews {safeDate(current.profile.vip_renews_at)}</em>}
                        </>
                      ) : (
                        'Not VIP'
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>Skill rating / MMR</dt>
                    <dd>
                      {current.profile.skill_rating} SR · {current.profile.mmr_rating} MMR
                    </dd>
                  </div>
                  <div>
                    <dt>KYC / State / Staff role</dt>
                    <dd>
                      {current.profile.kyc_status} · {current.profile.state_code || '—'} · {current.profile.role} ({current.profile.staff_status})
                    </dd>
                  </div>
                  <div>
                    <dt>Legacy false-report counter</dt>
                    <dd>{current.profile.false_report_strikes} · Fair-play score {current.profile.fair_play_score}</dd>
                  </div>
                </dl>

                <div className="pi-subblock">
                  <span className="eyebrow">
                    <Tv size={12} /> CONNECTED TWITCH ACCOUNT
                  </span>
                  {current.profile.twitch_connected ? (
                    <>
                      <div className="pi-twitch-row">
                        <span className="pi-twitch-avatar">
                          <Tv size={17} />
                        </span>
                        <div>
                          <strong>
                            @{current.profile.twitch_login} <BadgeCheck size={13} />
                          </strong>
                          <code>Twitch User ID {current.profile.twitch_user_id}</code>
                        </div>
                      </div>
                      <dl className="pi-facts compact">
                        <div>
                          <dt>Broadcaster type</dt>
                          <dd>{current.profile.twitch_broadcaster_type || '—'}</dd>
                        </div>
                        <div>
                          <dt>Twitch account created</dt>
                          <dd>{safeDate(current.profile.twitch_account_created_at)}</dd>
                        </div>
                        <div>
                          <dt>Token last updated</dt>
                          <dd>{safeDate(current.profile.twitch_token_updated_at)}</dd>
                        </div>
                        <div>
                          <dt>OAuth scopes</dt>
                          <dd className="pi-scope-list">
                            {current.profile.twitch_scopes.length > 0
                              ? current.profile.twitch_scopes.map((scope) => <code key={scope}>{scope}</code>)
                              : 'No token scopes stored'}
                          </dd>
                        </div>
                      </dl>
                    </>
                  ) : (
                    <p className="pi-muted">No Twitch account connected.</p>
                  )}
                </div>

                <div className="pi-subblock">
                  <span className="eyebrow">
                    <Gamepad2 size={12} /> IN-GAME GAMERTAG HISTORY
                  </span>
                  <div className="pi-gamertag-current">
                    <span>Current</span>
                    <strong>{current.profile.in_game_gamertag || 'Not set'}</strong>
                  </div>
                  {tagHistory.length > 0 ? (
                    <ul className="pi-history-list">
                      {tagHistory.map((item, index) => (
                        <li key={index}>
                          <span>{String((item as { gamertag?: unknown }).gamertag ?? '—')}</span>
                          <em>
                            {typeof (item.replaced_at ?? item.set_at) === 'string'
                              ? `replaced ${safeDate(item.replaced_at ?? item.set_at)}`
                              : 'previous gamertag'}
                          </em>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="pi-muted">No previous gamertags recorded.</p>
                  )}
                </div>

                <div className="pi-subblock">
                  <span className="eyebrow">
                    <Fingerprint size={12} /> DEVICE FINGERPRINT &amp; MULTI-ACCOUNT FLAGS
                  </span>
                  <div className="pi-fp-box">
                    <code>{current.profile.device_fingerprint || 'No device fingerprint captured'}</code>
                  </div>
                  {current.profile.multi_account_flags.length > 0 ? (
                    <ul className="pi-flag-list">
                      {current.profile.multi_account_flags.map((flag, index) => (
                        <li key={index}>
                          <AlertTriangle size={12} />
                          <span>
                            <strong>{String(flag.type ?? 'Flag').replace(/_/g, ' ')}</strong>
                            {flag.note ? ` — ${String(flag.note)}` : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="pi-muted">No multi-account flags.</p>
                  )}
                  {current.profile.linked_accounts_on_device.length > 0 && (
                    <div className="pi-linked-accounts">
                      <span className="pi-mini-label">OTHER ACCOUNTS ON THIS DEVICE</span>
                      <ul>
                        {current.profile.linked_accounts_on_device.map((acc) => (
                          <li key={acc.player_id}>
                            <Link2 size={12} /> @{acc.username} <code>{acc.player_id}</code>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
            </SectionCard>

            {/* Terms e-signature verification record — staff only */}
            <SectionCard
              icon={FileText}
              eyebrow="TERMS E-SIGNATURE // STAFF ONLY"
              title="Terms E-Signature Verification Record"
              className="pi-terms-card"
            >
              <p className="pi-muted">
                Raw electronic signature data is hidden from the player UI and Player Profile. Visible only to Owner,
                Manager, HR and Support for compliance audits and disputes.
              </p>
              {current.terms_esign && (current.terms_esign.accepted_terms_version || current.terms_esign.terms_esign_signature) ? (
                <>
                  <dl className="pi-facts">
                    <div>
                      <dt>Onboarding completed</dt>
                      <dd>{current.terms_esign.onboarding_completed ? 'Yes' : 'No'}</dd>
                    </div>
                    <div>
                      <dt>Signed legal name</dt>
                      <dd>{current.terms_esign.signed_legal_name || '—'}</dd>
                    </div>
                    <div>
                      <dt>Version signed</dt>
                      <dd>v{current.terms_esign.accepted_terms_version || '—'}</dd>
                    </div>
                    <div>
                      <dt>Signed at (UTC)</dt>
                      <dd>{utcStamp(current.terms_esign.accepted_terms_at)}</dd>
                    </div>
                    <div>
                      <dt>IP address</dt>
                      <dd><code>{current.terms_esign.terms_esign_ip || 'Not recorded'}</code></dd>
                    </div>
                    <div>
                      <dt>Electronic signature</dt>
                      <dd>{current.terms_esign.terms_esign_signature || '—'}</dd>
                    </div>
                  </dl>
                  {(current.terms_esign.signature_history ?? []).length > 0 && (
                    <div className="pi-subblock">
                      <span className="eyebrow">
                        <ScrollText size={12} /> SIGNATURE HISTORY ({current.terms_esign.signature_history.length})
                      </span>
                      <ul className="pi-flag-list">
                        {(current.terms_esign.signature_history ?? []).map((entry, index) => (
                          <li key={`${entry.version ?? 'v'}-${entry.signed_at ?? entry.signedAt ?? index}`}>
                            <ShieldCheck size={12} />
                            <span>
                              <strong>v{entry.version || '—'}</strong> · {entry.legal_name || entry.legalName || current.terms_esign?.signed_legal_name || '—'} ·{' '}
                              {utcStamp(entry.signed_at ?? entry.signedAt)} · IP <code>{entry.ip || 'Not recorded'}</code>
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              ) : (
                <p className="pi-muted">No Terms e-signature record on file for this player.</p>
              )}
            </SectionCard>

            {/* Hidden discipline counter + log */}
            <section className={`glass-panel pi-discipline tone-${tone}`}>
              <div className="pi-discipline-top">
                <div>
                  <span className="eyebrow">
                    <ShieldAlert size={12} /> HIDDEN DISCIPLINE RECORD // STAFF ONLY
                  </span>
                  <h3>Discipline counter &amp; ban-risk tracker</h3>
                  <p>
                    Not visible to players in any API, profile page or public route. Aggregates AI dispute strikes,
                    false score submissions, stream.offline disconnects, Deleted VOD (404) flags, no-show forfeits and
                    manual staff warnings.
                  </p>
                </div>
                <div className="pi-risk-block">
                  <div className="pi-counter" aria-label={`Total discipline count ${disc?.total_count ?? 0}`}>
                    <span>TOTAL DISCIPLINE COUNT</span>
                    <strong>{disc?.total_count ?? 0}</strong>
                  </div>
                  <span className={`pi-risk-badge tone-${tone}`}>
                    {tone === 'clean' ? <CheckCircle2 size={14} /> : tone === 'warning' ? <AlertTriangle size={14} /> : <ShieldAlert size={14} />}
                    {riskLabel}
                  </span>
                  <em className="pi-risk-legend">
                    0–1 Clean · 2 Warning Threshold · 3+ Ban Review Recommended · Confirmed cheating = Critical (Permanent Ban)
                  </em>
                </div>
              </div>

              <div className="pi-discipline-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => openActionDialog('warning')}
                  disabled={!canIssue}
                  title={canIssue ? 'Issue a manual warning or strike' : 'Your role cannot issue player discipline.'}
                >
                  <ShieldAlert size={14} /> + Issue Manual Warning / Strike
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm pi-danger-btn"
                  onClick={() => openActionDialog('suspend')}
                  disabled={!canManageStatus}
                  title={canManageStatus ? 'Suspend or ban this account' : 'Only a Manager or Owner can suspend or ban an account.'}
                >
                  {canManageStatus ? <Ban size={14} /> : <Lock size={14} />} Suspend / Ban Account
                </button>
                {status !== 'active' && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => openActionDialog('reinstate')}
                    disabled={!canManageStatus}
                    title={canManageStatus ? 'Reinstate account' : 'Only a Manager or Owner can reinstate an account.'}
                  >
                    <CheckCircle2 size={14} /> Reinstate
                  </button>
                )}
              </div>
              {!canManageStatus && (
                <p className="pi-role-hint">
                  <Lock size={12} /> Suspend, ban and reinstate actions are limited to Manager and Owner roles. Warnings and
                  strikes follow existing staff permissions.
                </p>
              )}

              <div className="pi-discipline-log">
                <div className="pi-discipline-log-head">
                  <span className="eyebrow">CHRONOLOGICAL DISCIPLINE LOG</span>
                  <span className="pi-muted">{disc?.log.length ?? 0} record{disc?.log.length === 1 ? '' : 's'}</span>
                </div>
                {(disc?.log.length ?? 0) === 0 ? (
                  <p className="pi-empty-line">
                    <CheckCircle2 size={14} /> No infractions recorded. Player is clean.
                  </p>
                ) : (
                  <ul className="pi-log-list">
                    {disc!.log.map((item) => (
                      <li key={item.id} className={item.counts_toward_total ? '' : 'is-noncount'}>
                        <div className="pi-log-when">
                          <Clock size={12} />
                          <span>{safeDate(item.created_at)}</span>
                          <em className={`pi-log-cat cat-${item.category}`}>{item.category}</em>
                        </div>
                        <div className="pi-log-main">
                          <strong>{item.infraction_type}</strong>
                          <span className="pi-log-meta">
                            <b>Issuer:</b> {item.issued_by}
                            {!item.counts_toward_total && <em> · does not count toward total</em>}
                          </span>
                          {item.notes && <p>{item.notes}</p>}
                          <div className="pi-log-links">
                            {(item.h2h_match_id || item.match_id) && (
                              <code>Match: {item.h2h_match_id || item.match_id}</code>
                            )}
                            {item.tournament_match_id && (
                              <code>Bracket: {item.tournament_id}:{item.tournament_match_id}</code>
                            )}
                            {item.case_id && (
                              <Link to={`/admin?tab=disputes&case=${encodeURIComponent(item.case_id)}`} className="pi-case-inline">
                                Case {item.case_id.slice(0, 8)}… <ExternalLink size={10} />
                              </Link>
                            )}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          </div>

          {/* Content Creator Partner Program — strictly Owner / Manager, inside the clicked player's profile */}
          {canManageCreator && (
            <SectionCard
              icon={Crown}
              eyebrow="OWNER / MANAGER ONLY // PLAYER-LEVEL AFFILIATE CONTROLS"
              title="Content Creator Partner Program"
              className="pi-creator-program-card"
            >
              <div className="pi-creator-program-head">
                <div>
                  <p className="pi-creator-program-copy">
                    Controls for <b>@{current.profile.username}</b>. Turning ON activates Creator Partner status
                    (<code>is_creator_partner = true</code>) for this player, automatically grants Complimentary
                    Creator VIP ($0.00), bypasses the 10-match free-tier gate, and switches their referral payouts
                    to <b>0x play-through Available Cash</b>. Turning OFF pauses the partner and revokes only the
                    complimentary VIP grant; code, attribution (<code>creator_user_id</code>), referrals, commissions
                    and 1099-NEC history stay intact.
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={creatorDraftOn}
                  aria-label="Content Creator Partner Status"
                  className={`pi-creator-toggle ${creatorDraftOn ? 'is-on' : 'is-off'}`}
                  onClick={() => setCreatorDraftOn((value) => !value)}
                >
                  <span className="pi-creator-toggle-track" aria-hidden="true">
                    <span className="pi-creator-toggle-thumb" />
                  </span>
                  <span className="pi-creator-toggle-copy">
                    <em>Content Creator Partner Status</em>
                    <strong>
                      {creatorDraftOn
                        ? 'ON — Active Creator Partner • Complimentary VIP Included • 0x Play-Through'
                        : 'OFF — Standard Player'}
                    </strong>
                  </span>
                </button>
              </div>

              <div className="pi-creator-terms-grid">
                <div className="pi-creator-rate-box">
                  <span className="eyebrow">AGREED COMMISSION RATE (%)</span>
                  <div className="pi-creator-rate-row">
                    <input
                      type="range"
                      min={CREATOR_PAYOUT_MIN_PCT}
                      max={CREATOR_PAYOUT_MAX_PCT}
                      step={CREATOR_PAYOUT_STEP_PCT}
                      value={Number.isFinite(Number(creatorDraftPct)) ? creatorDraftPct : CREATOR_PAYOUT_DEFAULT_PCT}
                      onChange={(event) => setCreatorDraftPct(Number(event.target.value))}
                      aria-label="Agreed Commission Rate slider"
                    />
                    <div className="pi-creator-rate-input">
                      <input
                        type="number"
                        min={CREATOR_PAYOUT_MIN_PCT}
                        max={CREATOR_PAYOUT_MAX_PCT}
                        step={CREATOR_PAYOUT_STEP_PCT}
                        value={creatorDraftPct}
                        onChange={(event) => setCreatorDraftPct(Number(event.target.value))}
                        aria-label="Creator Payout Rate (%)"
                      />
                      <span>%</span>
                    </div>
                  </div>
                  <em>
                    {creatorRateBadgeLabel(creatorDraftPct)}% per settled match · range{' '}
                    {CREATOR_PAYOUT_MIN_PCT.toFixed(1)}%–{CREATOR_PAYOUT_MAX_PCT.toFixed(1)}% in{' '}
                    {CREATOR_PAYOUT_STEP_PCT.toFixed(1)}% steps · funded strictly out of VANTA&apos;s 10% platform fee.
                    Standard free-account and paid VIP referral rules stay untouched.
                  </em>
                </div>

                <div className="pi-creator-attribution">
                  <span className="eyebrow">ACTIVE PROMO CODE &amp; ATTRIBUTION SUMMARY</span>
                  <dl className="pi-facts compact pi-creator-facts">
                    <div>
                      <dt>Bound promo code</dt>
                      <dd>
                        {creatorPanel.code ? (
                          <code>{creatorLink(creatorPanel.code)}</code>
                        ) : creatorDraftOn ? (
                          <em>A clean code is assigned automatically when you save</em>
                        ) : (
                          '—'
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt>Attribution key</dt>
                      <dd>
                        <code>creator_user_id: {creatorPanel.creatorUserId}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>Total referred players</dt>
                      <dd>{creatorPanel.referredPlayers}</dd>
                    </div>
                    <div>
                      <dt>Lifetime 1099-NEC eligible earnings</dt>
                      <dd className="pi-pos">{money(creatorPanel.lifetimeEarnings)}</dd>
                    </div>
                  </dl>
                </div>
              </div>

              <div className="pi-creator-stats-strip">
                <div>
                  <span>ACTIVE PAYOUT RATE</span>
                  <strong>{creatorRateBadgeLabel(creatorPanel.payoutPct)}%</strong>
                  <em>Out of 10% platform fee</em>
                </div>
                <div>
                  <span>VIP STATUS</span>
                  <strong>{creatorPanel.complimentaryVip && creatorPanel.on ? CREATOR_COMPLIMENTARY_VIP_PLAN : 'Standard / not VIP'}</strong>
                  <em>{creatorDraftOn ? '$0.00 Complimentary Creator VIP included' : 'Complimentary VIP revoked'}</em>
                </div>
                <div>
                  <span>REFERRED PLAYERS</span>
                  <strong>{creatorPanel.referredPlayers}</strong>
                  <em>Permanently bound to creator_user_id</em>
                </div>
                <div>
                  <span>SETTLED REFERRED MATCHES</span>
                  <strong>{creatorPanel.settledMatches}</strong>
                  <em>Paid H2H + Tournament entries</em>
                </div>
                <div>
                  <span>TOTAL CASH EARNED</span>
                  <strong className="pi-pos">{money(creatorPanel.lifetimeEarnings)}</strong>
                  <em>0x play-through · Available Cash</em>
                </div>
              </div>

              {creatorError && (
                <p className="pi-block-reason" role="alert">
                  <AlertTriangle size={13} /> {creatorError}
                </p>
              )}
              {creatorNotice && (
                <p className="pi-action-notice" role="status">
                  <CheckCircle2 size={14} /> {creatorNotice}
                </p>
              )}

              <div className="pi-creator-program-foot">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={saveCreatorTerms}
                  disabled={creatorSaving || !isValidCreatorPayoutPct(creatorDraftPct)}
                >
                  <Save size={14} /> {creatorSaving ? 'Saving…' : 'Save Partner Terms'}
                </button>
                <span className="pi-role-hint">
                  <Lock size={12} /> Visible only to Owner and Manager roles. Saving persists the toggle and agreed
                  rate, then writes immutable <code>CREATOR_PARTNER_UPDATED</code> to the Staff Audit Log.
                </span>
              </div>
            </SectionCard>
          )}

          {/* Verified win/loss & withdrawal eligibility — full width */}
          <SectionCard icon={Wallet} eyebrow="VERIFIED WIN/LOSS & MATCH LEDGER" title="Withdrawal eligibility verification" className="pi-finance-card">
            <div className="pi-wallet-grid">
                  <div>
                    <span>WIN / LOSS RECORD</span>
                    <strong>
                      {current.profile.wins}W – {current.profile.losses}L
                    </strong>
                    <em>{formatWinRate(current.profile.wins, current.profile.losses)} win rate · {current.profile.win_streak} streak</em>
                  </div>
                  <div>
                    <span>TOTAL WAGERED VOLUME</span>
                    <strong>{money(current.totals.total_wagered)}</strong>
                    <em>posted entry locks</em>
                  </div>
                  <div>
                    <span>TOTAL WON</span>
                    <strong className="pi-pos">{money(current.totals.total_won)}</strong>
                    <em>
                      {liveMode ? (
                        <>posted prize payouts · {money(current.totals.total_refunded)} refunded</>
                      ) : (
                        <>
                          {money(walletPaidOrPending)} Already Paid/Pending · {money(current.totals.available_withdrawable)} Available
                        </>
                      )}
                    </em>
                  </div>
                  <div>
                    <span>TOTAL LOST</span>
                    <strong>{money(current.totals.total_lost)}</strong>
                    <em>wagered minus refunds</em>
                  </div>
                  <div>
                    <span>PENDING ESCROW</span>
                    <strong>{money(current.totals.pending_escrow)}</strong>
                    <em>locked entry stakes</em>
                  </div>
                  <div>
                    <span>AVAILABLE WITHDRAWABLE</span>
                    <strong className="pi-pos">{money(current.totals.available_withdrawable)}</strong>
                    <em>Available Cash bucket</em>
                  </div>
                </div>

                <div className="pi-withdrawal-box">
                  <div className={`pi-max-withdraw ${canRequestWithdrawal ? 'is-eligible' : 'is-blocked'}`}>
                    <div className="pi-max-withdraw-main">
                      <span className="pi-max-withdraw-label">MAX ELIGIBLE TO WITHDRAW RIGHT NOW</span>
                      <strong className="pi-max-withdraw-value">
                        {money(canRequestWithdrawal ? Number(current.withdrawal.net) || 0 : 0)}
                      </strong>
                      <em className="pi-max-withdraw-note">
                        {canRequestWithdrawal ? (
                          <>
                            Exact quote_withdrawal net after fees
                            {Number(current.withdrawal.fee) > 0
                              ? ` (${money(Number(current.withdrawal.amount) || 0)} request minus ${money(Number(current.withdrawal.fee) || 0)} fee).`
                              : ' (no withdrawal fee this month).'}
                          </>
                        ) : (
                          <>
                            Blocked right now · quote_withdrawal net is {money(Number(current.withdrawal.net) || 0)} after fees
                            {Number(current.withdrawal.fee) > 0
                              ? ` (${money(Number(current.withdrawal.amount) || 0)} request minus ${money(Number(current.withdrawal.fee) || 0)} fee).`
                              : '.'}
                          </>
                        )}
                      </em>
                      {Number(current.withdrawal.creator_commission_cash) > 0 && (
                        <em className="pi-max-withdraw-note pi-creator-cash-note">
                          Includes {money(Number(current.withdrawal.creator_commission_cash))} Creator Match Commission • 0x Play-Through (counted 1:1).
                        </em>
                      )}
                    </div>
                    <div className="pi-max-withdraw-side">
                      <span className={`pi-elig-badge ${canRequestWithdrawal ? 'ok' : 'blocked'}`}>
                        {canRequestWithdrawal ? <CheckCircle2 size={13} /> : <X size={13} />}
                        {canRequestWithdrawal ? 'ELIGIBLE NOW' : quoteEligible && geoBlocked ? 'GEO CHECK REQUIRED' : 'BLOCKED'}
                      </span>
                      <span className="pi-max-withdraw-status">
                        {canRequestWithdrawal
                          ? 'Available to request now'
                          : quoteEligible && geoBlocked
                            ? 'State / geo verification required'
                            : 'Currently blocked — see reason below'}
                      </span>
                    </div>
                  </div>
                  <div className="pi-withdrawal-head">
                    <div>
                      <span className="eyebrow">WITHDRAWAL ELIGIBILITY BREAKDOWN</span>
                      <strong>
                        {canRequestWithdrawal
                          ? 'Eligible for withdrawal request'
                          : quoteEligible && geoBlocked
                            ? 'Quote eligible — state / geo verification required'
                            : 'Not eligible for withdrawal request'}
                      </strong>
                    </div>
                  </div>
                  {!liveMode && (
                    <p className="pi-demo-warning">
                      Sandbox preview figures use the demo wallet. Live staff sessions copy the existing quote_withdrawal
                      formula exactly; fee math and Treasury / CPA Tax rules are unchanged.
                    </p>
                  )}
                  {current.withdrawal.block_reason && (
                    <p className="pi-block-reason">
                      <AlertTriangle size={13} /> {current.withdrawal.block_reason}
                    </p>
                  )}
                  {geoBlocked && current.withdrawal.geo_block_reason && (
                    <p className="pi-block-reason">
                      <AlertTriangle size={13} /> {current.withdrawal.geo_block_reason}
                    </p>
                  )}
                  <dl className="pi-withdraw-facts">
                    <div>
                      <dt>Available balance</dt>
                      <dd>{money(Number(current.withdrawal.available_balance) || 0)}</dd>
                    </div>
                    <div>
                      <dt>Play Credits (non-withdrawable)</dt>
                      <dd>{money(Number(current.withdrawal.play_credits_balance) || 0)}</dd>
                    </div>
                    <div>
                      <dt>Request amount</dt>
                      <dd>{money(Number(current.withdrawal.amount) || 0)}</dd>
                    </div>
                    <div>
                      <dt>Withdrawal fee</dt>
                      <dd>{money(Number(current.withdrawal.fee) || 0)}</dd>
                    </div>
                    <div>
                      <dt>Net payout</dt>
                      <dd className="pi-pos">{money(Number(current.withdrawal.net) || 0)}</dd>
                    </div>
                    <div>
                      <dt>Minimum withdrawal</dt>
                      <dd>{money(Number(current.withdrawal.min_withdrawal) || 0)}</dd>
                    </div>
                    <div>
                      <dt>Free withdrawals / month</dt>
                      <dd>
                        {current.withdrawal.allowance === null ? 'Unlimited' : current.withdrawal.free_monthly_withdrawals} · used{' '}
                        {current.withdrawal.used_this_month}
                        {current.withdrawal.free_remaining !== null ? ` · ${current.withdrawal.free_remaining} left` : ''}
                      </dd>
                    </div>
                    <div>
                      <dt>Extra withdrawal fee</dt>
                      <dd>{money(Number(current.withdrawal.extra_withdrawal_fee) || 0)}</dd>
                    </div>
                    <div>
                      <dt>VIP status</dt>
                      <dd>{current.withdrawal.is_vip ? 'VIP active' : 'Standard'}</dd>
                    </div>
                    <div>
                      <dt>Tax year</dt>
                      <dd>{current.withdrawal.tax_year}</dd>
                    </div>
                    <div>
                      <dt>Net winnings YTD</dt>
                      <dd>{money(Number(current.withdrawal.net_winnings) || 0)}</dd>
                    </div>
                    <div>
                      <dt>Affiliate commissions YTD</dt>
                      <dd>{money(Number(current.withdrawal.affiliate_commissions) || 0)}</dd>
                    </div>
                    <div>
                      <dt>Creator Partner commissions YTD</dt>
                      <dd>
                        {money(Number(current.withdrawal.creator_commissions) || 0)}{' '}
                        <span className="pi-dt-sub">Creator Match Commission • 0x Play-Through</span>
                      </dd>
                    </div>
                    <div>
                      <dt>Creator cash commission balance</dt>
                      <dd>
                        {money(Number(current.withdrawal.creator_commission_cash) || 0)}{' '}
                        <span className="pi-dt-sub">Included in Available Cash · 1:1 eligible to withdraw</span>
                      </dd>
                    </div>
                    <div>
                      <dt>W-9 threshold / on file / required</dt>
                      <dd>
                        {money(Number(current.withdrawal.w9_threshold) || 0)} · {current.withdrawal.w9_on_file ? 'On file' : 'Not on file'} ·{' '}
                        {current.withdrawal.w9_required ? 'Required' : 'Not required'}
                      </dd>
                    </div>
                    <div>
                      <dt>
                        Pending Withdrawals
                        <span className="pi-dt-sub">Already Submitted / Awaiting Payout</span>
                      </dt>
                      <dd>{money(Number(current.wallet.pending_withdrawals) || 0)}</dd>
                    </div>
                    <div>
                      <dt>State / geo withdrawal gate</dt>
                      <dd>
                        {geoBlocked ? 'Blocked' : 'Clear'}
                        {current.withdrawal.geo_state ? ` · ${current.withdrawal.geo_state}` : ''}
                      </dd>
                    </div>
                  </dl>
                  {(current.creator_commission_ledger?.length ?? 0) > 0 && (
                    <div className="pi-creator-ledger">
                      <span className="eyebrow">CREATOR COMMISSION LEDGER // 0x PLAY-THROUGH</span>
                      <strong>{CREATOR_LEDGER_LABEL}</strong>
                      <div className="pi-creator-ledger-list">
                        {current.creator_commission_ledger!.map((row) => (
                          <div key={row.id} className="pi-creator-ledger-row">
                            <div>
                              <strong>{row.title}</strong>
                              <span>{row.detail}</span>
                            </div>
                            <em>{money(row.amount)}</em>
                            <span className="pi-creator-ledger-date">{safeDate(row.created_at)}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  <p className="pi-footnote">
                    {liveMode
                      ? 'Pulled from the existing quote_withdrawal calculation: free-withdrawal allowance, platform fee settings, W-9 threshold and Treasury/CPA Tax year totals. The geo/state gate mirrors request_withdrawal read-only (valid 24-hour state receipt + live State Permissions). No withdrawal math is changed by this inspector.'
                      : 'Sandbox wallet preview. Connect a live staff session for the exact withdrawal eligibility calculation.'}
                  </p>
                </div>
              </SectionCard>

          {/* Match-by-match audit trail — full width */}
          <SectionCard icon={Swords} eyebrow="FULL MATCH AUDIT TRAIL // H2H + BRACKET TOURNAMENTS" title="Match-by-match audit" className="pi-audit-card">
            {(current.match_audit.length ?? 0) === 0 ? (
              <p className="pi-muted">No H2H or bracket matches recorded for this player.</p>
            ) : (
              <div className="pi-match-list">
                {current.match_audit.map((match) => (
                  <MatchAuditRow key={`${match.match_type}:${match.id}`} match={match} />
                ))}
              </div>
            )}
            <p className="pi-footnote">
              Status values: COMPLETED, DISPUTED, FORFEIT, VOIDED. Expand any match to compare submitted blind scores
              against AI OCR readings, payout/entry ledger entries and linked dispute cases.
            </p>
          </SectionCard>

          {/* Manual discipline dialog */}
          {dialogAction && (
            <div
              className="pi-dialog-overlay"
              role="presentation"
              onMouseDown={(event) => {
                if (event.target === event.currentTarget && !submitting) setDialogAction(null);
              }}
            >
              <form className="glass-panel pi-dialog" role="dialog" aria-modal="true" aria-label="Issue discipline action" onSubmit={submitAction}>
                <header className="pi-dialog-head">
                  <div>
                    <span className="eyebrow">DISCIPLINE ACTION // {liveMode ? 'LIVE' : 'SANDBOX'}</span>
                    <h3>
                      {ACTION_LABEL[dialogAction]} for @{current.profile.username}
                    </h3>
                  </div>
                  <button type="button" className="modal-x" onClick={() => setDialogAction(null)} disabled={submitting} aria-label="Close action dialog">
                    <X size={18} />
                  </button>
                </header>

                <div className="pi-dialog-body">
                  <label>
                    <span>ACTION</span>
                    <select
                      value={dialogAction}
                      onChange={(event) => {
                        const next = event.target.value as DisciplineAction;
                        setDialogAction(next);
                        if (next !== 'warning' && next !== 'strike') setInfractionCategory('standard');
                      }}
                      disabled={submitting}
                    >
                      {availableActions.some((o) => o.value === dialogAction) ? (
                        availableActions.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))
                      ) : (
                        <option value={dialogAction}>{ACTION_LABEL[dialogAction]}</option>
                      )}
                    </select>
                  </label>
                  {(dialogAction === 'warning' || dialogAction === 'strike') && (
                    <>
                      <label>
                        <span>INFRACTION CATEGORY</span>
                        <select
                          value={infractionCategory}
                          onChange={(event) => setInfractionCategory(event.target.value as InfractionCategory)}
                          disabled={submitting}
                          data-testid="pi-infraction-category"
                        >
                          <option value="standard">Standard policy violation</option>
                          <option value="confirmed_cheating">{CONFIRMED_CHEATING_LABEL}</option>
                        </select>
                      </label>
                      {infractionCategory === 'confirmed_cheating' && (
                        <p className="pi-cheating-warning">
                          <ShieldAlert size={13} /> Confirmed cheating immediately elevates the ban-risk badge to Critical —
                          Permanent Ban Recommended, even when the numeric discipline count is below the 3-strike threshold.
                        </p>
                      )}
                    </>
                  )}
                  {dialogAction === 'suspend' && (
                    <label>
                      <span>SUSPENSION DAYS (1–365)</span>
                      <input
                        type="number"
                        min={1}
                        max={365}
                        value={suspendDays}
                        onChange={(event) => setSuspendDays(event.target.value)}
                        disabled={submitting}
                      />
                    </label>
                  )}
                  <label>
                    <span>REASON (AUDIT LOG, REQUIRED)</span>
                    <input
                      type="text"
                      value={reason}
                      onChange={(event) => {
                        setReason(event.target.value);
                        setActionError(null);
                      }}
                      maxLength={500}
                      placeholder="Short reason shown in the Audit Log"
                      disabled={submitting}
                      autoFocus
                    />
                  </label>
                  <label>
                    <span>STAFF NOTES (DISCIPLINE LOG)</span>
                    <textarea
                      rows={3}
                      value={notes}
                      onChange={(event) => setNotes(event.target.value)}
                      maxLength={1000}
                      placeholder="Internal notes for Staff, HR, Management and Owner"
                      disabled={submitting}
                    />
                  </label>
                  <div className="pi-dialog-row">
                    <label>
                      <span>LINKED MATCH (OPTIONAL)</span>
                      <select value={linkMatch} onChange={(event) => setLinkMatch(event.target.value)} disabled={submitting}>
                        <option value="">No linked match</option>
                        {matchOptions.map((o, index) => (
                          <option key={`${o.value}:${index}`} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>LINKED CASE ID (OPTIONAL)</span>
                      <select value={linkCase} onChange={(event) => setLinkCase(event.target.value)} disabled={submitting}>
                        <option value="">No linked case</option>
                        {[...caseOptions.entries()].map(([id, label]) => (
                          <option key={id} value={id}>
                            {label} · {id.slice(0, 8)}…
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {dialogAction === 'suspend' && (
                    <p className="pi-block-reason">
                      <Lock size={13} /> Suspension blocks play immediately. When the end date passes, a Manager or Owner must
                      use Reinstate to restore account access.
                    </p>
                  )}
                  {dialogAction === 'ban' && (
                    <p className="pi-block-reason">
                      <AlertTriangle size={13} /> A ban sets account status to banned and records the timestamp. Only a Manager
                      or Owner can reverse it with Reinstate.
                    </p>
                  )}
                  {liveMode && (
                    <p className="pi-dialog-note">
                      <ScrollText size={13} /> This action writes an immutable Audit Log row with actor, role, reason, before/after
                      state and the discipline record ID.
                    </p>
                  )}
                  {actionError && (
                    <div className="pi-error" role="alert">
                      {actionError}
                    </div>
                  )}
                </div>
                <footer className="pi-dialog-foot">
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDialogAction(null)} disabled={submitting}>
                    Cancel
                  </button>
                  <button type="submit" className={`btn btn-sm ${dialogAction === 'warning' || dialogAction === 'strike' || dialogAction === 'reinstate' ? 'btn-primary' : 'pi-danger-solid'}`} disabled={submitting}>
                    {submitting ? <RefreshCw size={14} className="spin" /> : dialogAction === 'warning' || dialogAction === 'strike' ? <ShieldAlert size={14} /> : dialogAction === 'reinstate' ? <CheckCircle2 size={14} /> : <UserX size={14} />}
                    {submitting ? 'Saving…' : `Confirm ${ACTION_LABEL[dialogAction]}`}
                  </button>
                </footer>
              </form>
            </div>
          )}
        </>
      )}
    </div>
  );
}
