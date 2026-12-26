import { useEffect, useState } from 'react';
import {
  BadgeCheck,
  CalendarDays,
  ExternalLink,
  Lock,
  RefreshCw,
  ShieldCheck,
  Tv,
} from 'lucide-react';
import { useBackend } from '../context/BackendContext';
import { linkTwitchAccount } from '../lib/backend';
import { fetchMyProfileLock, type ProfileLockState } from '../lib/playerProfile';
import {
  twitchBroadcasterTypeLabel,
  twitchChannelUrl,
  twitchVodRetentionDays,
} from '../lib/twitch';
import { formatDateTime } from '../lib/format';

/**
 * Profile "Connect with Twitch" card.
 * Links the player's real Twitch account through Supabase Auth
 * (`linkIdentity({ provider: 'twitch' })`). The Edge Function
 * sync-twitch-oauth-profile verifies the identity with Twitch Helix and stores
 * the locked Twitch ID, username, avatar, broadcaster type and account
 * creation date on the profile. A green "Verified Owner" badge shows when the
 * channel is proven.
 */
export function TwitchConnectCard({
  locked = false,
  lockReason = null,
}: {
  /** Reconnect/refresh permissions is locked during an active match or tournament. */
  locked?: boolean;
  lockReason?: string | null;
} = {}) {
  const {
    ready,
    signedIn,
    profile,
    openAuth,
    twitchSyncing,
    twitchSyncError,
    retryTwitchSync,
  } = useBackend();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [remoteLock, setRemoteLock] = useState<ProfileLockState | null>(null);

  // Always enforce the active match/tournament lock, including when this card is
  // opened from the quick ProfileDrawer without lock props.
  const userId = profile?.id ?? null;
  useEffect(() => {
    if (!ready || !signedIn || !userId) {
      setRemoteLock(null);
      return;
    }
    let cancelled = false;
    fetchMyProfileLock()
      .then((next) => {
        if (!cancelled) setRemoteLock(next);
      })
      .catch(() => {
        if (!cancelled) setRemoteLock(null);
      });
    return () => {
      cancelled = true;
    };
  }, [ready, signedIn, userId]);

  if (!ready) return null;

  const effectiveLocked = locked || Boolean(remoteLock?.twitch_locked);
  const effectiveLockReason = lockReason ?? remoteLock?.twitch_reason ?? null;

  const linkedId = profile?.twitch_user_id ?? null;
  const twitchUsername = profile?.twitch_username ?? null;
  const retentionDays = twitchVodRetentionDays(profile?.twitch_broadcaster_type);
  const accountCreated = profile?.twitch_account_created_at
    ? formatDateTime(Date.parse(profile.twitch_account_created_at))
    : null;

  const handleConnect = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      // On success Supabase redirects to Twitch and back to /play?twitch=linked.
      await linkTwitchAccount();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not start Twitch linking. Try again.');
      setBusy(false);
    }
  };

  const handleRetrySync = async () => {
    if (retrying || twitchSyncing) return;
    setRetrying(true);
    setError('');
    try {
      await retryTwitchSync();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not sync your Twitch account. Try again.');
    } finally {
      setRetrying(false);
    }
  };

  const shownError = error || twitchSyncError;
  const working = busy || twitchSyncing || retrying;

  return (
    <section
      id="twitch-connect"
      className={`tw-connect-card ${linkedId ? 'is-verified' : ''}`}
      aria-label="Twitch account verification"
    >
      <div className="section-minihead">
        <h4>TWITCH STREAM VERIFICATION</h4>
        {linkedId ? (
          <span className="tw-verified-badge">
            <ShieldCheck size={12} /> Verified Owner
          </span>
        ) : (
          <span className="badge badge-neutral">REQUIRED TO PLAY LIVE</span>
        )}
      </div>

      {!signedIn && (
        <>
          <p className="tw-connect-copy">
            Sign in and connect your real Twitch account to prove channel ownership. Verified players go
            live on Twitch before a match starts.
          </p>
          <button type="button" className="btn twitch-oauth-btn" onClick={() => openAuth('signin')}>
            <Tv size={15} /> Sign in to connect Twitch
          </button>
        </>
      )}

      {signedIn && !linkedId && (
        <>
          <p className="tw-connect-copy">
            A linked Twitch account is required to enter wagers and tournaments. Twitch confirms your channel,
            game and stream title when you press Ready, and tells us if your stream drops mid-match.
          </p>
          {working && (
            <p className="tw-connect-status" role="status">
              <RefreshCw size={13} className="spin" /> Checking your Twitch account…
            </p>
          )}
          <button
            type="button"
            className="btn twitch-oauth-btn"
            onClick={() => {
              void handleConnect();
            }}
            disabled={working || effectiveLocked}
            title={effectiveLocked ? effectiveLockReason || 'Twitch connection is locked during an active match or tournament.' : undefined}
          >
            <Tv size={15} /> {busy ? 'Opening Twitch…' : 'Connect Twitch Account'}
          </button>
          {effectiveLocked && (
            <p className="tw-lock-note" role="status">
              <Lock size={12} /> {effectiveLockReason || 'An active match or tournament is in progress'} — Twitch linking is locked
              until it ends.
            </p>
          )}
          <p className="tw-connect-note">
            You will be sent to Twitch to approve the link. Your Twitch ID is locked to your VANTA
            account after linking.
          </p>
          {shownError && (
            <div className="tw-connect-error" role="alert">
              <span>{shownError}</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  void handleRetrySync();
                }}
                disabled={working}
              >
                <RefreshCw size={12} /> Retry sync
              </button>
            </div>
          )}
        </>
      )}

      {signedIn && linkedId && profile && (
        <>
          <div className="tw-identity">
            <span className="tw-identity-avatar" aria-hidden="true">
              {profile.twitch_avatar_url ? (
                <img src={profile.twitch_avatar_url} alt="" loading="lazy" />
              ) : (
                <Tv size={20} />
              )}
            </span>
            <div className="tw-identity-main">
              <strong>
                @{twitchUsername || 'twitch'}
                <BadgeCheck size={15} className="tw-verified-icon" />
              </strong>
              <span>{twitchBroadcasterTypeLabel(profile.twitch_broadcaster_type)}</span>
              {twitchUsername && (
                <a
                  className="tw-channel-link"
                  href={twitchChannelUrl(twitchUsername)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  twitch.tv/{twitchUsername} <ExternalLink size={11} />
                </a>
              )}
            </div>
          </div>

          <dl className="tw-facts">
            <div>
              <dt>Twitch username (locked)</dt>
              <dd>{twitchUsername ? `@${twitchUsername}` : '—'}</dd>
            </div>
            <div>
              <dt>Permanent Twitch ID</dt>
              <dd className="mono">{linkedId}</dd>
            </div>
            <div>
              <dt>Twitch account created</dt>
              <dd>{accountCreated ?? '—'}</dd>
            </div>
            <div>
              <dt>VOD retention window</dt>
              <dd>
                <CalendarDays size={12} /> {retentionDays} days
                <em>
                  {profile.twitch_broadcaster_type === 'affiliate' || profile.twitch_broadcaster_type === 'partner'
                    ? ' (Affiliate / Partner)'
                    : ' (standard account)'}
                </em>
              </dd>
            </div>
          </dl>

          <p className="tw-connect-note">
            <ShieldCheck size={12} /> Channel ownership is verified through Twitch. Your Twitch ID cannot
            be edited by hand. A linked Twitch account is required to enter wagers and tournaments.
          </p>

          <div className="tw-connect-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                void handleConnect();
              }}
              disabled={working || effectiveLocked}
              title={effectiveLocked ? effectiveLockReason || 'Locked during an active match or tournament.' : 'Reconnect Twitch through the existing OAuth flow and refresh permissions'}
            >
              {effectiveLocked ? <Lock size={13} /> : <RefreshCw size={13} />}
              {busy ? 'Opening Twitch…' : effectiveLocked ? 'Reconnect locked' : 'Reconnect Twitch'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                void handleRetrySync();
              }}
              disabled={working || effectiveLocked}
              title={effectiveLocked ? effectiveLockReason || 'Locked during an active match or tournament.' : 'Refresh linked permissions and Twitch profile via the existing sync flow'}
            >
              <RefreshCw size={13} className={twitchSyncing || retrying ? 'spin' : undefined} /> Refresh permissions
            </button>
          </div>
          {effectiveLocked && (
            <p className="tw-lock-note" role="status">
              <Lock size={12} /> {effectiveLockReason || 'An active match or tournament is in progress'} — reconnecting or swapping
              Twitch accounts is locked until it ends.
            </p>
          )}

          {shownError && (
            <div className="tw-connect-error" role="alert">
              <span>{shownError}</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  void handleRetrySync();
                }}
                disabled={working}
              >
                <RefreshCw size={12} /> Retry sync
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
