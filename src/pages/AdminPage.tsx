import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  ClipboardList,
  Crosshair,
  Crown,
  FlaskConical,
  Gamepad2,
  Gavel,
  Headphones,
  Landmark,
  LifeBuoy,
  Lock,
  MessageSquare,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  Siren,
  Trophy,
  UserCheck,
  UserSearch,
  Users,
  Wallet,
  type LucideIcon,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import type { StaffRole } from '../types';
import { activeStaffRole, can, ROLE_META } from '../lib/rbac';
import { fetchStaffCreatorAffiliates } from '../lib/backend';
import { staffActor } from '../lib/staffOps';
import { Avatar } from '../components/ui';
import { OverviewModule } from '../admin/OverviewModule';
import { DisputesModule } from '../admin/DisputesModule';
import { TournamentsModule } from '../admin/TournamentsModule';
import { PayoutsModule } from '../admin/PayoutsModule';
import { ComplianceModule, TeamModule } from '../admin/TeamModules';
import { SettingsModule } from '../admin/SettingsModule';
import { AuditModule } from '../admin/AuditModule';
import { SupportLiveChatModule } from '../admin/SupportLiveChatModule';
import { canUseSupportHub, countOpenSupportQueue } from '../lib/supportHub';
import { TreasuryPanel } from '../admin/TreasuryPanel';
import { TermsRulesPanel } from '../admin/TermsRulesPanel';
import { StreamSandboxPanel } from '../admin/StreamSandboxPanel';
import { GameMapperModule } from '../admin/GameMapperModule';
import { GeoDemoPanel } from '../admin/GeoDemoPanel';
import { PlayerInspectorModule } from '../admin/PlayerInspectorModule';
import { StaffNotificationCenter } from '../components/StaffNotificationCenter';
import { missingW9Count } from '../lib/treasury';
import {
  activeCircuitBreakers,
  emergencyControlsOf,
} from '../lib/emergency';

type AdminTab =
  | 'overview'
  | 'players'
  | 'treasury'
  | 'stream-sandbox'
  | 'ai-game-mapper'
  | 'geo-demo'
  | 'disputes'
  | 'tournaments'
  | 'payouts'
  | 'support'
  | 'team'
  | 'compliance'
  | 'terms'
  | 'settings'
  | 'audit';

const TABS: Array<{
  id: AdminTab;
  label: string;
  icon: LucideIcon;
  visible: (role: StaffRole) => boolean;
}> = [
  { id: 'overview', label: 'Overview', icon: Activity, visible: (role) => can(role, 'overview.view') },
  {
    id: 'players',
    label: 'Player Inspector',
    icon: UserSearch,
    visible: (role) => can(role, 'overview.view'),
  },
  {
    id: 'treasury',
    label: 'Treasury & CPA Tax',
    icon: Landmark,
    visible: (role) => role === 'owner' && can(role, 'treasury.view'),
  },
  {
    id: 'stream-sandbox',
    label: 'AI Stream Sandbox',
    icon: FlaskConical,
    visible: (role) => role === 'support' || role === 'manager' || role === 'owner',
  },
  {
    id: 'ai-game-mapper',
    label: 'AI Game Mapper',
    icon: Crosshair,
    visible: (role) => role === 'owner',
  },
  {
    id: 'geo-demo',
    label: 'Geo & VPN Demo',
    icon: ShieldCheck,
    visible: (role) => role === 'owner' || role === 'manager',
  },
  { id: 'disputes', label: 'Disputes & Anti-Cheat', icon: Gavel, visible: (role) => can(role, 'disputes.view') },
  { id: 'tournaments', label: 'Tournaments', icon: Trophy, visible: (role) => can(role, 'tournaments.manage') },
  { id: 'payouts', label: 'Withdrawals', icon: Wallet, visible: (role) => can(role, 'payouts.review') },
  {
    id: 'support',
    label: 'Support & Live Chat',
    icon: LifeBuoy,
    visible: (role) => canUseSupportHub(role),
  },
  {
    id: 'team',
    label: 'Team & HR',
    icon: Users,
    visible: (role) => can(role, 'staff.manage') || can(role, 'payouts.review'),
  },
  {
    id: 'compliance',
    label: 'Compliance',
    icon: ShieldCheck,
    visible: (role) => can(role, 'kyc.review') || can(role, 'compliance.view'),
  },
  {
    id: 'terms',
    label: 'Terms & Rules',
    icon: ScrollText,
    visible: (role) => role === 'owner',
  },
  { id: 'settings', label: 'Platform Settings', icon: SlidersHorizontal, visible: (role) => can(role, 'settings.edit') },
  { id: 'audit', label: 'Audit Log', icon: ScrollText, visible: (role) => can(role, 'audit.view') },
];

/** Normalize legacy tab URLs (?tab=tickets / ?tab=chat) into the unified Support & Live Chat tab. */
function resolveTabParam(raw: string | null): AdminTab | null {
  if (!raw) return null;
  const alias = raw === 'sandbox' || raw === 'ai-sandbox' ? 'stream-sandbox' : raw;
  // ?tab=sandbox and ?tab=ai-sandbox both open the staff AI Stream Sandbox.
  const normalized = alias === 'tickets' || alias === 'chat' ? 'support' : alias;
  return TABS.some((item) => item.id === normalized) ? (normalized as AdminTab) : null;
}

