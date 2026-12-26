import { useEffect } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Coins,
  Crown,
  Eye,
  Gamepad2,
  Gift,
  Info,
  LayoutDashboard,
  Lock,
  MessageSquare,
  Plus,
  ShieldCheck,
  Swords,
  Trophy,
  Tv,
  UserRound,
  Wallet,
  X,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { findPlayer } from '../data/seed';
import { money } from '../lib/format';
import { tournamentFinanceFor } from '../lib/fees';
import { isActiveStaffProfile } from '../lib/rbac';
import { Logo } from './Logo';
import { NotificationBell } from './NotificationBell';
import { PlayerMatchAlertsControl, PlayerMatchAlertsWatcher } from './PlayerMatchAlerts';
import { SupabaseStatusBar } from './SupabaseStatusBar';
import { OnboardingGate } from './OnboardingGate';
import { DepositModal } from './DepositModal';
import { WithdrawModal } from './WithdrawModal';
import { VipModal } from './VipModal';
import { DemoRoleSwitcher } from './DemoRoleSwitcher';
import { GeoDemoBanner } from './GeoDemoBanner';
import { GeoNoticeModal } from './GeoNoticeModal';
import { RegionRestrictedGate } from './RegionRestrictedGate';
import { Avatar } from './ui';
import { AccountControl } from './AccountControl';
import { AuthModal } from './AuthModal';

interface NavItem {
  to: string;
  label: string;
  dockLabel: string;
  icon: LucideIcon;
  /** Shows the red live-dot indicator (Watch Live). */
  live?: boolean;
}

const NAV_ITEMS: NavItem[] = [
  { to: '/play', label: 'Head-to-Head', dockLabel: 'Play', icon: Swords },
  { to: '/watch', label: 'Watch Live', dockLabel: 'Watch', icon: Tv, live: true },
  { to: '/tournaments', label: 'Tournaments', dockLabel: 'Events', icon: Trophy },
  { to: '/matches', label: 'My Matches', dockLabel: 'Matches', icon: Gamepad2 },
  { to: '/chat', label: 'Chat', dockLabel: 'Chat', icon: MessageSquare },
  { to: '/wallet', label: 'Wallet', dockLabel: 'Wallet', icon: Wallet },
  { to: '/profile', label: 'Player Profile', dockLabel: 'Profile', icon: UserRound },
  { to: '/refer', label: 'Refer & Earn', dockLabel: 'Refer', icon: Gift },
  { to: '/rules', label: 'Rules', dockLabel: 'Rules', icon: ShieldCheck },
];

/** Sidebar micro-categories: same destinations and icons as the bottom dock. */
const NAV_GROUPS: Array<{ label: string; routes: string[] }> = [
  { label: 'Play', routes: ['/play', '/watch'] },
  { label: 'Compete', routes: ['/tournaments', '/matches'] },
  { label: 'Your Arena', routes: ['/wallet', '/profile', '/refer'] },
  { label: 'Connect', routes: ['/chat', '/rules'] },
];

const CRUMB_LABELS: Record<string, string> = {
  play: 'Head-to-Head',
  watch: 'Watch Live',
  tournaments: 'Tournaments',
  matches: 'My Matches',
  'live-match': 'Match Room',
  chat: 'Chat',
  wallet: 'Wallet',
  profile: 'Player Profile',
  player: 'Player Profile',
  refer: 'Refer & Earn',
  rules: 'Rules',
  privacy: 'Privacy Policy',
  terms: 'Terms of Service',
  admin: 'Staff Console',
};

const FOOTER_DISCLAIMER =
  'All game titles and trademarks belong to their respective owners. VANTA is an independent skill-gaming platform and is not affiliated with or endorsed by any game publisher.';

const TOAST_ICONS: Record<string, LucideIcon> = {
  success: CheckCircle2,
  info: Info,
  warn: AlertTriangle,
  error: XCircle,
};

function ScrollToTop() {
  const { pathname, hash } = useLocation();
  useEffect(() => {
    if (hash) {
      const id = decodeURIComponent(hash.slice(1));
      const timer = window.setTimeout(() => {
        const target = document.getElementById(id);
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        else window.scrollTo(0, 0);
      }, 120);
      return () => window.clearTimeout(timer);
    }
    window.scrollTo(0, 0);
    return undefined;
  }, [pathname, hash]);
  return null;
}

