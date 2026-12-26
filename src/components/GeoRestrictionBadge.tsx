import { Link } from 'react-router-dom';
import { ArrowUpRight, MapPin, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useApp } from '../context/AppContext';
import {
  REGION_RESTRICTED_TITLE,
  STATE_RESTRICTED_BADGE,
  VPN_BLOCK_MESSAGE,
  stateAllowsPaidPlay,
  stateBlockedMessage,
  stateNameFor,
  statePermissionFor,
} from '../lib/stateCompliance';
import {
  getLiveGeoSnapshot,
  isLiveGeoActive,
  liveReceiptBadge,
  liveReceiptModes,
} from '../lib/liveGeo';

/**
 * Clean compliance badge for player pages when a custom state configuration restricts
 * only some modes:
 *  - Free-only state (paid modes OFF, Free ON): exact "Free ($0) Tournaments Available in Your State — Paid Cash Play Currently Restricted."
 *  - Custom partial restriction: shows the specific mode lock message.
 * VPN / Region Restricted states are hard-blocked by the full-screen RegionRestrictedGate,
 * so those branches below are defensive only.
 */
export function GeoRestrictionBadge({
  showFreeLink = true,
  className = '',
}: {
  showFreeLink?: boolean;
  className?: string;
}) {
  const { db, geoAccess } = useApp();
  const live = isLiveGeoActive();
  const current = db.geolocation.current;
  if (!live && !current) return null;
  const access = geoAccess('deposit');

  if (live) {
    const receipt = getLiveGeoSnapshot().receipt;
    const badge = liveReceiptBadge(receipt);
    if (!badge && access.reason === 'unverified') return null;
    if (access.reason === 'vpn' || access.siteBlocked) {
      return (
        <div className={`geo-badge vpn ${className}`} role="status">
          <span className="geo-badge-icon">
            <ShieldAlert size={17} />
          </span>
          <div className="geo-badge-copy">
            <strong>{REGION_RESTRICTED_TITLE}</strong>
            <span>{access.message || stateBlockedMessage(access.stateName ?? 'your state')}</span>
          </div>
        </div>
      );
    }
    if (badge) {
      const modes = liveReceiptModes(receipt);
      const paidOpen = modes.paid_h2h_matches || modes.dynamic_pot_paid_tournaments || modes.guaranteed_fixed_prize_tournaments;
      const freeOnly = !paidOpen && modes.free_tournaments;
      const place = receipt ? stateNameFor(receipt.detected_state) || receipt.detected_state : 'your state';
      return (
        <div className={`geo-badge ${freeOnly ? 'restricted' : 'verified'} ${className}`} role="status">
          <span className="geo-badge-icon">
            {freeOnly ? <MapPin size={17} /> : <ShieldCheck size={17} />}
          </span>
          <div className="geo-badge-copy">
            <strong>{badge}</strong>
            <span>
              {freeOnly
                ? `${place} · Paid H2H, paid tournaments and paid deposits are locked; Free ($0) tournaments stay open.`
                : `${place} · Paid H2H, paid tournaments, deposits and free tournaments are open in your state.`}
            </span>
          </div>
          {showFreeLink && freeOnly && (
            <Link to="/tournaments" className="geo-badge-link">
              Play free events <ArrowUpRight size={13} />
            </Link>
          )}
        </div>
      );
    }
    return null;
  }

  const perm = statePermissionFor(db.stateCompliance, access.stateCode);
  const freeOpen = Boolean(perm.freeTournaments);
  const paidOpen = stateAllowsPaidPlay(perm);

  if (access.reason === 'vpn' || access.siteBlocked) {
    return (
      <div className={`geo-badge vpn ${className}`} role="status">
        <span className="geo-badge-icon">
          <ShieldAlert size={17} />
        </span>
        <div className="geo-badge-copy">
          <strong>{REGION_RESTRICTED_TITLE}</strong>
          <span>
            {access.reason === 'vpn'
              ? VPN_BLOCK_MESSAGE
              : stateBlockedMessage(access.stateName ?? 'your state')}
          </span>
        </div>
      </div>
    );
  }

  if (access.allowed && current) {
    return (
      <div className={`geo-badge verified ${className}`} role="status">
        <span className="geo-badge-icon">
          <ShieldCheck size={17} />
        </span>
        <div className="geo-badge-copy">
          <strong>Verified Eligible ({access.stateCode ?? current.detectedState ?? 'US'})</strong>
          <span>
            {access.stateName ?? current.stateName ?? 'Your state'} · Paid H2H, paid tournaments, deposits and free
            tournaments are open in your state.
          </span>
        </div>
      </div>
    );
  }

  if (access.reason === 'state') {
    const freeOnly = !paidOpen && freeOpen;
    return (
      <div className={`geo-badge restricted ${className}`} role="status">
        <span className="geo-badge-icon">
          <MapPin size={17} />
        </span>
        <div className="geo-badge-copy">
          <strong>{freeOnly ? STATE_RESTRICTED_BADGE : access.message}</strong>
          <span>
            {freeOnly
              ? `${access.stateName ?? 'Your state'} · Paid H2H, paid tournaments and paid deposits are locked; Free ($0) tournaments stay open.`
              : `${access.stateName ?? 'Your state'} · Some modes are switched off by the Owner in State Permissions.`}
          </span>
        </div>
        {showFreeLink && freeOpen && (
          <Link to="/tournaments" className="geo-badge-link">
            {freeOnly ? 'Play free events' : 'Free tournaments'}{' '}
            <ArrowUpRight size={13} />
          </Link>
        )}
      </div>
    );
  }

  return null;
}
