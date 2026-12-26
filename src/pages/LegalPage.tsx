import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, MapPin, ShieldCheck } from 'lucide-react';

/** Lightweight Privacy Policy / Terms pages linked from the geo consent modal. */
function LegalShell({ title, eyebrow, children }: { title: string; eyebrow: string; children: ReactNode }) {
  return (
    <div className="page legal-page">
      <div className="container legal-container">
        <Link to="/play" className="btn btn-ghost btn-sm legal-back">
          <ArrowLeft size={14} /> Back to the arena
        </Link>
        <header className="legal-head">
          <span className="eyebrow">
            <ShieldCheck size={13} /> {eyebrow}
          </span>
          <h1>{title}</h1>
          <p className="legal-updated">Last updated: December 23, 2026</p>
        </header>
        <div className="legal-body glass-panel">{children}</div>
      </div>
    </div>
  );
}

export function PrivacyPolicyPage() {
  return (
    <LegalShell title="Privacy Policy" eyebrow="VANTA SKILL ARENA // PRIVACY">
      <section>
        <h2>
          <MapPin size={16} /> Location &amp; State Eligibility Data
        </h2>
        <p>
          Before you enter paid skill-based competitions, deposit funds, or request a withdrawal, we must
          confirm that you are physically located in an eligible U.S. jurisdiction. When you consent
          through the “Verify Your State Eligibility” notice, we process the following one-time
          signals in temporary server memory (RAM) to determine your state:
        </p>
        <ul>
          <li>Your approximate device latitude and longitude (GPS / Wi-Fi) and its accuracy radius.</li>
          <li>Your browser&apos;s IANA timezone setting (for example, America/Chicago).</li>
          <li>General country / region routing headers supplied by our hosting network.</li>
        </ul>
        <h3>Zero-Storage Guarantee</h3>
        <p>
          Raw GPS coordinates, raw IP addresses, street-level locations and precise accuracy values
          are <strong>never</strong> written to our database, logs or analytics, and are discarded
          immediately after the eligibility decision. We do not sell or share location data with
          third parties or advertisers.
        </p>
        <h3>What We Keep</h3>
        <p>
          We store only a non-PII, cryptographically signed eligibility receipt showing your
          two-letter state code (or OUTSIDE_US / UNKNOWN), whether site access is enabled, which play
          modes are permitted, the check method (<code>in_house_gps_tz_header</code>), consent
          version (<code>v1.0</code>) and timestamps. The receipt expires after 24 hours. Each
          eligibility check and related financial approval is recorded in an append-only compliance
          audit log that contains no raw coordinates or IP addresses.
        </p>
        <h3>Your Choices</h3>
        <p>
          Sharing your location is voluntary. Declining or revoking browser location permission does
          not prevent you from browsing Free ($0) Tournaments, but a valid eligibility receipt is
          still required to enter any event so we can enforce your state&apos;s live free-play setting.
          Paid competitions, cash deposits and withdrawals remain unavailable without a valid receipt.
          You can update browser location permissions at any time.
        </p>
        <h3>Contact</h3>
        <p>
          Questions about this policy or your compliance records can be sent to{' '}
          <a href="mailto:support@vantaskillarena.com">support@vantaskillarena.com</a>.
        </p>
      </section>
    </LegalShell>
  );
}

export function TermsOfServicePage() {
  return (
    <LegalShell title="Terms of Service" eyebrow="VANTA SKILL ARENA // TERMS">
      <section>
        <h2>1. Eligibility &amp; State Rules</h2>
        <p>
          VANTA Skill Arena hosts skill-based competitions for players aged 18 or older. Paid entry
          competitions, cash deposits and withdrawals are available only when you are physically
          located in a U.S. state where the platform&apos;s State Access &amp; Mode Permissions
          settings permit the relevant mode. Free ($0) Tournaments may remain available in states
          where paid cash play is restricted.
        </p>
        <h2>2. Location &amp; Timezone Verification</h2>
        <p>
          To comply with state law you must complete a one-time state eligibility verification before
          paid actions. You agree to provide accurate device location and to disable any VPN, proxy
          or timezone spoofing tool. We cross-check your device GPS location against your browser
          timezone and hosting-network region signals. We may require a fresh check when your
          24-hour receipt expires or when state permissions change.
        </p>
        <h2>3. Deposits, Entries &amp; Withdrawals</h2>
        <p>
          Every deposit, paid head-to-head entry, tournament entry and withdrawal request is checked
          against your active eligibility receipt and the live state permission switches. Approved
          actions are recorded in our append-only compliance audit log. Entries lock funds in escrow
          and are refunded only under the published match and tournament rules.
        </p>
        <h2>4. Fair Play &amp; Enforcement</h2>
        <p>
          Cheating, collusion, account sharing, multi-accounting, location spoofing or circumventing
          a state restriction is prohibited and may result in forfeiture, suspension or a permanent
          ban. Staff may review compliance records for investigations, payment processor audits and
          regulatory requests.
        </p>
        <h2>5. Privacy</h2>
        <p>
          Our handling of location data is described in the{' '}
          <Link to="/privacy">Privacy Policy</Link>. Raw coordinates and IP addresses are processed
          only in memory and are never stored.
        </p>
        <h2>6. Changes</h2>
        <p>
          We may update these terms and state availability as laws or platform policies change.
          Continued use of paid features after an update constitutes acceptance of the revised
          terms.
        </p>
      </section>
    </LegalShell>
  );
}
