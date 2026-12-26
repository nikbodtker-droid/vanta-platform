import { useEffect, useState } from 'react';
import { Clock, Info, ShieldCheck, Zap } from 'lucide-react';
import { useApp } from '../context/AppContext';
import {
  backendErrorMessage,
  fetchPendingCardDeposits,
  settleCardDeposit,
  type PendingCardHold,
} from '../lib/backend';
import { formatDateTime, money, signedMoney } from '../lib/format';

/**
 * Owner/Manager live settlement queue for pending card deposit holds.
 * Staff only: the server RPC enforces the role and writes an audit log row.
 */
export function StaffCardHolds() {
  const { toast } = useApp();
  const [holds, setHolds] = useState<PendingCardHold[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [settlingId, setSettlingId] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const refresh = () => setTick((value) => value + 1);
    window.addEventListener('focus', refresh);
    const interval = window.setInterval(refresh, 20000);
    return () => {
      window.removeEventListener('focus', refresh);
      window.clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void fetchPendingCardDeposits()
      .then((rows) => {
        if (!active) return;
        setHolds(rows);
        setError('');
      })
      .catch((err) => {
        if (!active) return;
        setHolds([]);
        setError(backendErrorMessage(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [tick]);

  const handleSettle = async (hold: PendingCardHold) => {
    if (settlingId) return;
    setSettlingId(hold.ledgerId);
    setError('');
    try {
      const res = await settleCardDeposit(hold.ledgerId);
      setHolds((prev) => prev.filter((item) => item.ledgerId !== hold.ledgerId));
      toast(`${money(res.amount)} card hold for ${hold.username} settled into Available Cash.`, 'success');
      setTick((value) => value + 1);
    } catch (err) {
      setError(backendErrorMessage(err));
    } finally {
      setSettlingId(null);
    }
  };

  return (
    <section className="glass-panel staff-card-holds" aria-label="Pending card deposit holds">
      <div className="ledger-head">
        <div>
          <span className="eyebrow">STAFF // CARD DEPOSIT SETTLEMENT</span>
          <h2>Pending card holds</h2>
          <p>
            Polar webhooks settle paid card deposits automatically. Owner/Manager can settle any
            remaining hold here; each settlement moves the player&apos;s card deposit from Pending
            into Available Cash and writes an audit log entry.
          </p>
        </div>
        <span className="ledger-count">
          {holds.length} {holds.length === 1 ? 'hold' : 'holds'}
        </span>
      </div>
      {error && (
        <div className="form-error" role="alert">
          <Info size={15} />
          {error}
        </div>
      )}
      <div className="ledger-table">
        {loading && holds.length === 0 ? (
          <div className="ledger-empty">
            <Clock size={22} />
            <span>Loading pending card holds from the server…</span>
          </div>
        ) : holds.length === 0 ? (
          <div className="ledger-empty">
            <ShieldCheck size={22} />
            <span>No pending card holds need settlement right now.</span>
          </div>
        ) : (
          holds.map((hold) => (
            <article className="ledger-pending-row kind-card" key={hold.ledgerId}>
              <div className="ledger-pending-body">
                <div className="ledger-pending-head">
                  <div className="ledger-pending-title">
                    <span className="ledger-pending-method">Card Hold — Under Review</span>
                    <span className="ledger-pending-sub">
                      {hold.username}
                      {hold.reference ? <code> · {hold.reference}</code> : null}
                    </span>
                  </div>
                  <div className="ledger-pending-side">
                    <strong className="ledger-amount pending">{signedMoney(hold.amount)}</strong>
                  </div>
                </div>
                <div className="ledger-pending-meta">
                  <div>
                    <span>SUBMITTED</span>
                    <strong>{formatDateTime(new Date(hold.createdAt).getTime())}</strong>
                  </div>
                  <div>
                    <span>AMOUNT HELD</span>
                    <strong>{money(hold.amount)}</strong>
                  </div>
                </div>
                <div className="ledger-pending-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm ledger-clear-btn"
                    onClick={() => {
                      void handleSettle(hold);
                    }}
                    disabled={settlingId === hold.ledgerId}
                  >
                    <Zap size={14} />
                    {settlingId === hold.ledgerId
                      ? 'Settling…'
                      : 'Settle Card Hold → Move to Available Cash'}
                  </button>
                  <span className="ledger-pending-helper">
                    Staff-only settlement — credits {hold.username}&apos;s Available Cash.
                  </span>
                </div>
              </div>
            </article>
          ))
        )}
      </div>
    </section>
  );
}
