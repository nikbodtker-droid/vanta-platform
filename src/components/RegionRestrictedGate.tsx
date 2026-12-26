import { useNavigate } from 'react-router-dom';
import { Landmark, MapPin, RefreshCw, WifiOff } from 'lucide-react';
import { useApp } from '../context/AppContext';
import {
  REGION_RESTRICTED_TITLE,
  VPN_BLOCK_MESSAGE,
  stateBlockedMessage,
  stateNameFor,
} from '../lib/stateCompliance';
import { Logo } from './Logo';
import { isLiveGeoActive } from '../lib/liveGeo';

/**
 * Full-screen hard block shown when the detected state has every mode OFF
 * (the 14 restricted states by default) or a VPN / proxy is detected.
 * Blocks registration, lobbies, deposits and free or paid matches/tournaments.
 */
export function RegionRestrictedGate({
  override = null,
  showOwnerAction = true,
  onRetry,
}: {
  /** Render the block for a state selected during onboarding before a geolocation check exists. */
  override?: { name: string; code?: string | null } | null;
  showOwnerAction?: boolean;
  onRetry?: () => void;
} = {}) {
  const { db, geoAccess, setViewRole, setGeoSimulation, verifyWithDeviceGps, toast } = useApp();
  const navigate = useNavigate();
  const access = geoAccess('deposit');
  const current = db.geolocation.current;
  const isVpn = !override && access.reason === 'vpn';
  const stateCode = override ? override.code ?? null : access.stateCode;
  const placeName = override
    ? override.name
    : access.stateName || (stateCode ? stateNameFor(stateCode) : 'your state');
  const message = override
    ? stateBlockedMessage(override.name)
    : isVpn
      ? VPN_BLOCK_MESSAGE
      : access.message || stateBlockedMessage(placeName);

  const openStatePermissions = () => {
    setViewRole('owner');
    toast('Switched to Owner — flip the state Site Access switch ON when legally cleared.', 'info');
    navigate('/admin?tab=settings&sub=states');
  };

  // Re-run the location check: in the sandbox this re-detects a clean Auto IP after the VPN
  // is disabled (or re-checks the saved profile state); a real deployment calls geo-check.
  const retryLocationCheck = () => {
    if (onRetry) {
      onRetry();
      return;
    }
    if (isLiveGeoActive()) {
      void verifyWithDeviceGps();
      return;
    }
    setGeoSimulation('auto');
  };

  return (
    <section
      className="region-gate"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="region-gate-title"
      aria-describedby="region-gate-message"
    >
      <span className="region-gate-glow glow-a" aria-hidden="true" />
      <span className="region-gate-glow glow-b" aria-hidden="true" />
      <div className="region-gate-card">
        <div className="region-gate-top">
          <Logo asLink={false} />
          <span className="region-gate-eyebrow">
            <span className="live-dot" /> {REGION_RESTRICTED_TITLE.toUpperCase()} // ACCESS BLOCKED
          </span>
        </div>

        <span className={`region-gate-icon ${isVpn ? 'vpn' : 'state'}`}>
          {isVpn ? <WifiOff size={30} /> : <MapPin size={30} />}
        </span>

        <h1 id="region-gate-title">{REGION_RESTRICTED_TITLE}</h1>
        <p id="region-gate-message" className="region-gate-message">
          {message}
        </p>

        {!isVpn && (
          <div className="region-gate-location">
            <span>DETECTED LOCATION</span>
            <strong>
              {placeName}
              {stateCode ? ` (${stateCode})` : ''}
            </strong>
          </div>
        )}

        <ul className="region-gate-points">
          <li>
            Registration, browsing lobbies, deposits, free tournaments and paid matches/tournaments are
            all blocked {isVpn ? 'while a VPN or proxy is detected' : `in ${placeName}`}.
          </li>
          {isVpn ? (
            <li>
              Turn off your VPN or proxy, then retry. Your location is re-checked automatically before
              the arena unlocks.
            </li>
          ) : (
            <li>
              The Owner can flip this state <strong>ON</strong> with one click in /admin → Owner
              Settings → State Permissions. Access unlocks automatically once the state is enabled.
            </li>
          )}
        </ul>

        <div className="region-gate-actions">
          {isVpn ? (
            <button type="button" className="btn btn-primary" onClick={retryLocationCheck}>
              <RefreshCw size={15} /> Retry after disabling VPN
            </button>
          ) : showOwnerAction ? (
            <button type="button" className="btn btn-primary" onClick={openStatePermissions}>
              <Landmark size={15} /> Owner: Open State Permissions
            </button>
          ) : null}
          <button type="button" className="btn btn-ghost" onClick={retryLocationCheck}>
            <RefreshCw size={15} />{' '}
            {override ? 'Change state of residence' : 'Re-run location check'}
          </button>
        </div>

        <div className="region-gate-foot">
          <span>VANTA Skill Arena · Skill-based contests only · 18+</span>
          <span>
            {!override && current?.vpnFlag
              ? 'VPN / PROXY DETECTED'
              : stateCode
                ? `DETECTED: ${placeName.toUpperCase()} (${stateCode})`
                : 'LOCATION CHECK'}
          </span>
        </div>
      </div>
    </section>
  );
}
