import { Link } from 'react-router-dom';
import { Modal } from './ui';

/**
 * Mandatory CCPA/CPRA-style Location & Eligibility Verification Consent modal.
 * It opens before navigator.geolocation is called or any timezone/header value
 * is read, and the consent checkbox is always unchecked by default.
 */
export function GeoConsentModal({
  open,
  checked,
  onCheckedChange,
  onAgree,
  onDecline,
  verifying,
  error,
  gpsErrorKind,
}: {
  open: boolean;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  onAgree: () => void;
  onDecline: () => void;
  verifying: boolean;
  error: string | null;
  gpsErrorKind?: 'unsupported' | 'insecure' | 'denied' | 'unavailable' | 'timeout' | null;
}) {
  const permissionBlocked = gpsErrorKind === 'denied';
  return (
    <Modal
      open={open}
      onClose={onDecline}
      size="lg"
      dismissible={false}
      labelledBy="geo-consent-title"
      className="geo-consent-modal"
    >
      <div className="modal-head geo-consent-head">
        <div>
          <span className="eyebrow">LOCATION &amp; ELIGIBILITY VERIFICATION CONSENT</span>
          <h2 id="geo-consent-title">Verify Your State Eligibility</h2>
        </div>
      </div>
      <div className="modal-body geo-consent-body">
        <p className="geo-consent-intro">
          Before entering paid skill-based competitions or depositing funds, we must confirm that you
          are physically located in an eligible jurisdiction.
        </p>

        <section className="geo-consent-section">
          <h3>What You Are Sharing</h3>
          <ul>
            <li>
              <strong>One-Time Device Location (GPS/Wi-Fi):</strong> Your approximate latitude and
              longitude coordinates to determine your U.S. state.
            </li>
            <li>
              <strong>Device Timezone Setting:</strong> Your browser&apos;s standard timezone (e.g.,
              America/Chicago) to prevent location spoofing.
            </li>
            <li>
              <strong>Network Region Header:</strong> Your general state/country routing header
              provided automatically by our hosting network.
            </li>
          </ul>
        </section>

        <section className="geo-consent-section">
          <h3>How Your Data Is Protected (Zero-Storage Guarantee)</h3>
          <ul>
            <li>
              <strong>Processed in Memory Only:</strong> Your exact GPS coordinates and IP address are
              checked instantaneously in temporary memory (RAM) and immediately discarded.
            </li>
            <li>
              <strong>Never Stored, Sold, or Shared:</strong> We do <strong>not</strong> save your
              exact location history, street address, or IP address to our database, and we{' '}
              <strong>never</strong> sell or share your location data with third parties or
              advertisers.
            </li>
            <li>
              <strong>What We Keep:</strong> We only save a pass/fail state eligibility receipt (e.g.,{' '}
              &quot;Eligible — AL&quot;) and timestamp — never your coordinates or IP address. For every
              real-money deposit, paid H2H match, paid tournament entry, and withdrawal, we run a
              fresh location check right before the transaction.
            </li>
          </ul>
        </section>

        <section className="geo-consent-section">
          <h3>Your Choice &amp; Right to Decline</h3>
          <p>
            Sharing your location is voluntary. If you decline or revoke browser location permissions
            at any time, you can still play in <strong>Free ($0) Tournaments</strong> (where permitted
            by state settings), though paid entry competitions and cash deposits will remain
            unavailable.
          </p>
        </section>

        <label className="geo-consent-check">
          <input
            type="checkbox"
            checked={checked}
            onChange={(event) => onCheckedChange(event.target.checked)}
            disabled={verifying}
          />
          <span>
            I have read this notice and explicitly agree to share my one-time device location,
            timezone, and network region header to verify my state eligibility for paid skill-based
            competitions, as described in the{' '}
            <Link to="/privacy" target="_blank" rel="noopener noreferrer">
              Privacy Policy
            </Link>{' '}
            and{' '}
            <Link to="/terms" target="_blank" rel="noopener noreferrer">
              Terms of Service
            </Link>
            .
          </span>
        </label>

        {error && (
          <div className="form-error geo-consent-error" role="alert">
            <strong>
              {permissionBlocked
                ? 'Browser location permission is blocked.'
                : gpsErrorKind === 'timeout' || gpsErrorKind === 'unavailable'
                  ? 'Precise location could not be read.'
                  : 'Location check did not pass.'}
            </strong>
            <p>{error}</p>
            {permissionBlocked && (
              <div className="geo-consent-reenable">
                <span>How to re-enable location in your browser:</span>
                <ol>
                  <li>Click the lock or site-controls icon in your browser&apos;s address bar.</li>
                  <li>Open Site settings (or Permissions) and set Location to Allow.</li>
                  <li>Reload this page, then click Verify Location again.</li>
                  <li>
                    On iPhone/iPad: Settings → Privacy &amp; Security → Location Services → your
                    browser → While Using the App.
                  </li>
                </ol>
              </div>
            )}
            {(gpsErrorKind === 'timeout' || gpsErrorKind === 'unavailable') && (
              <div className="geo-consent-reenable">
                <span>To get a precise location:</span>
                <ol>
                  <li>Turn on precise/GPS location in your device settings.</li>
                  <li>Move near a window or outdoors, and turn off any VPN or location spoofer.</li>
                  <li>Click Verify Location again.</li>
                </ol>
              </div>
            )}
          </div>
        )}

        <div className="modal-foot geo-consent-foot">
          <button type="button" className="btn btn-ghost" onClick={onDecline} disabled={verifying}>
            Decline — Continue to Free ($0) Tournaments
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={onAgree}
            disabled={!checked || verifying}
          >
            {verifying ? 'Verifying Location…' : 'Verify Location'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
