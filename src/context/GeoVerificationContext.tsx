import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useApp } from './AppContext';
import { useBackend } from './BackendContext';
import {
  fetchActiveGeoReceipt,
  fetchProfileStateCode,
  fetchStateAccessPermissions,
  saveProfileStateCode,
  subscribeStatePermissions,
  verifyLocationWithEdge,
  type BackendProfile,
  type GeoEdgeResult,
} from '../lib/backend';
import {
  actionTypeForRequest,
  geoKindForActionType,
  getLiveGeoSnapshot,
  liveAccessFor,
  liveReceiptBadge,
  liveReceiptModes,
  outcomeFromLiveAccess,
  publishGeoDiagnostic,
  publishLiveGeoActive,
  publishLiveGeoProfileState,
  publishLiveGeoReceipt,
  publishLiveGeoRows,
  receiptIsActive,
  registerGeoVerifyHandler,
  registerLiveRowsRefresher,
  type GeoVerifyOutcome,
  type GeoVerifyRequest,
  type LiveGeoReceipt,
} from '../lib/liveGeo';
import {
  GEO_DEMO_CHECK_METHOD,
  GEO_DEMO_SCENARIO_META,
  getGeoDemoConfig,
  isActiveGeoDemoStaff,
  subscribeGeoDemo,
  type GeoDemoScenario,
} from '../lib/geoDemo';
import {
  GPS_DENIED_MESSAGE,
  GPS_TIMEOUT_MESSAGE,
  requestDeviceGps,
  type DeviceGpsErrorKind,
  type GeoBlockReason,
  type PaidAccessKind,
} from '../lib/geolocation';
import { stateNameFor } from '../lib/stateCompliance';
import { GeoConsentModal } from '../components/GeoConsentModal';

interface PendingRequest {
  req: GeoVerifyRequest;
  resolve: (outcome: GeoVerifyOutcome) => void;
}

interface GeoNoticeLike {
  reason: GeoBlockReason;
  title: string;
  message: string;
  stateCode: string | null;
}

function accessKindFor(req: GeoVerifyRequest): PaidAccessKind {
  if (req.kind === 'withdrawal') return 'withdrawal';
  if (req.kind === 'deposit' || !req.kind || req.kind === 'login') return 'deposit';
  return req.kind;
}

function mapEdgeResult(res: GeoEdgeResult, actionType: string): GeoVerifyOutcome {
  return {
    allowed: res.allowed,
    approved: res.approved,
    state: res.state,
    state_name: res.state_name,
    detected_state: res.detected_state,
    site_access: res.site_access,
    site_blocked: res.site_blocked,
    modes: res.modes,
    message: res.message,
    reason: res.reason,
    title: res.title,
    mode: res.mode,
    receipt_id: res.receipt_id,
    geo_receipt_id: res.geo_receipt_id,
    receipt_state: res.receipt_state,
    expires_at: res.expires_at,
    status_badge: res.status_badge,
    action_type: res.action_type ?? actionType,
    vpn_detected: res.vpn_detected,
    status: res.status,
    block_reason: res.block_reason,
    compliance_log: res.compliance_log,
    raw_coordinates_stored: res.raw_coordinates_stored,
    timezone_ok: res.timezone_ok,
    region_ok: res.region_ok,
    country_ok: res.country_ok,
    demo_mode: res.demo_mode,
    demo_scenario: res.demo_scenario,
  };
}

function noticeFromOutcome(outcome: GeoVerifyOutcome): GeoNoticeLike {
  const reason: GeoBlockReason =
    outcome.reason === 'accuracy'
      ? 'accuracy'
      : outcome.reason === 'vpn'
        ? 'vpn'
        : outcome.reason === 'state' ||
            outcome.reason === 'mode' ||
            outcome.reason === 'country' ||
            outcome.site_blocked === true ||
            outcome.title === 'Region Restricted'
          ? 'state'
          : 'unverified';
  return {
    reason,
    title: outcome.title || 'Location check failed',
    message: outcome.message || 'Location verification did not pass.',
    stateCode: outcome.state ?? null,
  };
}

