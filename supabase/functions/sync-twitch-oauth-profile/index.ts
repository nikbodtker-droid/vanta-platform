// POST /functions/v1/sync-twitch-oauth-profile
// Reads the authenticated user's linked Twitch identity from Supabase Auth
// (user.identities where provider === 'twitch'), confirms it with Twitch Helix
// (GET /helix/users?id=<twitch_user_id>) and stores the verified identity on
// the caller's profiles row. Blocks duplicate linking when another VANTA account
// already owns that Twitch account.
//
// Secrets: TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET
import { json, preflight, serviceClient } from '../_shared/http.ts';
import { getTwitchUserById, TwitchApiError, twitchConfig } from '../_shared/twitch.ts';

function retentionDays(broadcasterType: string | null | undefined): number {
  return broadcasterType === 'affiliate' || broadcasterType === 'partner' ? 60 : 7;
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return json({ error: 'AUTH_REQUIRED', message: 'Sign in to connect Twitch.' }, 401);

  const supabase = serviceClient();
  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  const user = userData?.user;
  if (userError || !user) return json({ error: 'INVALID_TOKEN', message: 'Sign in again and retry.' }, 401);

  const twitchIdentity = (user.identities ?? []).find(
    (identity: { provider?: string }) => identity.provider === 'twitch',
  ) as { provider?: string; provider_id?: string; identity_data?: Record<string, unknown> | null } | undefined;
  if (!twitchIdentity) {
    return json(
      { error: 'TWITCH_NOT_LINKED', message: 'Connect your Twitch account first, then retry.' },
      409,
    );
  }

  const identityData = (twitchIdentity.identity_data ?? {}) as Record<string, unknown>;
  const providerId = String(twitchIdentity.provider_id || identityData.sub || '').trim();
  if (!/^[0-9]{1,20}$/.test(providerId)) {
    return json({ error: 'TWITCH_IDENTITY_INVALID', message: 'Twitch did not return a valid account id.' }, 422);
  }

  if (!twitchConfig()) {
    return json(
      { error: 'TWITCH_NOT_CONFIGURED', message: 'Twitch API keys are not configured on the server yet.' },
      500,
    );
  }

  try {
    // Helix is the source of truth: login, broadcaster_type, created_at, avatar.
    const twitchUser = await getTwitchUserById(providerId);
    if (!twitchUser) {
      return json({ error: 'TWITCH_USER_NOT_FOUND', message: 'Twitch did not return this account.' }, 502);
    }

    // Block duplicate linking: one Twitch account can prove only one VANTA account.
    const { data: conflict } = await supabase
      .from('profiles')
      .select('id, username')
      .eq('twitch_user_id', twitchUser.id)
      .neq('id', user.id)
      .maybeSingle();
    if (conflict) {
      return json(
        {
          error: 'TWITCH_ALREADY_LINKED',
          message: `This Twitch account is already linked to @${conflict.username}.`,
        },
        409,
      );
    }

    // Active match/tournament lock: Twitch reconnect, permission refresh and
    // account swaps are locked server-side until the commitment ends.
    const { data: lockReason, error: lockError } = await supabase.rpc('_profile_active_commitment', {
      p_user: user.id,
      p_paid_only: false,
    });
    if (!lockError && lockReason) {
      return json(
        {
          error: 'TWITCH_LOCKED',
          message: 'An active match or tournament is in progress. Twitch reconnects and account changes are locked until it ends.',
        },
        409,
      );
    }

    const patch = {
      twitch_user_id: twitchUser.id,
      twitch_username: twitchUser.login,
      twitch_avatar_url: twitchUser.profile_image_url || null,
      twitch_broadcaster_type: twitchUser.broadcaster_type || '',
      twitch_account_created_at: twitchUser.created_at,
      twitch_created_at: twitchUser.created_at,
    };

    const { data: profile, error: updateError } = await supabase
      .from('profiles')
      .update(patch)
      .eq('id', user.id)
      .select(
        'id, username, twitch_user_id, twitch_username, twitch_avatar_url, twitch_broadcaster_type, twitch_account_created_at',
      )
      .single();

    if (updateError) {
      if (updateError.code === '23505') {
        return json(
          { error: 'TWITCH_ALREADY_LINKED', message: 'This Twitch account is already linked to another VANTA account.' },
          409,
        );
      }
      console.error('[sync-twitch-oauth-profile] update failed', updateError);
      return json({ error: 'PROFILE_UPDATE_FAILED', message: 'Could not save your Twitch account. Try again.' }, 500);
    }

    return json({
      ok: true,
      linked: true,
      profile: {
        ...profile,
        twitch_display_name: twitchUser.display_name,
        retention_days: retentionDays(twitchUser.broadcaster_type),
      },
    });
  } catch (error) {
    if (error instanceof TwitchApiError) {
      console.error('[sync-twitch-oauth-profile] twitch error', error.status, error.message);
      return json(
        { error: error.message === 'TWITCH_NOT_CONFIGURED' ? 'TWITCH_NOT_CONFIGURED' : 'TWITCH_SYNC_FAILED', message: 'Twitch could not verify this account right now. Try again in a moment.' },
        error.status === 500 ? 500 : 502,
      );
    }
    console.error('[sync-twitch-oauth-profile]', error);
    return json({ error: 'SYNC_FAILED', message: 'Could not sync your Twitch account. Try again.' }, 502);
  }
});