/** Top-bar breadcrumbs derived from the current route (display only). */
function Breadcrumbs() {
  const { pathname } = useLocation();
  const segments = pathname.split('/').filter(Boolean);
  const root = segments[0] || 'play';
  const label = CRUMB_LABELS[root] ?? 'Arena';
  const crumbs: Array<{ label: string; to?: string }> = [
    { label: 'Arena', to: '/play' },
    { label, to: segments[1] ? `/${root}` : undefined },
  ];
  if (segments[1]) {
    const detailLabel =
      root === 'tournaments' ? 'Tournament' : root === 'admin' ? 'Console' : root === 'player' ? 'Profile' : 'Match Room';
    if (detailLabel !== label) crumbs.push({ label: detailLabel });
  }
  return (
    <nav className="es-crumbs" aria-label="Breadcrumb">
      {crumbs.map((crumb, index) => {
        const isLast = index === crumbs.length - 1;
        return (
          <span key={`${crumb.label}-${index}`} className="es-crumb">
            {index > 0 && <ChevronRight size={13} className="es-crumb-sep" aria-hidden="true" />}
            {crumb.to && !isLast ? (
              <NavLink to={crumb.to}>{crumb.label}</NavLink>
            ) : (
              <span className="es-crumb-current" aria-current={isLast ? 'page' : undefined}>
                {crumb.label}
              </span>
            )}
          </span>
        );
      })}
    </nav>
  );
}

/** Desktop navigation rail: brand, grouped links, and the live arena stats widget. */
function Sidebar({ showConsole, actionCount }: { showConsole: boolean; actionCount: number }) {
  const { db } = useApp();
  const { walletState } = useBackend();
  const wallet = walletState ?? db.wallet;
  const liveMatches = db.matches.filter(
    (match) => match.status === 'in_progress' || match.status === 'awaiting_confirmation',
  ).length;
  const liveEvents = db.tournaments.filter((tournament) => tournament.status === 'live').length;
  const openEvents = db.tournaments.filter(
    (tournament) => tournament.status !== 'completed' && tournament.status !== 'cancelled',
  ).length;
  const prizePool = db.tournaments.reduce((sum, tournament) => {
    if (tournament.status === 'completed' || tournament.status === 'cancelled') return sum;
    return sum + tournamentFinanceFor(tournament, db.settings).pool;
  }, 0);

  return (
    <aside className="es-sidebar" aria-label="Sidebar navigation">
      <div className="es-sidebar-brand">
        <Logo />
      </div>
      <nav className="es-nav" aria-label="Primary navigation">
        {NAV_GROUPS.map((group) => (
          <div className="es-nav-group" key={group.label}>
            <span className="es-nav-cat">{group.label}</span>
            {NAV_ITEMS.filter((item) => group.routes.includes(item.to)).map((item) => {
              const Icon = item.icon;
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={({ isActive }) => `es-nav-item ${isActive ? 'active' : ''}`}
                  aria-label={item.label}
                >
                  <Icon size={17} strokeWidth={1.7} aria-hidden="true" />
                  <span className="es-nav-label">{item.label}</span>
                  {item.live && (
                    <span className="es-nav-live">
                      <i className="nav-live-dot" aria-hidden="true" />
                      LIVE
                    </span>
                  )}
                  {item.to === '/matches' && actionCount > 0 && (
                    <span className="es-nav-badge">{actionCount}</span>
                  )}
                </NavLink>
              );
            })}
            {group.label === 'Connect' && showConsole && (
              <NavLink
                to="/admin"
                className={({ isActive }) => `es-nav-item ${isActive ? 'active' : ''}`}
                aria-label="Staff Console"
              >
                <LayoutDashboard size={17} strokeWidth={1.7} aria-hidden="true" />
                <span className="es-nav-label">Staff Console</span>
              </NavLink>
            )}
          </div>
        ))}
      </nav>
      <div className="es-live-widget" aria-label="Arena live stats">
        <div className="es-live-head">
          <span className="es-live-title">
            <span className="live-dot" aria-hidden="true" />
            Arena Live
          </span>
          <span className="es-live-season">S07</span>
        </div>
        <dl className="es-live-rows">
          <div>
            <dt>Live now</dt>
            <dd>{liveMatches + liveEvents}</dd>
          </div>
          <div>
            <dt>Open events</dt>
            <dd>{openEvents}</dd>
          </div>
          <div>
            <dt>Prize pool</dt>
            <dd className="gold">{money(prizePool)}</dd>
          </div>
          <div>
            <dt>Cash balance</dt>
            <dd>{money(wallet.available)}</dd>
          </div>
        </dl>
      </div>
    </aside>
  );
}

