import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Crosshair, ShieldAlert, Trophy, WifiOff } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { stateNameFor } from '../lib/stateCompliance';
import { Modal, ModalClose } from './ui';

/**
 * Blocking modal for paid actions rejected by geolocation enforcement:
 *  - vpn: "VPN or Proxy Detected — Please disable your VPN to verify your U.S. state eligibility for cash play."
 *  - state: the state's paid mode (or all paid modes) is locked by Owner permissions.
 *  - unverified / gps_mismatch: offers the HTML5 device GPS cross-check.
 */
export function GeoNoticeModal() {
  const { ui, closeGeoNotice, verifyWithDeviceGps, geoAccess } = useApp();
  const freeOpen = geoAccess('free_tournament').allowed;
  const [verifying, setVerifying] = useState(false);
  const notice = ui.geoNotice;
  const isVpn = notice?.reason === 'vpn';
  const isAccuracy = notice?.reason === 'accuracy';
  const isDenied = notice?.reason === 'denied';
  const canVerify =
    notice?.reason === 'unverified' ||
    notice?.reason === 'gps_mismatch' ||
    notice?.reason === 'accuracy' ||
    notice?.reason === 'vpn' ||
    notice?.reason === 'denied';
  const Icon = isVpn ? WifiOff : notice?.reason === 'gps_mismatch' || isAccuracy ? Crosshair : ShieldAlert;

  const handleVerify = async () => {
    if (verifying) return;
    setVerifying(true);
    try {
      await verifyWithDeviceGps();
    } finally {
      setVerifying(false);
    }
  };

  return (
    <Modal
      open={Boolean(notice)}
      onClose={closeGeoNotice}
      size="md"
      labelledBy="geo-notice-title"
      className="geo-notice-modal"
    >
      {notice && (
        <>
          <div className="modal-head">
            <div>
              <span className="eyebrow">
                {'GEO / VPN COMPLIANCE HOLD // '}
                {isVpn
                  ? 'ANTI-VPN PROTECTION · PAID PLAY BLOCKED'
                  : isAccuracy
                    ? 'PRECISE LOCATION REQUIRED'
                    : isDenied
                      ? 'BROWSER LOCATION PERMISSION · BLOCKED'
                      : notice.reason === 'state'
                        ? 'STATE COMPLIANCE · MODE LOCKED'
                        : 'GEOLOCATION CHECK · VERIFICATION REQUIRED'}
              </span>
              <h2 id="geo-notice-title">
                {isVpn
                  ? 'VPN or Proxy Detected'
                  : isAccuracy
                    ? 'Low GPS Accuracy'
                    : isDenied
                      ? 'Location Permission Required'
                      : notice.reason === 'state'
                        ? 'Not available in your state'
                        : notice.title}
              </h2>
            </div>
            <ModalClose onClose={closeGeoNotice} />
          </div>

          <div className="modal-body geo-notice-body">
            <div className={`geo-notice-hero ${notice.reason}`}>
              <span className="geo-notice-icon">
                <Icon size={24} />
              </span>
              <div>
                <span className="eyebrow">
                  {isVpn
                    ? 'VPN / PROXY / DATACENTER IP'
                    : isAccuracy
                      ? 'ACCURACY ABOVE 5,000 METERS'
                      : isDenied
                        ? 'LOCATION PERMISSION DENIED'
                        : notice.reason === 'state'
                          ? 'PER-STATE MODE PERMISSION'
                          : 'LOCATION NOT CONFIRMED'}
                </span>
                <p className="geo-notice-message">{notice.message}</p>
              </div>
            </div>

            <ul className="geo-notice-points">
              {isVpn ? (
                <>
                  <li>
                    VPN/Proxy Detected: a VPN, proxy, datacenter IP, or a GPS/timezone mismatch
                    was flagged. The transaction fails closed and was not processed.
                  </li>
                  <li>
                    Turn off your VPN or proxy, check that your browser timezone matches your
                    physical location, then re-run the location check.
                  </li>
                  <li>
                    Real-money deposits, paid matches, paid tournaments, and withdrawals stay locked
                    until the live check passes.{' '}
                    {freeOpen
                      ? 'Free ($0) tournaments and Play-Credit practice stay available.'
                      : 'Free ($0) tournaments are currently switched off for your state.'}
                  </li>
                </>
              ) : isAccuracy ? (
                <>
                  <li>
                    Your device reported a location accuracy worse than 5,000 meters (for example,
                    a Wi-Fi or cell-tower guess). Inaccurate locations are rejected.
                  </li>
                  <li>
                    Turn on precise location (GPS) in your device and browser settings, move near a
                    window or outdoors, turn off any VPN or location spoofer, then try again.
                  </li>
                  <li>
                    Raw coordinates are processed in memory only and are never stored.{' '}
                    {freeOpen
                      ? 'Free ($0) tournaments and Play-Credit practice stay available.'
                      : 'Free ($0) tournaments are currently switched off for your state.'}
                  </li>
                </>
              ) : isDenied ? (
                <>
                  <li>
                    Browser location permission is required for real-money deposits, paid H2H
                    matches, paid tournament entries, and withdrawals.
                  </li>
                  <li>
                    Click the lock or site-controls icon in your browser&apos;s address bar → Site
                    settings / Permissions → Location → Allow, then reload and verify again.
                  </li>
                  <li>
                    {freeOpen
                      ? 'Free ($0) Tournaments remain available in your state.'
                      : 'Free ($0) Tournaments are currently switched off for your state.'}
                  </li>
                </>
              ) : notice.reason === 'state' ? (
                <>
                  <li>
                    Detected state:{' '}
                    <strong>{notice.stateCode ? stateNameFor(notice.stateCode) : 'Not verified'}</strong>
                    {notice.stateCode ? ` (${notice.stateCode})` : ''}.
                  </li>
                  <li>
                    Paid deposits and paid entries are locked when that mode is OFF for your state.{' '}
                    {freeOpen
                      ? 'Free ($0) tournaments stay open in your state.'
                      : 'Free ($0) tournaments are also switched off for your state.'}
                  </li>
                  <li>
                    The Owner can change any state at any time in /admin → Platform Settings → State
                    Permissions.
                  </li>
                </>
              ) : (
                <>
                  <li>
                    Approve the location consent notice to run a one-time in-house check of your device
                    location, browser timezone and network region header.
                  </li>
                  <li>
                    Raw coordinates and IP addresses are processed in memory only and never stored. Paid
                    actions stay locked until your U.S. state eligibility is verified.
                  </li>
                </>
              )}
            </ul>

            <div className="modal-foot geo-notice-foot">
              <button type="button" className="btn btn-ghost" onClick={closeGeoNotice}>
                Close
              </button>
              {notice.reason === 'state' || isDenied ? (
                <Link to="/tournaments" className="btn btn-primary" onClick={closeGeoNotice}>
                  <Trophy size={15} /> {freeOpen ? 'Browse Free Tournaments' : 'View Tournaments'}
                </Link>
              ) : canVerify ? (
                <button type="button" className="btn btn-primary" disabled={verifying} onClick={handleVerify}>
                  <Crosshair size={15} /> {verifying ? 'Verifying location…' : 'Verify My State Eligibility'}
                </button>
              ) : (
                <button type="button" className="btn btn-primary" onClick={closeGeoNotice}>
                  I Understand
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </Modal>
  );
}
