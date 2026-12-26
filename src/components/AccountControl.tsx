import { useEffect, useRef, useState } from 'react';
import { ChevronDown, LogOut, UserRound } from 'lucide-react';
import { useBackend } from '../context/BackendContext';
import { Avatar } from './ui';

function usd(value: number | null | undefined): string {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return `$${n.toFixed(2)}`;
}

/**
 * Header account control for the Supabase-backed session. Signed out it shows a compact
 * "Sign in" action; signed in it shows the player handle + level and a small menu with
 * profile stats, live wallet buckets, and sign out. It adds no layout around the TopHud.
 */
export function AccountControl() {
  const { ready, signedIn, profile, user, wallet, openAuth, signOut } = useBackend();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!signedIn) setOpen(false);
  }, [signedIn]);

  if (!ready) return null;

  if (!signedIn) {
    return (
      <div className="acct acct-guest">
        <button
          type="button"
          className="btn btn-ghost btn-sm acct-signin"
          aria-label="Sign in"
          onClick={() => openAuth('signin')}
        >
          <UserRound size={14} />
          <span className="acct-signin-label">Sign in</span>
        </button>
        <button type="button" className="acct-signup" onClick={() => openAuth('signup')}>
          Create account
        </button>
      </div>
    );
  }

  const username = profile?.username || 'player';
  const email = user?.email ?? '';
  const level = profile?.account_level ?? 1;
  const mmr = profile?.mmr_rating ?? 1000;

  const handleSignOut = async () => {
    setOpen(false);
    try {
      await signOut();
    } catch {
      // The session is already gone locally even if the network sign-out fails.
    }
  };

  return (
    <div className="acct" ref={rootRef}>
      <button
        type="button"
        className={`acct-btn ${open ? 'is-open' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Account menu for @${username}`}
        onClick={() => setOpen((value) => !value)}
      >
        <Avatar name={username} accent="#ff4655" size={28} />
        <span className="acct-name">@{username}</span>
        <span className="acct-level">Lv {level}</span>
        <ChevronDown size={14} className={`acct-caret ${open ? 'is-open' : ''}`} />
      </button>

      {open && (
        <div className="acct-menu" role="menu" aria-label="Account menu">
          <div className="acct-menu-head">
            <strong>@{username}</strong>
            {email && <span>{email}</span>}
          </div>
          <div className="acct-menu-stats">
            <span>
              <b>{mmr}</b> MMR
            </span>
            <span>
              <b>Lv {level}</b> Account
            </span>
          </div>
          <div className="acct-menu-wallet">
            <div>
              <span>Available cash</span>
              <b>{usd(wallet?.available_balance)}</b>
            </div>
            <div>
              <span>Play credits</span>
              <b>{usd(wallet?.play_credits_balance)}</b>
            </div>
            <div>
              <span>Locked in escrow</span>
              <b>{usd(wallet?.locked_escrow_balance)}</b>
            </div>
          </div>
          <button type="button" className="acct-signout" role="menuitem" onClick={handleSignOut}>
            <LogOut size={14} />
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}