const GATE_ROLES: Array<{ role: Exclude<StaffRole, 'player'>; icon: LucideIcon }> = [
  { role: 'support', icon: Headphones },
  { role: 'hr', icon: UserCheck },
  { role: 'manager', icon: ClipboardList },
  { role: 'owner', icon: Crown },
];

/** Role-gated Staff & Operations Command Center at /admin. */
export function AdminPage() {
  const { db, viewRole, setViewRole, toast } = useApp();
  const backend = useBackend();
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState<AdminTab>(() => resolveTabParam(searchParams.get('tab')) ?? 'overview');
  const [unclaimedCases, setUnclaimedCases] = useState(0);
  const [livePendingCreatorApps, setLivePendingCreatorApps] = useState<number | null>(null);
  const focusCaseId = searchParams.get('case');
  const focusNonce = searchParams.get('t');

  // Live staff session: an active staff profile opens the console with its real
  // role, so a signed-in Owner/Admin does not need the sandbox view switcher.
  const liveStaffRole = backend.ready && backend.signedIn ? activeStaffRole(backend.profile) : null;
  const liveActiveStaff = liveStaffRole !== null;
  const liveDisputeStaff = liveStaffRole === 'support' || liveStaffRole === 'manager' || liveStaffRole === 'owner';
  const effectiveRole: StaffRole = liveStaffRole ?? viewRole;
  const emergencyControls =
    backend.ready && backend.signedIn && backend.emergencyControls
      ? backend.emergencyControls
      : emergencyControlsOf(db.settings);
  const activeBreakers = activeCircuitBreakers(emergencyControls);

  // Live Team & HR badge: pending Creator Partner applications from Supabase.
  useEffect(() => {
    if (!liveActiveStaff || !liveStaffRole || !can(liveStaffRole, 'payouts.review')) {
      setLivePendingCreatorApps(null);
      return undefined;
    }
    let active = true;
    fetchStaffCreatorAffiliates()
      .then((data) => {
        if (active) setLivePendingCreatorApps(data.applications.filter((item) => item.status === 'pending').length);
      })
      .catch(() => {
        /* The Creator Affiliates panel shows its own live error state. */
      });
    return () => {
      active = false;
    };
  }, [liveActiveStaff, liveStaffRole, tab]);

  // Notification clicks navigate to /admin?tab=disputes&case=<id>; keep the
  // active tab in sync when the query string changes on the same route.
  useEffect(() => {
    const requested = resolveTabParam(searchParams.get('tab'));
    if (requested) setTab(requested);
  }, [searchParams]);
  const liveActorName = liveActiveStaff
    ? backend.profile?.display_name || backend.profile?.username || ''
    : '';

  /* ------------------------- Player isolation ------------------------ */
  if (effectiveRole === 'player') {
    return (
      <div className="page admin-page">
        <div className="container">
          <section className="glass-panel adm-gate">
            <span className="adm-gate-icon">
              <Lock size={30} />
            </span>
            <span className="eyebrow">STAFF COMMAND CENTER // ACCESS RESTRICTED</span>
            <h1>
              /admin is locked in <span className="grad-cyan">Player View</span>
            </h1>
            <p>
              Player accounts only reach H2H matchmaking, tournaments, their own wallet ledger, their own matches and
              dispute submissions. Treasury metrics, the withdrawal queue, disputes, KYC records, platform settings and
              the audit log are isolated by role-based access control.
            </p>
            <div className="adm-gate-roles">
              {GATE_ROLES.map(({ role, icon: Icon }) => {
                const meta = ROLE_META[role];
                return (
                  <button
                    key={role}
                    type="button"
                    className="adm-gate-role"
                    style={{ ['--role-accent' as string]: meta.accent }}
                    onClick={() => {
                      setViewRole(role);
                      toast(`${meta.label}: ${meta.title}.`, 'info');
                    }}
                  >
                    <span className="adm-gate-role-icon">
                      <Icon size={19} />
                    </span>
                    <span className="adm-gate-role-copy">
                      <strong>{meta.label}</strong>
                      <em>{meta.title}</em>
                      <span>{meta.blurb}</span>
                    </span>
                    <ArrowRight size={16} />
                  </button>
                );
              })}
            </div>
            <div className="adm-gate-foot">
              <Link to="/play" className="btn btn-primary">
                <Gamepad2 size={16} /> Back to Player Lobby
              </Link>
              <span className="adm-hint">You can also switch roles any time with the Demo View Switcher pill.</span>
            </div>
          </section>
        </div>
      </div>
    );
  }

  /* ------------------------- Staff console --------------------------- */
  const meta = ROLE_META[effectiveRole];
  const actor = staffActor(db, effectiveRole);
  const actorName = liveActorName || actor.name;
  const visibleTabs = TABS.filter((item) => item.visible(effectiveRole));
  const activeTab = visibleTabs.some((item) => item.id === tab) ? tab : visibleTabs[0]?.id ?? 'overview';

  const badges: Partial<Record<AdminTab, number>> = {
    treasury: missingW9Count(db),
    disputes: liveDisputeStaff
      ? unclaimedCases
      : db.disputes.filter((item) => item.status === 'open' || item.status === 'escalated').length,
    payouts: db.withdrawals.filter((item) => item.status === 'Pending Review' || item.status === 'Pending Owner Approval').length,
    support: countOpenSupportQueue(db),
    compliance: db.kycRecords.filter((item) => item.status === 'pending').length,
    tournaments: db.tournaments.filter((item) => item.status === 'live').length,
    team: liveActiveStaff && livePendingCreatorApps !== null
      ? livePendingCreatorApps
      : (db.creatorProgram?.applications ?? []).filter((item) => item.status === 'Pending').length,
  };

  return (
    <div className="page admin-page">
      <div className="container">
        {activeBreakers.length > 0 && (
          <div className="ecb-admin-banner" role="alert" aria-label="Active emergency circuit breakers">
            <span className="ecb-admin-banner-icon">
              <Siren size={20} />
            </span>
            <div className="ecb-admin-banner-copy">
              <strong>EMERGENCY CIRCUIT BREAKERS ACTIVE</strong>
              <span className="ecb-admin-banner-tags">
                {activeBreakers.map((item) => (
                  <em key={item.key}>{item.activeLabel}</em>
                ))}
              </span>
              <p>{emergencyControls.message.trim() || 'One or more Owner emergency kill-switches are ON. Review Platform Settings before taking financial action.'}</p>
            </div>
            {effectiveRole === 'owner' && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setTab('settings')}>
                Open Platform Settings
              </button>
            )}
          </div>
        )}
        <header className="adm-header">
          <div className="adm-header-main">
            <span className="eyebrow">
              <span className="live-dot" /> VANTA OPS // STAFF &amp; OPERATIONS COMMAND CENTER
            </span>
            <h1>
              {meta.title.split(' ')[0]} <span className="grad-cyan">{meta.title.split(' ').slice(1).join(' ')}</span>
            </h1>
            <p>{meta.blurb}</p>
          </div>
          <div className="adm-header-side">
            {liveDisputeStaff && <StaffNotificationCenter onUnclaimedChange={setUnclaimedCases} />}
            <div className="glass-panel adm-actor" style={{ ['--role-accent' as string]: meta.accent }}>
              <Avatar name={actorName} accent={meta.accent} size={40} />
              <div>
                <span>{liveActiveStaff ? 'LIVE STAFF SESSION' : 'SANDBOX SESSION'}</span>
                <strong>{actorName}</strong>
                <em>{meta.label}</em>
              </div>
            </div>
            <Link to="/play" className="btn btn-ghost btn-sm adm-lobby-link">
              Player Lobby <ArrowUpRight size={14} />
            </Link>
          </div>
        </header>

        <nav className="adm-tabs" role="tablist" aria-label="Staff console modules">
          {visibleTabs.map((item) => {
            const Icon = item.icon;
            const badge = badges[item.id] ?? 0;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={activeTab === item.id}
                className={`adm-tab ${activeTab === item.id ? 'active' : ''}`}
                onClick={() => setTab(item.id)}
              >
                <Icon size={15} />
                <span>{item.label}</span>
                {badge > 0 && <em>{badge}</em>}
              </button>
            );
          })}
        </nav>

        <div className="adm-content" role="tabpanel">
          {activeTab === 'overview' && <OverviewModule onOpenTab={(next) => setTab(next as AdminTab)} />}
          {activeTab === 'players' && <PlayerInspectorModule role={effectiveRole} liveStaff={liveActiveStaff} />}
          {activeTab === 'treasury' && <TreasuryPanel />}
          {activeTab === 'stream-sandbox' && <StreamSandboxPanel />}
          {activeTab === 'ai-game-mapper' && <GameMapperModule />}
          {activeTab === 'geo-demo' && <GeoDemoPanel />}
          {activeTab === 'disputes' && <DisputesModule focusCaseId={focusCaseId} focusNonce={focusNonce} />}
          {activeTab === 'tournaments' && <TournamentsModule />}
          {activeTab === 'payouts' && <PayoutsModule />}
          {activeTab === 'support' && <SupportLiveChatModule />}
          {activeTab === 'team' && <TeamModule role={effectiveRole} />}
          {activeTab === 'compliance' && <ComplianceModule />}
          {activeTab === 'terms' && <TermsRulesPanel role={effectiveRole} />}
          {activeTab === 'settings' && <SettingsModule role={effectiveRole} />}
          {activeTab === 'audit' && <AuditModule />}
        </div>

        <footer className="adm-footer">
          <span>
            <span className="live-dot emerald" /> Role: {meta.label} · {visibleTabs.length} module
            {visibleTabs.length === 1 ? '' : 's'} unlocked
          </span>
          <span>Every staff action is audit-logged with actor, role, reason, timestamp and before/after state.</span>
        </footer>
      </div>
    </div>
  );
}
