import { useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, CheckCircle2, LockKeyhole, Mail, Tv, UserRound } from 'lucide-react';
import { useBackend, type AuthMode } from '../context/BackendContext';
import { signInWithTwitch } from '../lib/backend';
import { Modal, ModalClose } from './ui';

const USERNAME_PATTERN = /^[a-z0-9_]{3,20}$/;

/**
 * Email + password sign in / sign up against Supabase Auth.
 * The database trigger `handle_new_user` creates the player profile and a $0 wallet
 * automatically on sign up, so the modal only collects credentials + username.
 */
export function AuthModal() {
  const {
    authOpen,
    authMode,
    openAuth,
    closeAuth,
    signIn,
    signUp,
    resendConfirmation,
    ready,
    authCallbackError,
    clearAuthCallbackError,
  } = useBackend();
  const [mode, setMode] = useState<AuthMode>(authMode);
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [twitchBusy, setTwitchBusy] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendNote, setResendNote] = useState('');
  const shownError = error || authCallbackError || '';

  // Reset transient state every time the modal opens and follow the requested mode.
  useEffect(() => {
    if (authOpen) {
      setMode(authMode);
      setError('');
      setNotice('');
      setResendNote('');
      setBusy(false);
      setTwitchBusy(false);
      setResending(false);
    }
  }, [authOpen, authMode]);

  const handleTwitch = async () => {
    if (busy || twitchBusy || !ready) return;
    setError('');
    setNotice('');
    clearAuthCallbackError();
    setTwitchBusy(true);
    try {
      // Redirects to Twitch and back to the app on success.
      await signInWithTwitch();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Twitch sign-in could not start. Try again.');
      setTwitchBusy(false);
    }
  };

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setError('');
    setNotice('');
    setResendNote('');
    if (next !== authMode) openAuth(next);
  };

  // Hosted Auth requires email confirmation: let the player request a fresh link.
  const handleResend = async () => {
    const cleanEmail = email.trim();
    if (!cleanEmail || resending) return;
    setResending(true);
    setResendNote('');
    setError('');
    try {
      await resendConfirmation(cleanEmail);
      setResendNote('Confirmation email sent again. Check your inbox and spam folder.');
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not resend the email. Try again.');
    } finally {
      setResending(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !ready) return;
    const cleanEmail = email.trim();
    const cleanUsername = username.trim().toLowerCase();

    if (mode === 'signup') {
      if (!USERNAME_PATTERN.test(cleanUsername)) {
        setError('Username must be 3-20 characters: lowercase letters, numbers, or underscores.');
        return;
      }
      if (password.length < 8) {
        setError('Password must be at least 8 characters.');
        return;
      }
    } else if (!cleanEmail || password.length < 6) {
      setError('Enter your email and password (at least 6 characters).');
      return;
    }

    setError('');
    setNotice('');
    clearAuthCallbackError();
    setBusy(true);
    try {
      if (mode === 'signin') {
        await signIn(cleanEmail, password);
        setPassword('');
        closeAuth();
      } else {
        const result = await signUp(cleanEmail, password, cleanUsername);
        setPassword('');
        if (result.needsConfirmation) {
          // Hosted Auth requires email confirmation: stay open and tell the player what to do next.
          setMode('signin');
          setNotice('Check your email to confirm your account, then sign in.');
        } else {
          closeAuth();
        }
      }
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const isSignup = mode === 'signup';

  return (
    <Modal
      open={authOpen}
      onClose={closeAuth}
      size="sm"
      className="auth-modal"
      labelledBy="auth-modal-title"
    >
      <div className="modal-head">
        <div>
          <span className="eyebrow">VANTA ACCOUNT</span>
          <h2 id="auth-modal-title">{isSignup ? 'Create your account' : 'Sign in to play'}</h2>
        </div>
        <ModalClose onClose={closeAuth} />
      </div>
      <div className="modal-body">
        <div className="auth-tabs" role="tablist" aria-label="Account mode">
          <button
            type="button"
            role="tab"
            aria-selected={!isSignup}
            className={`auth-tab ${!isSignup ? 'is-active' : ''}`}
            onClick={() => switchMode('signin')}
          >
            Sign in
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={isSignup}
            className={`auth-tab ${isSignup ? 'is-active' : ''}`}
            onClick={() => switchMode('signup')}
          >
            Create account
          </button>
        </div>

        {!ready && (
          <p className="auth-note" role="status">
            The backend is not configured yet.
          </p>
        )}

        {notice && (
          <div className="auth-success" role="status">
            <CheckCircle2 size={16} />
            <span>{notice}</span>
          </div>
        )}

        {notice && (
          <div className="auth-resend">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={handleResend}
              disabled={resending || !email.trim()}
            >
              {resending ? 'Sending…' : 'Resend confirmation email'}
            </button>
            {resendNote && (
              <span className="field-hint" role="status">
                {resendNote}
              </span>
            )}
          </div>
        )}

        <button
          type="button"
          className="btn twitch-oauth-btn auth-twitch-btn"
          onClick={() => {
            void handleTwitch();
          }}
          disabled={busy || twitchBusy || !ready}
        >
          <Tv size={16} /> {twitchBusy ? 'Opening Twitch…' : 'Continue with Twitch'}
        </button>
        <div className="auth-divider" aria-hidden="true">
          <span>or use email</span>
        </div>

        <form className="auth-form" onSubmit={handleSubmit}>
          {isSignup && (
            <div className="field-block">
              <label htmlFor="auth-username" className="field-label">
                <UserRound size={13} /> Username
              </label>
              <input
                id="auth-username"
                name="username"
                type="text"
                className="field-input"
                placeholder="e.g. shadow_striker"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
                minLength={3}
                maxLength={20}
                pattern="[a-z0-9_]{3,20}"
                title="3-20 characters: lowercase letters, numbers, or underscores"
                value={username}
                onChange={(event) => setUsername(event.target.value.toLowerCase())}
                disabled={busy}
              />
              <p className="field-hint">3-20 characters: lowercase letters, numbers, or underscores.</p>
            </div>
          )}

          <div className="field-block">
            <label htmlFor="auth-email" className="field-label">
              <Mail size={13} /> Email
            </label>
            <input
              id="auth-email"
              name="email"
              type="email"
              className="field-input"
              placeholder="you@example.com"
              autoComplete="email"
              autoCapitalize="none"
              spellCheck={false}
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              disabled={busy}
            />
          </div>

          <div className="field-block">
            <label htmlFor="auth-password" className="field-label">
              <LockKeyhole size={13} /> Password
            </label>
            <input
              id="auth-password"
              name="password"
              type="password"
              className="field-input"
              placeholder={isSignup ? 'At least 8 characters' : 'Your password'}
              autoComplete={isSignup ? 'new-password' : 'current-password'}
              required
              minLength={isSignup ? 8 : 6}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={busy}
            />
          </div>

          {shownError && (
            <div className="form-error" role="alert">
              <AlertTriangle size={15} />
              <span>{shownError}</span>
            </div>
          )}

          <button
            type="submit"
            className="btn btn-primary btn-cash auth-submit"
            disabled={busy || !ready}
          >
            {busy
              ? isSignup
                ? 'Creating account…'
                : 'Signing in…'
              : isSignup
                ? 'Create account'
                : 'Sign in'}
          </button>
        </form>

        <p className="auth-note">
          {isSignup
            ? 'Your player profile and a $0 wallet are created automatically. Matches lock real wallet funds on the server.'
            : 'Sign in to see your live wallet, create matches, join open matches, and chat in match rooms.'}
        </p>
      </div>
    </Modal>
  );
}