function TopBar() {
  const { db, openDeposit, openVip, geoAccess } = useApp();
  const navigate = useNavigate();
  // When a Supabase session is active, the header shows the live wallet balances.
  const { walletState } = useBackend();
  const wallet = walletState ?? db.wallet;
  const isVip = db.membership.active;
  const tierName = db.monetization.tierName || 'VIP Pass';
  // Custom state mix (only some modes ON): deposit buttons are locked, not clickable.
  // VPN / unverified: the button stays clickable and the geolocation gate opens the notice modal.
  // Region Restricted states (all modes OFF) are hard-blocked by the full-screen gate above.
  const depositAccess = geoAccess('deposit');
  const depositStateLocked = depositAccess.reason === 'state';
  return (
    <header className="hud">
      <div className="hud-inner">
        <div className="es-topbar-left">
          <span className="es-topbar-logo">
            <Logo />
          </span>
          <Breadcrumbs />
        </div>
        <div className="hud-right">
          <div className="wallet-hud" aria-label="Wallet balances: Play Credits and Available Cash">
            <NavLink
              to="/wallet"
              className="wallet-hud-main"
              aria-label={`Wallet balances: ${money(wallet.playCredits)} Play Credits and ${money(wallet.available)} Available Cash`}
            >
              <span className="wh-item credits" title="Play Credits — non-withdrawable cashback & bonus, always spent first">
                <span className="wh-label">
                  <Coins size={10} className="wh-ico" />
                  <span className="wh-label-full">Play Credits</span>
                  <span className="wh-label-short">Credits</span>
                </span>
                <span className="wh-value credits">{money(wallet.playCredits)}</span>
              </span>
              <span className="wh-divider" aria-hidden="true" />
              <span className="wh-item" title="Available Cash — withdrawable to your linked payout bank account, spent second">
                <span className="wh-label">
                  <span className="wh-label-full">Available Cash</span>
                  <span className="wh-label-short">Cash</span>
                </span>
                <span className="wh-value">{money(wallet.available)}</span>
              </span>
            </NavLink>
            <button
              type="button"
              className={`wh-add ${depositStateLocked ? 'is-locked' : ''}`}
              onClick={() => openDeposit()}
              disabled={depositStateLocked}
              aria-label={depositStateLocked ? 'Paid deposits locked in your state' : 'Deposit funds'}
              title={depositStateLocked ? depositAccess.message : 'Deposit funds'}
            >
              {depositStateLocked ? <Lock size={14} strokeWidth={2.4} /> : <Plus size={16} strokeWidth={2.6} />}
            </button>
          </div>
          <NotificationBell />
          <PlayerMatchAlertsControl />
          <button
            type="button"
            className={`vip-hud-btn ${isVip ? 'active' : ''}`}
            onClick={openVip}
            aria-label={`Open ${tierName} membership`}
            title={
              isVip
                ? `${tierName} active · ${money(db.membership.priceMonthly)}/month`
                : `${tierName} · ${money(db.monetization.priceMonthly)}/month`
            }
          >
            <Crown size={15} />
            <span className="vip-hud-text">{isVip ? 'VIP' : 'Go VIP'}</span>
          </button>
          <AccountControl />
          <button
            type="button"
            className={`profile-trigger ${isVip ? 'is-vip' : ''}`}
            onClick={() => navigate('/profile')}
            aria-label="Open Player Profile"
            title="Open Player Profile"
          >
            <Avatar name={db.profile.username} accent={db.profile.accent} size={36} />
            <span className="profile-online" aria-hidden="true" />
          </button>
        </div>
      </div>
    </header>
  );
}

