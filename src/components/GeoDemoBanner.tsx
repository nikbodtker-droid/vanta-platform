import { useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';
import { FlaskConical, X } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import {
  GEO_DEMO_SCENARIO_META,
  getGeoDemoConfig,
  isActiveGeoDemoStaff,
  setGeoDemoEnabled,
  subscribeGeoDemo,
} from '../lib/geoDemo';

/**
 * Slim banner shown on real app screens while an active Owner/Manager has Geo &
 * VPN Demo Mode enabled. Simulated demo checks only apply to that staff account;
 * regular players never see this banner and always run live checks.
 */
export function GeoDemoBanner() {
  const backend = useBackend();
  const { toast } = useApp();
  const config = useSyncExternalStore(subscribeGeoDemo, getGeoDemoConfig, getGeoDemoConfig);
  const demoStaff = backend.ready && backend.signedIn && isActiveGeoDemoStaff(backend.profile);
  if (!demoStaff || !config.enabled) return null;
  const meta = GEO_DEMO_SCENARIO_META[config.scenario];

  return (
    <div className="geo-demo-banner" role="status" data-testid="geo-demo-banner">
      <div className="geo-demo-banner-inner">
        <span className="geo-demo-banner-icon" aria-hidden="true">
          <FlaskConical size={16} />
        </span>
        <div className="geo-demo-banner-copy">
          <strong>GEO DEMO MODE ON · {meta.shortLabel.toUpperCase()}</strong>
          <span>
            Deposit, paid H2H, paid tournament and withdrawal screens run this simulated geo-check for your
            Owner/Admin account. Regular players always use live checks.
          </span>
        </div>
        <div className="geo-demo-banner-actions">
          <Link to="/admin?tab=geo-demo" className="btn btn-ghost btn-sm">
            Demo Panel
          </Link>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            data-testid="geo-demo-banner-off"
            onClick={() => {
              setGeoDemoEnabled(false);
              toast(
                'Geo & VPN Demo Mode turned off. Real actions now use live consent + native GPS checks.',
                'info',
              );
            }}
          >
            <X size={13} /> Turn Off Demo Mode
          </button>
        </div>
      </div>
    </div>
  );
}
