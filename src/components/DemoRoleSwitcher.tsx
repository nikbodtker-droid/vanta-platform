import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  BadgeCheck,
  Check,
  ChevronsUpDown,
  Sparkles,
  ClipboardList,
  Clock,
  Crown,
  Gamepad2,
  Headphones,
  MapPin,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  WifiOff,
  type LucideIcon,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { DEMO_ROLES, ROLE_META } from '../lib/rbac';
import { GEO_SIMULATION_OPTIONS, geoSimulationLabel } from '../lib/geolocation';
import { stateNameFor } from '../lib/stateCompliance';
import type { GeoSimulationMode, StaffRole } from '../types';

const ROLE_ICONS: Record<StaffRole, LucideIcon> = {
  player: Gamepad2,
  support: Headphones,
  hr: UserCheck,
  manager: ClipboardList,
  owner: Crown,
};

/** Sandbox-only floating pill to preview every RBAC role and state / VPN scenario instantly. */
export function DemoRoleSwitcher() {
  const {
    db,
    viewRole,
    setViewRole,
    toast,
    geoAccess,
    setGeoSimulation,
    simulateOpponentConfirm,
    simulateOpponentBracketConfirm,
    fastForwardMatchTimer,
    setTestLoginPersona,
  } = useApp();
  const navigate = useNavigate();
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  // Close the menu after route changes so it never sits over a new page.
  useEffect(() => {
    setOpen(false);
  }, [location.pathname]);

  const choose = (role: StaffRole) => {
    setViewRole(role);
    setOpen(false);
    toast(
      role === 'player'
        ? 'Player View: competitor account only.'
        : `${ROLE_META[role].label}: ${ROLE_META[role].title}.`,
      'info',
    );
    navigate(role === 'player' ? '/play' : '/admin');
  };

  const chooseGeo = (mode: GeoSimulationMode) => {
    setGeoSimulation(mode);
    setOpen(false);
  };

  const choosePersona = (persona: 'owner' | 'creator' | 'vip' | 'free') => {
    setTestLoginPersona(persona);
    setOpen(false);
    const labels = {
      owner: 'Owner (Super Admin)',
      creator: 'Content Creator Partner',
      vip: 'VIP Player',
      free: 'Regular Free Player',
    } as const;
    toast(`1-Click Test Login: ${labels[persona]}.`, 'info');
    navigate(persona === 'owner' ? '/admin' : '/refer');
  };

  // Sandbox quick action: when the current match room / bracket has a score the
  // user reported and the opponent has not responded, confirm it as the opponent
  // to test instant release, SR updates and instant bracket advancement.
  const matchRoute = location.pathname.match(/^\/matches\/([^/]+)$/);
  const tournamentRoute = location.pathname.match(/^\/tournaments\/([^/]+)$/);
  const pendingH2h = matchRoute
    ? db.matches.find(
        (match) =>
          match.id === matchRoute[1] &&
          match.status === 'awaiting_confirmation' &&
          match.reportSubmittedBy === 'me',
      )
    : undefined;
  const pendingBracketTournament = tournamentRoute
    ? db.tournaments.find((item) => item.id === tournamentRoute[1] && item.status === 'live')
    : undefined;
  const pendingBracket = pendingBracketTournament?.bracket.find(
    (match) =>
      match.status === 'awaiting_confirmation' &&
      ((match.playerAIsUser && match.reportedBy === 'A') || (match.playerBIsUser && match.reportedBy === 'B')),
  );
  const pendingOpponentConfirm = Boolean(pendingH2h || (pendingBracketTournament && pendingBracket));
  const liveUnplayedH2h = matchRoute
    ? db.matches.find(
        (match) =>
          match.id === matchRoute[1] &&
          match.status === 'in_progress' &&
          match.myScore === null &&
          match.oppScore === null &&
          match.reportSubmittedBy === null,
      )
    : undefined;

  const simulatePendingConfirm = () => {
    if (pendingH2h) {
      const result = simulateOpponentConfirm(pendingH2h.id);
      if (!result.ok) {
        toast('This score is no longer awaiting confirmation.', 'warn');
        return;
      }
    } else if (pendingBracketTournament && pendingBracket) {
      const result = simulateOpponentBracketConfirm(pendingBracketTournament.id, pendingBracket.id);
      if (!result.ok) {
        toast(result.error ?? 'This bracket score is no longer awaiting confirmation.', 'warn');
        return;
      }
    }
    setOpen(false);
  };

  const meta = ROLE_META[viewRole];
  const CurrentIcon = ROLE_ICONS[viewRole];
  const simulation = db.geolocation.simulation;
  const current = db.geolocation.current;
  const depositAccess = geoAccess('deposit');
  const geoStatus = !current
    ? { tone: 'idle', icon: MapPin, title: 'No geolocation check yet', text: 'Complete onboarding to run the login check.' }
    : current.vpnFlag
      ? {
          tone: 'vpn',
          icon: WifiOff,
          title: 'Region Restricted · VPN / proxy detected',
          text: 'The entire site is blocked behind the full-screen Region Restricted notice until the VPN or proxy is disabled.',
        }
      : depositAccess.siteBlocked
        ? {
            tone: 'restricted',
            icon: ShieldAlert,
            title: `${current.stateName ?? stateNameFor(current.detectedState)} · Region Restricted`,
            text: 'The entire site is blocked. The Owner can flip this state ON with one click in State Permissions.',
          }
        : depositAccess.allowed
          ? {
              tone: 'open',
              icon: ShieldCheck,
              title: `${current.stateName ?? stateNameFor(current.detectedState)} · full access`,
              text: 'Paid H2H, paid tournaments, free tournaments and deposits are open according to state permissions.',
            }
          : {
              tone: 'restricted',
              icon: ShieldAlert,
              title: `${current.stateName ?? stateNameFor(current.detectedState)} · Free ($0) only`,
              text: 'Paid H2H, paid tournaments and deposits are locked; free tournaments stay open.',
            };
  const StatusIcon = geoStatus.icon;
  const profileStateLabel = db.profile.stateCode ? ` (${db.profile.stateCode})` : '';

  return (
    <div className={`demo-switcher ${open ? 'open' : ''}`} ref={rootRef}>
      {open && (
        <div className="demo-menu" role="dialog" aria-label="Switch demo view role and geolocation">
          <div className="demo-menu-head">
            <span className="eyebrow">DEMO VIEW SWITCHER</span>
            <strong>Preview every permission level</strong>
          </div>
          <div role="listbox" aria-label="Switch demo view role">
            {DEMO_ROLES.map((role) => {
              const item = ROLE_META[role];
              const Icon = ROLE_ICONS[role];
              const active = role === viewRole;
              return (
                <button
                  key={role}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`demo-option ${active ? 'active' : ''}`}
                  onClick={() => choose(role)}
                  style={{ ['--role-accent' as string]: item.accent }}
                >
                  <span className="demo-option-icon">
                    <Icon size={17} />
                  </span>
                  <span className="demo-option-copy">
                    <strong>
                      {item.label}
                      <em>{item.short}</em>
                    </strong>
                    <span>{item.blurb}</span>
                  </span>
                  {active && <Check size={16} className="demo-option-check" />}
                </button>
              );
            })}
          </div>

          <div className="demo-geo demo-test-login">
            <div className="demo-geo-head">
              <span className="eyebrow">1-CLICK TEST LOGIN</span>
              <strong>Verify Owner + all three referral tiers</strong>
            </div>
            <div className="demo-login-grid">
              <button
                type="button"
                className="btn btn-ghost btn-sm demo-login-btn"
                onClick={() => choosePersona('owner')}
              >
                <Crown size={14} /> Owner
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm demo-login-btn"
                onClick={() => choosePersona('creator')}
              >
                <BadgeCheck size={14} /> Content Creator Partner
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm demo-login-btn"
                onClick={() => choosePersona('vip')}
              >
                <Sparkles size={14} /> VIP Player
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm demo-login-btn"
                onClick={() => choosePersona('free')}
              >
                <Gamepad2 size={14} /> Regular Free Player
              </button>
            </div>
            <p className="demo-geo-hint">
              Instant sandbox switch: Creator (instant 0x Available Cash + Complimentary VIP), VIP (instant Play
              Credits with play-through), Free (10/10 unlock gate + Play Credits).
            </p>
          </div>

          {(pendingOpponentConfirm || liveUnplayedH2h) && (
            <div className="demo-geo demo-sandbox-confirm">
              <div className="demo-geo-head">
                <span className="eyebrow">SANDBOX MATCH TOOL</span>
                <strong>{liveUnplayedH2h ? '2-hour timer & refund simulator' : 'Instant score confirmation'}</strong>
              </div>
              {liveUnplayedH2h && (
                <>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm demo-confirm-btn demo-fast-forward-btn"
                    onClick={() => {
                      const result = fastForwardMatchTimer(liveUnplayedH2h.id);
                      if (result.ok) setOpen(false);
                      else toast('This match already has a score or is no longer live.', 'warn');
                    }}
                  >
                    <Clock size={15} />
                    Fast-Forward 2-Hour Timer to 00:00
                  </button>
                  <p className="demo-geo-hint">
                    No score submitted — the countdown jumps to 00:00:00 and the match expires with an
                    automatic 100% full refund ($0 fee, no SR penalty) back to your original wallet buckets.
                  </p>
                </>
              )}
              {pendingOpponentConfirm && (
                <>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm demo-confirm-btn"
                    onClick={simulatePendingConfirm}
                  >
                    <ShieldCheck size={15} />
                    Simulate Opponent Confirms Score (Instant Release)
                  </button>
                  <p className="demo-geo-hint">
                    {pendingBracket && !pendingH2h
                      ? 'Opponent confirms your reported score: the timer cancels and the winner advances into the next bracket slot instantly with zero wait.'
                      : 'Opponent confirms your reported score: the timer cancels, funds release to Available Cash instantly, both Skill Ratings update and any VIP cashback is credited.'}
                  </p>
                </>
              )}
            </div>
          )}

          <div className="demo-geo">
            <div className="demo-geo-head">
              <span className="eyebrow">SIMULATE STATE / VPN</span>
              <strong>Geolocation &amp; anti-VPN tester</strong>
            </div>
            <label className="demo-geo-select">
              <MapPin size={15} />
              <span className="sr-only">Simulate State / VPN</span>
              <select
                aria-label="Simulate State / VPN"
                value={simulation}
                onChange={(event) => chooseGeo(event.target.value as GeoSimulationMode)}
              >
                {GEO_SIMULATION_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                    {option.value === 'auto' ? profileStateLabel : ''}
                  </option>
                ))}
              </select>
              <ChevronsUpDown size={14} className="demo-geo-caret" />
            </label>
            <div className={`demo-geo-status ${geoStatus.tone}`} role="status">
              <StatusIcon size={14} />
              <div>
                <strong>{geoStatus.title}</strong>
                <span>{geoStatus.text}</span>
              </div>
            </div>
            <p className="demo-geo-hint">
              {GEO_SIMULATION_OPTIONS.find((option) => option.value === simulation)?.detail ??
                geoSimulationLabel(simulation)}
            </p>
          </div>

          <span className="demo-menu-foot">Sandbox mode · data stays on this device</span>
        </div>
      )}
      <button
        type="button"
        className="demo-pill"
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Demo View Switcher — current view: ${meta.label}. Open to switch roles or simulate a state / VPN.`}
      >
        <span className="demo-pill-tag">DEMO VIEW</span>
        <span className="demo-pill-role" style={{ color: meta.accent }}>
          <CurrentIcon size={15} />
          {meta.label}
        </span>
        {current && (
          <span
            className={`demo-pill-geo ${current.vpnFlag ? 'vpn' : depositAccess.allowed ? 'open' : 'restricted'}`}
            title={
              current.vpnFlag
                ? 'VPN / proxy detected — full site blocked'
                : depositAccess.siteBlocked
                  ? `${current.stateName ?? stateNameFor(current.detectedState)} · Region Restricted — full site blocked`
                  : `${current.stateName ?? stateNameFor(current.detectedState)} · ${
                      depositAccess.allowed ? 'full access' : 'Free ($0) only'
                    }`
            }
          >
            {current.vpnFlag ? <WifiOff size={12} /> : <MapPin size={12} />}
            {current.vpnFlag ? 'VPN' : current.detectedState ?? '—'}
          </span>
        )}
        <ChevronsUpDown size={14} className="demo-pill-caret" />
      </button>
    </div>
  );
}