/** Compact bottom navigation for tablet / phone widths (desktop uses the sidebar). */
function BottomDock({ showConsole, actionCount }: { showConsole: boolean; actionCount: number }) {
  return (
    <nav className="bottom-dock" aria-label="Primary navigation">
      {NAV_ITEMS.map((item) => {
        const Icon = item.icon;
        return (
          <NavLink
            key={item.to}
            to={item.to}
            className={({ isActive }) => `dock-item ${isActive ? 'active' : ''}`}
            aria-label={item.label}
          >
            <span className={`dock-icon ${item.live ? 'has-live-dot' : ''}`}>
              <Icon size={19} strokeWidth={2} />
              {item.live && (
                <span className="nav-live-dot dock-live-dot" aria-hidden="true" />
              )}
              {item.to === '/matches' && actionCount > 0 && (
                <span className="dock-badge">{actionCount}</span>
              )}
            </span>
            <span className="dock-label">{item.dockLabel}</span>
          </NavLink>
        );
      })}
      {showConsole && (
        <NavLink
          to="/admin"
          className={({ isActive }) => `dock-item ${isActive ? 'active' : ''}`}
          aria-label="Staff Console"
        >
          <span className="dock-icon">
            <LayoutDashboard size={19} strokeWidth={2} />
          </span>
          <span className="dock-label">Console</span>
        </NavLink>
      )}
    </nav>
  );
}

function ToastStack() {
  const { toasts, dismissToast } = useApp();
  return (
    <div className="toast-stack" aria-live="polite" aria-atomic="false">
      {toasts.map((toast) => {
        const Icon = TOAST_ICONS[toast.tone] ?? Info;
        return (
          <div key={toast.id} className={`toast toast-${toast.tone}`} role="status">
            <span className="toast-icon">
              <Icon size={18} />
            </span>
            <span className="toast-message">{toast.message}</span>
            <button
              type="button"
              className="toast-close"
              onClick={() => dismissToast(toast.id)}
              aria-label="Dismiss notification"
            >
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function Layout() {
  const {
    db,
    geoAccess,
    viewRole,
    viewingAsPartnerId,
    setViewingAsPartnerId,
    actionCount,
  } = useApp();
  const { ready, signedIn, profile } = useBackend();
  const location = useLocation();
  const viewingPartner = viewingAsPartnerId ? findPlayer(viewingAsPartnerId) : undefined;
  const access = geoAccess('deposit');
  const showConsole = viewRole !== 'player' || (ready && signedIn && isActiveStaffProfile(profile));
  // Hard site-wide block (14 restricted states + VPN/proxy). Only the Owner keeps
  // access to /admin so a legally cleared state can be flipped ON with one click.
  const ownerAdminAccess = viewRole === 'owner' && location.pathname.startsWith('/admin');
  const siteBlocked = access.siteBlocked && !ownerAdminAccess;

  return (
    <div className="app-shell">
      <div className="ambient" aria-hidden="true">
        <span className="ambient-glow glow-cyan" />
        <span className="ambient-glow glow-violet" />
        <span className="ambient-grid" />
      </div>
      <ScrollToTop />
      {siteBlocked ? (
        <>
          <RegionRestrictedGate />
          <ToastStack />
          <DemoRoleSwitcher />
        </>
      ) : (
        <>
          <Sidebar showConsole={showConsole} actionCount={actionCount} />
          <div className="es-body">
            <TopBar />
            <main className="app-main">
              <GeoDemoBanner />
              {viewingPartner && (
                <div className="partner-view-bar" role="status">
                  <div className="partner-view-inner">
                    <span>
                      <Eye size={14} /> <strong>DEMO PARTNER VIEW</strong> — you are viewing as{' '}
                      <strong>@{viewingPartner.username}</strong> (invited duo teammate).
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setViewingAsPartnerId(null)}
                    >
                      Switch back to @{db.profile.username}
                    </button>
                  </div>
                </div>
              )}
              <Outlet />
              <SupabaseStatusBar />
              <footer className="app-footer" role="contentinfo">
                <p>{FOOTER_DISCLAIMER}</p>
              </footer>
            </main>
          </div>
          <BottomDock showConsole={showConsole} actionCount={actionCount} />
          <ToastStack />
          <PlayerMatchAlertsWatcher />
          <DepositModal />
          <WithdrawModal />
          <VipModal />
          {!location.pathname.startsWith('/receipt/') && <OnboardingGate />}
          <AuthModal />
          <DemoRoleSwitcher />
          <GeoNoticeModal />
        </>
      )}
    </div>
  );
}
