import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Database, RefreshCw } from 'lucide-react';
import { supabase, supabaseConfig } from '../lib/supabase';

type CatalogStatus =
  | { phase: 'unconfigured' }
  | { phase: 'loading' }
  | { phase: 'ready'; total: number; names: string[] }
  | { phase: 'missing' }
  | { phase: 'error'; message: string };

/** How many catalog rows the bar lists as proof of the live connection. */
const SAMPLE_ROWS = 4;

/**
 * Footer bar that proves the app is connected to the Supabase project: it reads
 * the public game catalog (`games_config`) with the publishable key and shows
 * the live row count plus a few game names.
 */
export function SupabaseStatusBar() {
  const [status, setStatus] = useState<CatalogStatus>(() =>
    supabase ? { phase: 'loading' } : { phase: 'unconfigured' },
  );
  const [attempt, setAttempt] = useState(0);

  const checkAgain = useCallback(() => setAttempt((value) => value + 1), []);

  useEffect(() => {
    if (!supabase) {
      setStatus({ phase: 'unconfigured' });
      return;
    }
    const client = supabase;
    let cancelled = false;
    setStatus({ phase: 'loading' });
    void (async () => {
      try {
        const { data, error, count } = await client
          .from('games_config')
          .select('id, name', { count: 'exact' })
          .order('sort_order', { ascending: true })
          .limit(SAMPLE_ROWS);
        if (cancelled) return;
        if (error) {
          const missingTable =
            error.code === 'PGRST205' || /could not find the table/i.test(error.message);
          setStatus(
            missingTable ? { phase: 'missing' } : { phase: 'error', message: error.message },
          );
          return;
        }
        const rows = (data ?? []) as { id: string; name: string }[];
        setStatus({
          phase: 'ready',
          total: count ?? rows.length,
          names: rows.map((row) => row.name),
        });
      } catch (err) {
        if (cancelled) return;
        setStatus({
          phase: 'error',
          message: err instanceof Error ? err.message : 'Network request failed.',
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const host = supabaseConfig.host;
  // Setup hints (env names, migration steps) are for local development only.
  const dev = import.meta.env.DEV;
  const busy = status.phase === 'loading';
  const StatusIcon =
    status.phase === 'ready' ? CheckCircle2 : status.phase === 'loading' ? RefreshCw : AlertTriangle;

  return (
    <footer
      className={`backend-bar is-${status.phase}`}
      aria-label="Supabase backend connection"
    >
      <div className="container backend-bar-inner">
        <span className="backend-label">
          <Database size={13} aria-hidden="true" />
          SUPABASE BACKEND
        </span>
        <span className="backend-text" role="status" aria-live="polite">
          <StatusIcon
            size={13}
            className={`backend-icon ${busy ? 'backend-spin' : ''}`}
            aria-hidden="true"
          />{' '}
          {status.phase === 'unconfigured' &&
            (dev ? (
              <>
                Not configured. Add <code>VITE_SUPABASE_URL</code> and{' '}
                <code>VITE_SUPABASE_PUBLISHABLE_KEY</code> (or <code>VITE_SUPABASE_ANON_KEY</code>) to{' '}
                <code>.env.local</code>.
              </>
            ) : (
              <>The backend is not configured.</>
            ))}
          {status.phase === 'loading' && <>Checking the connection to {host}…</>}
          {status.phase === 'ready' && (
            <>
              <strong>Connected</strong> to <code>{host}</code> · <strong>{status.total}</strong>{' '}
              games in the public catalog
              {status.names.length > 0 && (
                <>
                  {' '}
                  — {status.names.join(' · ')}
                  {status.total > status.names.length
                    ? ` · +${status.total - status.names.length} more`
                    : ''}
                </>
              )}
            </>
          )}
          {status.phase === 'missing' &&
            (dev ? (
              <>
                Reached <code>{host}</code>, but the <code>games_config</code> table is not there
                yet. Push the database migrations to finish the connection.
              </>
            ) : (
              <>The game catalog is not available yet.</>
            ))}
          {status.phase === 'error' &&
            (dev ? (
              <>
                Could not read the catalog from <code>{host}</code>: {status.message}
              </>
            ) : (
              <>Could not read the game catalog from <code>{host}</code> right now.</>
            ))}
        </span>
        {status.phase !== 'unconfigured' && (
          <button
            type="button"
            className="backend-retry"
            onClick={checkAgain}
            disabled={busy}
            aria-label="Check the Supabase connection again"
          >
            <RefreshCw size={11} aria-hidden="true" /> Check again
          </button>
        )}
      </div>
    </footer>
  );
}