function liveReceiptFromEdge(res: GeoEdgeResult, demo: boolean): LiveGeoReceipt {
  return {
    receipt_id: res.receipt_id ?? '',
    detected_state: String(res.detected_state ?? res.state ?? 'UNKNOWN').toUpperCase(),
    state_name: res.state_name,
    site_access: res.site_access === true,
    allowed_modes: res.modes,
    check_method: res.check_method,
    consent_version: res.consent_version,
    consent_verified_at: new Date().toISOString(),
    verified_at: res.verified_at ?? new Date().toISOString(),
    expires_at: res.expires_at ?? '',
    status_badge: res.status_badge || null,
    demo_mode: demo,
  };
}

/**
 * Live geo verification provider:
 *  - subscribes to the live State access & mode permissions table (realtime + poll)
 *  - loads the signed 24h eligibility receipt for the signed-in user
 *  - opens the consent modal BEFORE any geolocation/timezone read
 *  - runs the active Owner/Admin Geo & VPN Demo scenario on real action screens
 *  - exposes the bridge used by backend.ts runGeoCheck and AppContext geo guards
 */
export function GeoVerificationProvider({ children }: { children: ReactNode }) {
  const { ready, loading, signedIn, user, profile } = useBackend();
  const { toast, db, showGeoNotice } = useApp();
  const navigate = useNavigate();

  const readyRef = useRef(ready);
  readyRef.current = ready;
  const signedInRef = useRef(signedIn);
  signedInRef.current = signedIn;
  const userRef = useRef(user);
  userRef.current = user;
  const profileRef = useRef<BackendProfile | null>(profile);
  profileRef.current = profile;
  const demoChainRef = useRef<Promise<unknown>>(Promise.resolve());

  const [pending, setPending] = useState<PendingRequest | null>(null);
  const pendingRef = useRef<PendingRequest | null>(null);
  pendingRef.current = pending;
  const busyRef = useRef(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [checked, setChecked] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [gpsErrorKind, setGpsErrorKind] = useState<DeviceGpsErrorKind | null>(null);
  const verifyingRef = useRef(verifying);
  verifyingRef.current = verifying;

  const refreshRows = useCallback(async () => {
    if (!readyRef.current) return;
    const rows = await fetchStateAccessPermissions();
    if (rows && rows.length > 0) publishLiveGeoRows(rows);
  }, []);

  // Live permissions grid: initial load + realtime + 30s poll + window focus.
  useEffect(() => {
    if (!ready) {
      publishLiveGeoActive(false, null);
      return;
    }
    void refreshRows();
    const unsub = subscribeStatePermissions(() => {
      void refreshRows();
    });
    const interval = window.setInterval(() => {
      void refreshRows();
    }, 30_000);
    const onFocus = () => {
      void refreshRows();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      unsub();
      window.clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [ready, refreshRows]);

  useEffect(() => registerLiveRowsRefresher(refreshRows), [refreshRows]);

  // Signed-in receipt: load the latest non-expired signed receipt for this user.
  // Demo-issued receipts are never hydrated as live eligibility, and while Demo
  // Mode is armed for staff the UI waits for a fresh simulated check so the
  // active scenario stays authoritative.
  useEffect(() => {
    if (!ready || loading) {
      if (!ready) publishLiveGeoActive(false, null);
      return;
    }
    if (!signedIn || !user) {
      publishLiveGeoActive(false, null);
      return;
    }
    let cancelled = false;
    publishLiveGeoActive(true, null);
    void (async () => {
      const receipt = await fetchActiveGeoReceipt(user.id);
      if (cancelled) return;
      const cfg = getGeoDemoConfig();
      const demoArmed = cfg.enabled && isActiveGeoDemoStaff(profileRef.current);
      const demoIssued = receipt?.check_method === GEO_DEMO_CHECK_METHOD;
      publishLiveGeoActive(true, demoArmed || demoIssued ? null : receipt);
    })();
    return () => {
      cancelled = true;
    };
  }, [ready, loading, signedIn, user?.id, profile?.role, profile?.staff_status]);

  // Turning Demo Mode OFF (or changing the active scenario) drops a simulated
  // receipt from the session mirror immediately so the next real action cannot
  // reuse it. Live receipts are only dropped when Demo Mode is switched ON, so
  // the active scenario cannot be masked by an older live check.
  useEffect(
    () =>
      subscribeGeoDemo(() => {
        const cfg = getGeoDemoConfig();
        const current = getLiveGeoSnapshot().receipt;
        if (!current) return;
        if (cfg.enabled) {
          publishLiveGeoReceipt(null);
          return;
        }
        if (current.demo_mode === true || current.check_method === GEO_DEMO_CHECK_METHOD) {
          publishLiveGeoReceipt(null);
        }
      }),
    [],
  );

  // If a signed-in account loses demo eligibility (demotion, suspension, sign-out),
  // drop any simulated receipt held in the session mirror right away.
  useEffect(() => {
    const current = getLiveGeoSnapshot().receipt;
    if (!current) return;
    const demoIssued = current.demo_mode === true || current.check_method === GEO_DEMO_CHECK_METHOD;
    if (demoIssued && !(ready && signedIn && isActiveGeoDemoStaff(profile))) {
      publishLiveGeoReceipt(null);
    }
  }, [ready, signedIn, profile]);

  // Profile state of record: enables Free ($0) tournament entry after a player
  // declines location consent, using the onboarding state saved at sign-up.
  useEffect(() => {
    if (!ready || loading || !signedIn || !user) {
      publishLiveGeoProfileState(null);
      return;
    }
    let cancelled = false;
    const uid = user.id;
    const onboardingState = db.onboarding.completed ? db.onboarding.stateCode : null;
    void (async () => {
      let code = await fetchProfileStateCode(uid);
      if (!code && onboardingState) code = await saveProfileStateCode(onboardingState);
      if (!cancelled && userRef.current?.id === uid) publishLiveGeoProfileState(code);
    })();
    return () => {
      cancelled = true;
    };
  }, [ready, loading, signedIn, user?.id, db.onboarding.completed, db.onboarding.stateCode]);

  /**
   * Owner/Admin Geo & VPN Demo Mode on real action screens: run the selected
   * simulated scenario through the real geo-check Edge Function with the action
   * type of the screen that triggered it. The server independently verifies the
   * active Owner/Manager role. No real device location is read and no native
   * GPS pop-up is shown for simulated scenarios.
   */
  const runDemoVerification = useCallback(
    async (req: GeoVerifyRequest, scenario: GeoDemoScenario): Promise<GeoVerifyOutcome> => {
      const actionType = actionTypeForRequest(req);
      let browserTimezone: string | undefined;
      if (scenario === 'vpn_timezone') {
        try {
          browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
        } catch {
          browserTimezone = undefined;
        }
      }
      try {
        const res = await verifyLocationWithEdge({
          consent_given: true,
          action: req.action ?? actionType,
          action_type: actionType,
          kind: geoKindForActionType(actionType),
          pool_mode: req.poolMode === 'guaranteed' ? 'guaranteed' : 'dynamic',
          demo_mode: true,
          demo_scenario: scenario,
          ...(browserTimezone ? { timezone: browserTimezone } : {}),
        });

        if (res.allowed === true && res.receipt_id) {
          publishLiveGeoReceipt(liveReceiptFromEdge(res, true));
        } else {
          // Fail closed: a blocked simulated check must never leave an older
          // approved receipt active in the session mirror.
          publishLiveGeoReceipt(null);
        }
        void refreshRows();

        const mapped = mapEdgeResult(res, actionType);
        publishGeoDiagnostic(scenario, mapped);

        if (res.allowed) {
          const badge = res.status_badge || `Verified Eligible (${res.state ?? ''})`;
          toast(
            `Simulated geo-check approved (${GEO_DEMO_SCENARIO_META[scenario].shortLabel}) — ${badge.replace(/\.$/, '')}`,
            'success',
          );
        } else {
          showGeoNotice(noticeFromOutcome(mapped));
        }
        return mapped;
      } catch (err) {
        const message =
          err instanceof Error && err.message
            ? err.message
            : 'Simulated geo-check failed. Try again in a moment.';
        const fallback: GeoVerifyOutcome = {
          allowed: false,
          approved: false,
          state: null,
          state_name: null,
          detected_state: null,
          site_access: false,
          message,
          reason: 'unavailable',
          title: 'Demo check failed',
          action_type: actionType,
          status: 'BLOCKED',
          block_reason: 'DEMO_CHECK_FAILED',
          raw_coordinates_stored: false,
          demo_mode: true,
          demo_scenario: scenario,
        };
        publishLiveGeoReceipt(null);
        publishGeoDiagnostic(scenario, fallback);
        showGeoNotice(noticeFromOutcome(fallback));
        return fallback;
      }
    },
    [refreshRows, showGeoNotice, toast],
  );

  const requestVerification = useCallback(
    (req: GeoVerifyRequest): Promise<GeoVerifyOutcome> => {
      if (!readyRef.current || !signedInRef.current) {
        return Promise.resolve({
          allowed: false,
          state: null,
          site_access: false,
          message: 'Sign in to verify your state eligibility.',
          reason: 'auth',
        });
      }

      // Owner/Admin simulated scenario: applies to every real action screen
      // (deposit, paid H2H create/join, paid tournament entry, withdrawal).
      // Regular players and liveOnly requests always take the live path below.
      const demo = getGeoDemoConfig();
      const demoStaff = readyRef.current && signedInRef.current && isActiveGeoDemoStaff(profileRef.current);
      if (!req.liveOnly && demo.enabled && demoStaff) {
        const run = demoChainRef.current
          .catch(() => undefined)
          .then(() => runDemoVerification(req, demo.scenario));
        demoChainRef.current = run.catch(() => undefined);
        return run;
      }

      const snap = getLiveGeoSnapshot();
      const receipt = receiptIsActive(snap.receipt) ? snap.receipt : null;

      if (!req.force && receipt) {
        // General/login check: any open site mode is enough.
        if (!req.kind || req.kind === 'login') {
          const badge = liveReceiptBadge(receipt);
          if (badge) {
            return Promise.resolve({
              allowed: true,
              state: receipt.detected_state,
              state_name: receipt.state_name ?? stateNameFor(receipt.detected_state) ?? null,
              detected_state: receipt.detected_state,
              site_access: true,
              modes: liveReceiptModes(receipt),
              message: 'Location verified.',
              reason: null,
              status_badge: badge,
              receipt_id: receipt.receipt_id,
              expires_at: receipt.expires_at,
            });
          }
        } else {
          const access = liveAccessFor(accessKindFor(req), req.poolMode ?? null);
          if (access && access.allowed) {
            return Promise.resolve(outcomeFromLiveAccess(receipt, access, true));
          }
          if (access && access.reason === 'state') {
            return Promise.resolve(outcomeFromLiveAccess(receipt, access, false));
          }
        }
      }

      // Free ($0) play without a location receipt: rely on the profile state of
      // record when the live state row keeps site_access + free_tournaments ON.
      if (!req.force && !receipt && req.kind === 'free_tournament') {
        const access = liveAccessFor('free_tournament', req.poolMode ?? null);
        if (access && access.allowed) {
          return Promise.resolve(outcomeFromLiveAccess(null, access, true));
        }
        if (access && access.reason === 'state') {
          return Promise.resolve(outcomeFromLiveAccess(null, access, false));
        }
      }

      if (busyRef.current) {
        return Promise.resolve({
          allowed: false,
          state: null,
          site_access: false,
          message: 'A location verification is already open. Finish it to continue.',
          reason: 'busy',
        });
      }
      busyRef.current = true;
      return new Promise<GeoVerifyOutcome>((resolve) => {
        setChecked(false);
        setError(null);
        setGpsErrorKind(null);
        setVerifying(false);
        setPending({ req, resolve });
        setModalOpen(true);
      });
    },
    [runDemoVerification],
  );

  useEffect(() => registerGeoVerifyHandler(requestVerification), [requestVerification]);

  const handleAgree = useCallback(async () => {
    const current = pendingRef.current;
    if (!current || !checked || verifyingRef.current) return;
    setVerifying(true);
    setError(null);
    setGpsErrorKind(null);

    // Consent is checked BEFORE any geolocation call or timezone read.
    // Native browser pop-up: enableHighAccuracy true, timeout 10000, maximumAge 0.
    const gps = await requestDeviceGps(10_000);
    if (!gps.ok || !gps.coords) {
      const kind = gps.errorKind ?? 'unavailable';
      setVerifying(false);
      setGpsErrorKind(kind);
      setError(
        gps.message ||
          (kind === 'denied' ? GPS_DENIED_MESSAGE : GPS_TIMEOUT_MESSAGE),
      );
      return;
    }
    const coords = gps.coords;

    let timezone = '';
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    } catch {
      timezone = '';
    }

    const actionType = actionTypeForRequest(current.req);
    try {
      const res = await verifyLocationWithEdge({
        latitude: coords.lat,
        longitude: coords.lng,
        accuracy: typeof coords.accuracy === 'number' && Number.isFinite(coords.accuracy) ? coords.accuracy : 50,
        timezone,
        consent_given: true,
        action_type: actionType,
        action: current.req.action ?? actionType,
        kind: current.req.kind ?? 'login',
        pool_mode: current.req.poolMode === 'guaranteed' ? 'guaranteed' : 'dynamic',
      });

      if (res.allowed === true && res.receipt_id) {
        publishLiveGeoReceipt(liveReceiptFromEdge(res, false));
      } else {
        // Fail closed in the live session mirror: a blocked or incomplete check
        // must never leave an older approved receipt active in the UI.
        publishLiveGeoReceipt(null);
      }
      void refreshRows();

      const mappedOutcome = mapEdgeResult(res, actionType);
      const isLiveGpsScenario =
        current.req.action_type === 'gps_verification' || current.req.action === 'gps_verification';
      publishGeoDiagnostic(isLiveGpsScenario ? 'live_gps' : 'live', mappedOutcome);

      setModalOpen(false);
      setPending(null);
      busyRef.current = false;
      setVerifying(false);
      setChecked(false);
      setError(null);
      setGpsErrorKind(null);

      current.resolve(mappedOutcome);

      if (res.allowed) {
        const badge = res.status_badge || `Verified Eligible (${res.state ?? ''})`;
        toast(`Location verified — ${badge.replace(/\.$/, '')}`, 'success');
      } else {
        // Fail closed with a persistent notice (state/mode/VPN/timezone/low accuracy).
        showGeoNotice(noticeFromOutcome(mappedOutcome));
      }
    } catch (err) {
      setVerifying(false);
      setError(err instanceof Error && err.message ? err.message : 'Location verification failed. Try again in a moment.');
    }
  }, [checked, refreshRows, toast, showGeoNotice]);

  const handleDecline = useCallback(() => {
    const current = pendingRef.current;
    setModalOpen(false);
    setPending(null);
    busyRef.current = false;
    setVerifying(false);
    setChecked(false);
    setError(null);
    setGpsErrorKind(null);
    current?.resolve({
      declined: true,
      allowed: false,
      state: null,
      site_access: false,
      message: 'Location verification was declined. Free ($0) Tournaments are available where permitted.',
      reason: 'declined',
    });
    navigate('/tournaments');
    toast('Location verification declined. You can still browse Free ($0) Tournaments where permitted.', 'info');
  }, [navigate, toast]);

  return (
    <>
      {children}
      <GeoConsentModal
        open={modalOpen}
        checked={checked}
        onCheckedChange={setChecked}
        onAgree={() => {
          void handleAgree();
        }}
        onDecline={handleDecline}
        verifying={verifying}
        error={error}
        gpsErrorKind={gpsErrorKind}
      />
    </>
  );
}
