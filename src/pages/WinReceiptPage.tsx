import { useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Loader2, ShieldCheck } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { fetchPublicWinReceipt } from '../lib/backend';
import {
  buildDemoWinReceipt,
  demoWinReceiptEligibility,
  type WinReceipt,
} from '../lib/winReceipts';
import { VictoryReceiptCard, WinReceiptActions } from '../components/WinReceiptButton';

/**
 * Public "/receipt/:matchId" page. No sign-in or onboarding gate.
 * Shows only the final settled cash win receipt after the 10-minute grace window;
 * automatically unavailable when a match is overturned or still inside grace.
 */
export function WinReceiptPage() {
  const { matchId = '' } = useParams();
  const [searchParams] = useSearchParams();
  const app = useApp();
  const backend = useBackend();
  // Demo share links carry ?demo=1 so they render demo receipts even when the
  // site has a live Supabase backend configured. Live receipts never use the marker.
  const demoRequested = searchParams.get('demo') === '1';
  const live = backend.ready && !demoRequested;

  const demoState = useMemo(() => {
    if (live) return { receipt: null as WinReceipt | null, graceUntil: null as number | null };
    const eligibility = demoWinReceiptEligibility(app.db, matchId, Date.now());
    return {
      receipt: eligibility.state === 'eligible' ? buildDemoWinReceipt(app.db, matchId, Date.now()) : null,
      graceUntil: eligibility.state === 'grace' ? eligibility.eligibleAt : null,
    };
  }, [app.db, live, matchId]);

  const [liveReceipt, setLiveReceipt] = useState<WinReceipt | null>(null);
  const [liveLoading, setLiveLoading] = useState(live);
  const [liveChecked, setLiveChecked] = useState(false);

  useEffect(() => {
    if (!live) {
      setLiveLoading(false);
      return undefined;
    }
    let active = true;
    let first = true;
    setLiveLoading(true);
    setLiveChecked(false);
    const load = async () => {
      try {
        const next = await fetchPublicWinReceipt(matchId);
        if (active) setLiveReceipt(next);
      } catch {
        if (active) setLiveReceipt(null);
      } finally {
        if (active && first) {
          first = false;
          setLiveLoading(false);
          setLiveChecked(true);
        }
      }
    };
    void load();
    // Keep an open public receipt in sync: an overturn or new dispute invalidates it
    // automatically without requiring a reload.
    const timer = window.setInterval(() => void load(), 20000);
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [live, matchId]);

  const receipt = live ? liveReceipt : demoState.receipt;
  const loading = live && (liveLoading || !liveChecked) && !receipt;

  return (
    <div className="wr-public-page">
      <div className="wr-public-inner">
        <div className="wr-public-top">
          <Link to="/" className="wr-public-back">
            <ArrowLeft size={14} /> VANTA Home
          </Link>
          <span className="wr-public-tag">
            <ShieldCheck size={13} /> PUBLIC WIN RECEIPT · VERIFIED BY VANTA AI
          </span>
        </div>

        {loading ? (
          <div className="wr-state wr-public-state">
            <Loader2 size={28} className="spin" />
            <strong>Checking verified receipt…</strong>
            <p>Confirming final SETTLED status, the 10-minute grace window and no open disputes.</p>
          </div>
        ) : receipt ? (
          <>
            <VictoryReceiptCard receipt={receipt} />
            <WinReceiptActions receipt={receipt} publicView demo={!live} toast={app.toast} />
            <p className="wr-public-note">
              This public receipt shows only match outcome details. It never shows player emails, wallet balances,
              payment methods or other personal or financial data.
            </p>
            <div className="wr-public-cta">
              <Link to="/play" className="btn btn-ghost btn-sm">
                Play on VANTA
              </Link>
            </div>
          </>
        ) : (
          <div className="wr-state wr-state-unavailable wr-public-state" role="status">
            <ShieldCheck size={28} />
            <strong>Receipt not available</strong>
            <p>
              {demoState.graceUntil
                ? 'This match is still inside the 10-minute AI Auto-Settled Grace Window. The Win Receipt unlocks when the window closes with no open disputes.'
                : 'A Win Receipt is available only for a cash H2H or Tournament win after final SETTLED status, once the 10-minute AI Auto-Settled Grace Window closes with no open disputes. Overturned matches are invalidated automatically.'}
            </p>
            {demoState.graceUntil && (
              <span className="wr-grace-chip">
                Unlocks about {Math.max(1, Math.ceil((demoState.graceUntil - Date.now()) / 60000))} min after settlement
              </span>
            )}
            <Link to="/play" className="btn btn-primary btn-sm">
              Back to the Arena
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
