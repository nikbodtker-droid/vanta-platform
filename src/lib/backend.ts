import type { Session, User } from '@supabase/supabase-js';
import { authCallbackFailure, supabase, supabaseConfig, supabaseConfigured } from './supabase';
import type {
  EmergencyControls,
  StateModePermission,
  TermsEsignStaffRecord,
  Transaction,
  TxStatus,
  TxType,
  WalletState,
} from '../types';
import type { PrePlayOnboardingInput } from './prePlayOnboarding';
import { notifyAiWorkerAwake } from './aiWorker';
import { confirmAiMatchScore, reportAiMatchScore } from './aiMatchFlow';
import { round2 } from './format';
import { mapLiveWinReceipt, type WinReceipt } from './winReceipts';
import { normalizeEmergencyControls, type CircuitBreakerKey } from './emergency';
import {
  requestGeoVerification,
  type LiveGeoReceipt,
  type LiveModes,
  type LiveStateRow,
} from './liveGeo';

/* ------------------------------------------------------------------ */
/* Types (mirror the public Supabase views + tables)                   */
/* ------------------------------------------------------------------ */

export interface BackendProfile {
  id: string;
  username: string;
  display_name?: string | null;
  avatar_url: string | null;
  account_level: number;
  mmr_rating: number;
  twitch_username: string | null;
  /** In-game gamertag managed from the Player Profile page (migration 20261225000009). */
  in_game_gamertag?: string | null;
  /** Verified Twitch OAuth identity (written only by sync-twitch-oauth-profile). */
  twitch_user_id: string | null;
  twitch_avatar_url: string | null;
  twitch_broadcaster_type: string | null;
  twitch_account_created_at: string | null;
  kick_username: string | null;
  referred_by: string | null;
  /** Hosted role enum: player | support | hr | manager | owner. */
  role: string;
  /** Staff roster status: active | invited | suspended. */
  staff_status: string;
  skill_rating: number;
  wins: number;
  losses: number;
  account_status: string;
  created_at: string;
  /** 4-Step Launch Checklist persistence (migration 20261226000001). */
  launch_stream_test_passed_at?: string | null;
  launch_checklist_dismissed_at?: string | null;
  /** 2-Step Pre-Play Onboarding Gate status (raw e-sign fields stay staff-only). */
  onboarding_completed?: boolean;
  accepted_terms_version?: string | null;
  accepted_terms_at?: string | null;
  date_of_birth?: string | null;
  phone?: string | null;
  legal_first_name?: string | null;
  legal_last_name?: string | null;
  verified_legal_name?: string | null;
  residential_address?: string | null;
  residential_city?: string | null;
  residential_state?: string | null;
  residential_zip?: string | null;
}

export interface PublicTerms {
  version: string;
  content: string;
  updatedAt: string | null;
}

export interface BackendWallet {
  user_id: string;
  play_credits_balance: number;
  available_balance: number;
  pending_ach_balance: number;
  /** Deposited balance with 1x playthrough, spent before referral credits and withdrawable cash. */
  unplayed_deposit_balance?: number;
  /** Total playable balance (unplayed deposit + referral play credits + withdrawable). */
  playable_balance?: number;
  /** Explicit ledger bucket aliases. */
  withdrawable_balance?: number;
  referral_play_credits?: number;
  locked_escrow_balance: number;
  currency: string;
  withdrawals_this_month: number;
  withdrawal_month_key: string;
  total_deposits?: number;
  total_deposits_current_year?: number;
  total_entry_fees_paid?: number;
  total_gross_winnings?: number;
  annual_net_winnings?: number;
  w9_status?: 'not_required' | 'pending' | 'verified';
  w9_signed_at?: string | null;
  w9_signed_ip?: string | null;
  w9_legal_name?: string | null;
  w9_business_name?: string | null;
  w9_tax_classification?: string | null;
  w9_address?: string | null;
  w9_tin_last4?: string | null;
}

export interface BackendLedgerRow {
  id: string;
  user_id: string;
  type: string;
  amount: number;
  status: string;
  reference: string | null;
  title: string | null;
  detail: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  posted_at: string | null;
}

export type BackendMatchFormat = '1v1' | '2v2' | 'tournament';

export type BackendMatchStatus =
  | 'open'
  | 'locked'
  | 'ready_check'
  | 'live'
  | 'score_reported'
  | 'disputed'
  | 'completed'
  | 'voided'
  | 'cancelled'
  | 'expired';

/** Row shape of the public `app_matches` view (joined usernames + catalog art). */
export interface AppMatch {
  id: string;
  game_id: string;
  game_title: string;
  game_icon: string | null;
  game_accent: string | null;
  format: BackendMatchFormat;
  format_name: string | null;
  status: BackendMatchStatus;
  entry_fee: number;
  prize_pool: number;
  platform_fee_pct: number;
  player1_id: string | null;
  player2_id: string | null;
  teammate1_id: string | null;
  teammate2_id: string | null;
  player1_username: string | null;
  player2_username: string | null;
  teammate1_username: string | null;
  teammate2_username: string | null;
  player1_score: number | null;
  player2_score: number | null;
  winner_id: string | null;
  winner_username: string | null;
  twitch_stream_p1: string | null;
  twitch_stream_p2: string | null;
  rules_json: Record<string, unknown> | null;
  score_reported_by: string | null;
  confirmation_deadline: string | null;
  match_deadline: string | null;
  created_at: string;
  updated_at: string | null;
  completed_at: string | null;
  /* Twitch live verification, stream metadata, VOD links + disconnect review (20261224000002). */
  match_started_at: string | null;
  match_ended_at: string | null;
  dispute_status: 'none' | 'open' | 'flagged_disconnect' | 'resolved' | string;
  p1_stream_id: string | null;
  p1_stream_started_at: string | null;
  p1_game_name: string | null;
  p1_stream_title: string | null;
  p1_disconnected_at: string | null;
  p2_stream_id: string | null;
  p2_stream_started_at: string | null;
  p2_game_name: string | null;
  p2_stream_title: string | null;
  p2_disconnected_at: string | null;
  p1_twitch_username: string | null;
  p2_twitch_username: string | null;
  p1_twitch_verified: boolean;
  p2_twitch_verified: boolean;
}

export interface MatchMessage {
  id: string;
  match_id: string;
  sender_id: string | null;
  sender_name: string;
  sender_role: 'player' | 'opponent' | 'admin' | 'system' | string;
  kind: 'text' | 'system' | string;
  body: string;
  created_at: string;
}

export interface LobbyMessage {
  id: string;
  game_id: string;
  author_id: string | null;
  author_name: string;
  author_role: string;
  body: string;
  kind: string;
  created_at: string;
}

export type EntryStatus = 'pending_partner' | 'locked' | 'declined' | 'expired' | 'cancelled';

export interface TournamentEntry {
  id: string;
  tournament_id: string;
  captain_id: string;
  captain_username: string | null;
  teammate_id: string | null;
  teammate_username: string | null;
  bracket_mode: string;
  payment_mode: string;
  team_entry_fee: number;
  captain_paid: boolean;
  teammate_paid: boolean;
  status: EntryStatus;
  spot_locked: boolean;
  spot_number: number | null;
  invite_status: string;
  expires_at: string | null;
  locked_at: string | null;
  created_at: string;
  updated_at: string;
}

export class BackendError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'BackendError';
    this.code = code;
  }
}

/* ------------------------------------------------------------------ */
/* Low-level helpers                                                   */
/* ------------------------------------------------------------------ */

export function isBackendReady(): boolean {
  return Boolean(supabaseConfigured && supabase);
}

function num(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function originOrUndefined(): string | undefined {
  return typeof window !== 'undefined' && window.location?.origin ? window.location.origin : undefined;
}

const ERROR_MESSAGES: Array<[RegExp, string]> = [
  [/INSUFFICIENT_FUNDS|insufficient/i, 'Not enough funds in your wallet.'],
  [/BELOW_MIN_DEPOSIT/i, 'The deposit is below the minimum allowed amount.'],
  [/ABOVE_MAX_DEPOSIT/i, 'The deposit is above the maximum allowed amount.'],
  [/BELOW_MIN_WITHDRAWAL|INVALID_AMOUNT/i, 'Enter a withdrawal amount greater than $0.00.'],
  [/DESTINATION_REQUIRED/i, 'Enter a valid withdrawal destination.'],
  [/AMOUNT_TOO_LOW_FOR_FEE/i, 'The withdrawal amount must be greater than the withdrawal fee.'],
  [/INVALID_METHOD/i, 'Choose a valid payment method.'],
  [/WALLET_NOT_FOUND/i, 'Your wallet could not be found. Contact support.'],
  [/W9_REQUIRED/i, 'Form W-9 required before your next withdrawal can be approved.'],
  [/INVALID_LEGAL_NAME/i, 'Enter the Legal Name shown on your tax return (at least 2 characters).'],
  [/INVALID_ADDRESS/i, 'Enter the full mailing address shown on your Form W-9.'],
  [/INVALID_TIN/i, 'Enter the last 4 digits of your SSN or EIN (exactly 4 numbers).'],
  [/CARD_DEPOSIT_NOT_FOUND/i, 'Card deposit hold was not found.'],
  [/CARD_DEPOSIT_NOT_PENDING/i, 'This card deposit hold is no longer pending.'],
  [/FORBIDDEN/i, 'You do not have permission to do this.'],
  [/VPN_DETECTED|VPN or Proxy Detected/i, 'VPN or proxy detected. Turn it off and try again.'],
  [/REGION_RESTRICTED/i, 'VANTA Skill Arena is not available in your state right now.'],
  [/GEO_MISMATCH/i, 'Your device location does not match your network location. Turn off any VPN or proxy and try again.'],
  [/GEO_CHECK_REQUIRED/i, 'Your location check expired. Try again to run a fresh check.'],
  [/GEO_CHECK_FAILED/i, 'Location check is unavailable right now. Try again in a moment.'],
  [/STATE_MODE_LOCKED/i, 'This mode is restricted in your state.'],
  [/PRePLAY_ONBOARDING_REQUIRED|PREPLAY_ONBOARDING_REQUIRED/i, 'Complete the 2-Step Pre-Play Onboarding and e-sign the current Terms & Skill-Gaming Rules first.'],
  [/SIGNATURE_MISMATCH/i, 'Your Electronic Signature must match your verified legal first and last name.'],
  [/UNDERAGE/i, 'You must be at least 18 years old to compete for cash prizes.'],
  [/OWNER_REQUIRED/i, 'Only the platform Owner can publish Terms & Skill-Gaming Rules.'],
  [/INVALID_TERMS_VERSION/i, 'Terms version must look like 1.0, 1.1 or 2.0.0.'],
  [/TERMS_CONTENT_REQUIRED/i, 'Paste the Terms & Skill-Gaming Rules text before publishing.'],
  [/TERMS_VERSION_UNCHANGED/i, 'Enter a new version tag to publish updated Terms.'],
  [/AUTH_REQUIRED|NOT_AUTHENTICATED|JWT|not authenticated/i, 'Sign in to continue.'],
  [/ACCOUNT_NOT_ACTIVE/i, 'Your account is not active. Contact support.'],
  [/ACCOUNT_LEVEL_TOO_LOW/i, 'Your account level is too low for this match.'],
  [/MMR_TOO_LOW/i, 'Your MMR rating is below the minimum for this match.'],
  [/INVALID_STREAM/i, 'Enter a valid Twitch username (2-30 letters, numbers, or underscores).'],
  [/MATCH_NOT_FOUND/i, 'This match no longer exists.'],
  [/MATCH_NOT_OPEN/i, 'This match is no longer open.'],
  [/MATCH_FULL/i, 'This match already has an opponent.'],
  [/CANNOT_JOIN_OWN_MATCH/i, 'You cannot join your own match.'],
  [/NOT_PARTICIPANT|NOT_A_PARTICIPANT/i, 'Only the players in this match can do that.'],
  [/MATCH_CHAT_LOCKED/i, 'Match chat is locked because the match is finished.'],
  [/INVALID_STATE|NOT_ALLOWED_IN_STATE/i, 'That action is not available in the current match state.'],
  [/LIVE_CHECK_REQUIRED/i, 'Both players must pass the Twitch live check. Press Ready in the match room.'],
  [/PAYOUT_FROZEN|MATCH_UNDER_REVIEW/i, 'Automatic prize release is frozen. This match is held for admin review.'],
  [/SCORE_ALREADY_REPORTED|AWAITING_CONFIRMATION/i, 'The score was already reported. Wait for your opponent to confirm.'],
  [/CANNOT_CONFIRM_OWN_SCORE|SELF_CONFIRM/i, 'Your opponent must confirm the score.'],
  [/TIE_SCORE/i, 'Scores are tied. Dispute the match or report a corrected score.'],
  [/INVALID_SCORE/i, 'Enter a valid score.'],
  [/INVALID_BODY|EMPTY_BODY|MESSAGE_TOO_LONG/i, 'Enter a message (1-600 characters).'],
  [/INVALID_ENTRY|INVALID_FEE|INVALID_FORMAT/i, 'Enter valid match details.'],
  [/TEAMMATE_NOT_FOUND|FRIEND_NOT_FOUND/i, 'That teammate username was not found.'],
  [/TEAMMATE_REQUIRED/i, 'Enter a teammate username for a 2v2 match.'],
  [/TEAMMATE_IS_SELF/i, 'You cannot pick yourself as a teammate.'],
  [/TEAMMATE_MISMATCH/i, 'That teammate does not match this match slot.'],
  [/ALREADY_IN_MATCH|ALREADY_PARTICIPANT/i, 'You are already in this match.'],
  [/ALREADY_REPORTED|WAIT_FOR_CONFIRMATION/i, 'Your opponent must confirm the score first.'],
  [/INVALID_AMOUNT|INVALID_BASE/i, 'Enter a valid amount.'],
  [/INVALID_PAYMENT_MODE/i, 'Choose who pays the team entry.'],
  [/ALREADY_ENTERED|ALREADY_REGISTERED/i, 'You are already in this tournament.'],
  [/TOURNAMENT_FULL|SPOTS_FULL/i, 'This tournament is full.'],
  [/TOURNAMENT_CLOSED|TOURNAMENT_NOT_OPEN|REGISTRATION_CLOSED/i, 'Registration for this tournament is closed.'],
  [/TOURNAMENT_NOT_FOUND/i, 'That tournament no longer exists.'],
  [/TEAMMATE_BUSY/i, 'That player is already in this tournament.'],
  [/ENTRY_NOT_FOUND/i, 'That team entry no longer exists.'],
  [/ENTRY_NOT_PENDING/i, 'That team invite is no longer open.'],
  [/ENTRY_EXPIRED/i, 'This team invite has expired. Decline the invite to refund the captain, then try again.'],
  [/ONLY_TEAMMATE/i, 'Only the invited teammate can answer this invite.'],
  [/ONLY_CAPTAIN/i, 'Only the team captain can do that.'],
  [/DISPUTE_WINDOW_CLOSED/i, 'The 10:00 AI score dispute window has ended. The match was finalized.'],
  [/BLIND_WINDOW_CLOSED/i, 'The 10:00 blind submission window has closed.'],
];

/** Turn raw PostgREST / PL/pgSQL error text into a short, friendly message. */
export function backendErrorMessage(error: unknown): string {
  const raw =
    typeof error === 'string'
      ? error
      : error && typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message ?? '')
        : '';
  for (const [pattern, friendly] of ERROR_MESSAGES) {
    if (pattern.test(raw)) return friendly;
  }
  return raw || 'Something went wrong. Try again.';
}

function fail(error: unknown): never {
  throw new BackendError('BACKEND_ERROR', backendErrorMessage(error));
}

function rpcError(error: unknown): never {
  const raw =
    error && typeof error === 'object' && 'message' in error
      ? String((error as { message?: unknown }).message ?? '')
      : String(error ?? '');
  const codeMatch = raw.match(/[A-Z][A-Z0-9_]{3,}/);
  throw new BackendError(codeMatch ? codeMatch[0] : 'BACKEND_ERROR', backendErrorMessage(raw));
}

function client() {
  if (!supabase) throw new BackendError('NOT_CONFIGURED', 'Supabase is not configured.');
  return supabase;
}

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

export async function getSession(): Promise<Session | null> {
  if (!supabase) return null;
  const { data, error } = await supabase.auth.getSession();
  if (error) return null;
  return data.session ?? null;
}

export async function signUpWithEmail(
  email: string,
  password: string,
  username: string,
): Promise<{ session: Session | null; needsConfirmation: boolean; user: User | null }> {
  const sb = client();
  const cleanUsername = username.trim().toLowerCase();
  const { data, error } = await sb.auth.signUp({
    email: email.trim(),
    password,
    options: {
      data: { username: cleanUsername, display_name: cleanUsername },
      emailRedirectTo: originOrUndefined(),
    },
  });
  if (error) fail(error);
  return {
    session: data.session ?? null,
    user: data.user ?? null,
    needsConfirmation: !data.session,
  };
}

/** Re-send the signup confirmation email (hosted Auth requires email confirmation). */
export async function resendConfirmationEmail(email: string): Promise<void> {
  const sb = client();
  const { error } = await sb.auth.resend({
    type: 'signup',
    email: email.trim(),
    options: { emailRedirectTo: originOrUndefined() },
  });
  if (error) fail(error);
}

export async function signInWithEmail(email: string, password: string): Promise<Session> {
  const sb = client();
  const { data, error } = await sb.auth.signInWithPassword({ email: email.trim(), password });
  if (error) fail(error);
  if (!data.session) throw new BackendError('AUTH_REQUIRED', 'Sign in failed. Check your email and password.');
  return data.session;
}

export async function signOutBackend(): Promise<void> {
  if (!supabase) return;
  await supabase.auth.signOut();
}

export function onAuthChange(callback: (session: Session | null) => void): () => void {
  if (!supabase) return () => undefined;
  const { data } = supabase.auth.onAuthStateChange((_event, session) => callback(session));
  return () => data.subscription.unsubscribe();
}

/* ------------------------------------------------------------------ */
/* Twitch OAuth account linking (Supabase Auth identities)             */
/* ------------------------------------------------------------------ */

/** Friendly message for an OAuth callback that came back with error parameters. */
export function authCallbackErrorMessage(): string | null {
  if (!authCallbackFailure) return null;
  const code = authCallbackFailure.code.toLowerCase();
  const description = authCallbackFailure.description;
  if (
    code === 'email_exists' ||
    /already (been )?registered|email.*(already )?(exists|in use)/i.test(description)
  ) {
    return 'This Twitch email already belongs to a VANTA account. Sign in with email and password, then use Connect with Twitch in your profile.';
  }
  if (
    code === 'identity_already_exists' ||
    code === 'identity_not_found' ||
    code === 'single_identity_not_deletable' ||
    /already linked to another/i.test(description)
  ) {
    return 'This Twitch account is already linked to another VANTA account. Use a different Twitch account.';
  }
  if (code === 'access_denied' || /denied|cancel/i.test(description)) {
    return 'Twitch sign-in was cancelled before it finished. Press Continue with Twitch to try again.';
  }
  if (/manual linking/i.test(description)) {
    return 'Twitch account linking is disabled on the server. Enable manual linking in Supabase Auth settings.';
  }
  return 'Twitch sign-in did not finish. Try again. If you already have a VANTA email account, sign in with email and use Connect with Twitch in your profile.';
}

/** True when the Supabase session carries a linked Twitch identity. */
export function sessionHasTwitchIdentity(session: Session | null | undefined): boolean {
  return Boolean(session?.user?.identities?.some((identity) => identity.provider === 'twitch'));
}

const TWITCH_PROVIDER_DISABLED_MESSAGE =
  'Twitch sign-in is not enabled on the server yet. Add your Twitch Client ID and Secret in Supabase Auth → Providers → Twitch, then try again.';

/**
 * Supabase Auth OAuth sends the whole tab to /auth/v1/authorize, so a disabled
 * Twitch provider would otherwise show a raw 400 JSON page. Ask the public auth
 * settings first and stop with an actionable message. Null means unknown: proceed.
 */
async function twitchProviderEnabled(): Promise<boolean | null> {
  if (!supabaseConfigured) return null;
  try {
    const response = await fetch(`${supabaseConfig.url}/auth/v1/settings`, {
      headers: { apikey: supabaseConfig.publishableKey },
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { external?: Record<string, boolean> };
    return typeof data.external?.twitch === 'boolean' ? data.external.twitch : null;
  } catch {
    return null;
  }
}

/** Supabase Auth manual link: adds a Twitch identity to the signed-in account. */
export async function linkTwitchAccount(): Promise<void> {
  const sb = client();
  if ((await twitchProviderEnabled()) === false) {
    throw new BackendError('TWITCH_OAUTH_DISABLED', TWITCH_PROVIDER_DISABLED_MESSAGE);
  }
  const origin = originOrUndefined();
  const { error } = await sb.auth.linkIdentity({
    provider: 'twitch',
    options: origin ? { redirectTo: `${origin}/play?twitch=linked` } : undefined,
  });
  if (error) {
    const raw = error.message ?? '';
    throw new BackendError(
      'TWITCH_LINK_FAILED',
      /manual linking/i.test(raw)
        ? 'Twitch account linking is disabled on the server. Enable manual linking in Supabase Auth settings.'
        : /provider is not enabled|unsupported provider/i.test(raw)
          ? TWITCH_PROVIDER_DISABLED_MESSAGE
          : backendErrorMessage(raw),
    );
  }
}

/** Supabase Auth OAuth sign-in with Twitch (new players / Twitch-first accounts). */
export async function signInWithTwitch(): Promise<void> {
  const sb = client();
  if ((await twitchProviderEnabled()) === false) {
    throw new BackendError('TWITCH_OAUTH_DISABLED', TWITCH_PROVIDER_DISABLED_MESSAGE);
  }
  const origin = originOrUndefined();
  const { error } = await sb.auth.signInWithOAuth({
    provider: 'twitch',
    // Land directly on /play so the OAuth hash is read before any route redirect.
    options: { redirectTo: origin ? `${origin}/play` : undefined },
  });
  if (error) {
    const raw = error.message ?? '';
    throw new BackendError(
      'TWITCH_OAUTH_FAILED',
      /provider is not enabled|unsupported provider/i.test(raw)
        ? TWITCH_PROVIDER_DISABLED_MESSAGE
        : backendErrorMessage(raw),
    );
  }
}

/** Invoke a Supabase Edge Function and surface its JSON error message. */
async function invokeFunction<T = Record<string, unknown>>(
  name: string,
  body: Record<string, unknown> = {},
): Promise<T> {
  const sb = client();
  let errorContext: Response | undefined;
  try {
    const res = await sb.functions.invoke(name, { body });
    if (res.error) {
      errorContext = (res.error as { context?: Response }).context;
      throw res.error;
    }
    return (res.data ?? {}) as T;
  } catch (error) {
    if (error instanceof BackendError) throw error;
    let message = '';
    let code = '';
    try {
      if (errorContext) {
        const bodyJson = (await errorContext.clone().json()) as Record<string, unknown>;
        message = typeof bodyJson.message === 'string' ? bodyJson.message : '';
        code = typeof bodyJson.error === 'string' ? bodyJson.error : '';
      }
    } catch {
      // Keep the generic message when the error body cannot be parsed.
    }
    throw new BackendError(
      code || 'FUNCTION_FAILED',
      message || backendErrorMessage(code) || 'That action failed. Try again.',
    );
  }
}

export interface TwitchSyncResult {
  ok: boolean;
  linked: boolean;
  profile?: {
    id: string;
    twitch_user_id: string;
    twitch_username: string;
    twitch_avatar_url: string | null;
    twitch_broadcaster_type: string | null;
    twitch_account_created_at: string | null;
    retention_days: number;
  };
}

/** Sync the linked Twitch Auth identity into profiles (verified via Twitch Helix). */
export function syncTwitchOauthProfile(): Promise<TwitchSyncResult> {
  return invokeFunction<TwitchSyncResult>('sync-twitch-oauth-profile', {});
}

export interface LiveReadyResult {
  ok: boolean;
  both_live: boolean;
  already_live?: boolean;
  status?: string;
  match_started_at?: string;
  side?: 'p1' | 'p2';
  message?: string;
  warnings?: string[];
}

/** Ready live check: verifies the caller is live on Twitch, starts the match once both are live. */
export function verifyLiveReady(matchId: string): Promise<LiveReadyResult> {
  return invokeFunction<LiveReadyResult>('verify-live-ready', { match_id: matchId });
}

/** Clean up EventSub subscriptions + generate VOD jump links for a match. */
export function generateMatchVods(matchId: string): Promise<{ ok: boolean; match_id: string }> {
  return invokeFunction<{ ok: boolean; match_id: string }>('generate-match-vods', { match_id: matchId });
}

/** Staff-only Twitch verification + disconnect review rows (match_twitch_review view). */
export interface TwitchReviewMatch {
  id: string;
  game_id: string;
  game_title: string;
  format: string;
  format_name: string | null;
  status: BackendMatchStatus;
  entry_fee: number;
  prize_pool: number;
  platform_fee_pct: number;
  player_a: string | null;
  player_b: string | null;
  player1_username: string | null;
  player2_username: string | null;
  player1_gamertags: Record<string, unknown> | null;
  player2_gamertags: Record<string, unknown> | null;
  p1_twitch_username: string | null;
  p2_twitch_username: string | null;
  p1_twitch_user_id: string | null;
  p2_twitch_user_id: string | null;
  p1_twitch_broadcaster_type: string | null;
  p2_twitch_broadcaster_type: string | null;
  p1_twitch_account_created_at: string | null;
  p2_twitch_account_created_at: string | null;
  player_a_score: number | null;
  player_b_score: number | null;
  winner_id: string | null;
  rules_json: Record<string, unknown> | null;
  match_started_at: string | null;
  match_ended_at: string | null;
  match_deadline: string | null;
  dispute_status: string;
  dispute_reason: string | null;
  admin_notes: string | null;
  disputed_at: string | null;
  p1_stream_id: string | null;
  p1_stream_started_at: string | null;
  p1_game_name: string | null;
  p1_stream_title: string | null;
  p1_vod_url: string | null;
  p1_vod_start_timestamp: string | null;
  p1_vod_end_timestamp: string | null;
  p1_vod_duration: string | null;
  p1_has_muted_audio: boolean | null;
  p1_eventsub_id: string | null;
  p1_disconnected_at: string | null;
  p2_stream_id: string | null;
  p2_stream_started_at: string | null;
  p2_game_name: string | null;
  p2_stream_title: string | null;
  p2_vod_url: string | null;
  p2_vod_start_timestamp: string | null;
  p2_vod_end_timestamp: string | null;
  p2_vod_duration: string | null;
  p2_has_muted_audio: boolean | null;
  p2_eventsub_id: string | null;
  p2_disconnected_at: string | null;
  dispute_id: string | null;
  dispute_state: string | null;
  dispute_resolution: string | null;
  dispute_resolution_note: string | null;
  dispute_opened_at: string | null;
  created_at: string;
  updated_at: string | null;
}

export async function fetchTwitchReviewMatches(limit = 50): Promise<TwitchReviewMatch[]> {
  const sb = client();
  const { data, error } = await sb
    .from('match_twitch_review')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) {
    const raw = String((error as { message?: unknown }).message ?? '');
    if (/match_twitch_review|relation .* does not exist|schema cache/i.test(raw)) {
      throw new BackendError(
        'MIGRATION_REQUIRED',
        'Twitch review is not set up on the database yet. Apply migration 20261224000002_twitch_oauth_tracking.sql.',
      );
    }
    fail(error);
  }
  return (data ?? []) as TwitchReviewMatch[];
}

/** Staff resolution of a real (Supabase) dispute case through admin-disputes. */
export async function resolveBackendDispute(
  disputeId: string,
  action: 'award_a' | 'award_b' | 'void_refund',
  reason: string,
): Promise<void> {
  await invokeFunction('admin-disputes', { id: disputeId, action, reason });
}

/* ------------------------------------------------------------------ */
/* Profile (own row; public fields come back joined in `app_matches`)  */
/* ------------------------------------------------------------------ */

function normalizeProfile(row: Record<string, unknown>): BackendProfile {
  return {
    id: String(row.id ?? ''),
    username: String(row.username ?? 'player'),
    display_name: strOrNull(row.display_name),
    avatar_url: strOrNull(row.avatar_url),
    account_level: num(row.account_level, 1),
    mmr_rating: num(row.mmr_rating, 1000),
    twitch_username: strOrNull(row.twitch_username),
    in_game_gamertag: strOrNull(row.in_game_gamertag),
    twitch_user_id: strOrNull(row.twitch_user_id),
    twitch_avatar_url: strOrNull(row.twitch_avatar_url),
    twitch_broadcaster_type: strOrNull(row.twitch_broadcaster_type),
    twitch_account_created_at: strOrNull(row.twitch_account_created_at),
    kick_username: strOrNull(row.kick_username),
    referred_by: strOrNull(row.referred_by),
    role: String(row.role ?? 'player'),
    staff_status: String(row.staff_status ?? 'active'),
    skill_rating: num(row.skill_rating, 1000),
    wins: num(row.wins),
    losses: num(row.losses),
    account_status: String(row.account_status ?? 'active'),
    created_at: String(row.created_at ?? new Date().toISOString()),
    launch_stream_test_passed_at: strOrNull(row.launch_stream_test_passed_at),
    launch_checklist_dismissed_at: strOrNull(row.launch_checklist_dismissed_at),
    onboarding_completed: row.onboarding_completed === true,
    accepted_terms_version: strOrNull(row.accepted_terms_version),
    accepted_terms_at: strOrNull(row.accepted_terms_at),
    date_of_birth: strOrNull(row.date_of_birth),
    phone: strOrNull(row.phone),
    legal_first_name: strOrNull(row.legal_first_name),
    legal_last_name: strOrNull(row.legal_last_name),
    verified_legal_name: strOrNull(row.verified_legal_name),
    residential_address: strOrNull(row.residential_address),
    residential_city: strOrNull(row.residential_city),
    residential_state: strOrNull(row.residential_state),
    residential_zip: strOrNull(row.residential_zip),
  };
}

const PROFILE_COLUMNS_LEGACY =
  'id, username, display_name, avatar_url, account_level, mmr_rating, twitch_username, kick_username, referred_by, role, staff_status, skill_rating, wins, losses, account_status, created_at';
const PROFILE_COLUMNS_TWITCH = `${PROFILE_COLUMNS_LEGACY}, twitch_user_id, twitch_avatar_url, twitch_broadcaster_type, twitch_account_created_at`;
const PROFILE_COLUMNS = `${PROFILE_COLUMNS_TWITCH}, in_game_gamertag`;
const PROFILE_COLUMNS_LAUNCH = `${PROFILE_COLUMNS}, launch_stream_test_passed_at, launch_checklist_dismissed_at`;
// Onboarding status columns only — raw e-sign fields are never selected for the player app.
const PROFILE_COLUMNS_ONBOARDING = `${PROFILE_COLUMNS_LAUNCH}, onboarding_completed, accepted_terms_version, accepted_terms_at, date_of_birth, phone, legal_first_name, legal_last_name, verified_legal_name, residential_address, residential_city, residential_state, residential_zip`;
let profileColumnsTier: 0 | 1 | 2 | 3 | 4 | null = null;

/** True when PostgREST reports a missing column (migration not applied yet). */
function isMissingColumnError(error: unknown): boolean {
  const raw =
    error && typeof error === 'object' && 'message' in error
      ? String((error as { message?: unknown }).message ?? '')
      : '';
  const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
  return code === '42703' || /column .* does not exist/i.test(raw) || /could not find the .* column .* in the schema cache/i.test(raw);
}

export async function fetchMyProfile(userId: string): Promise<BackendProfile | null> {
  const sb = client();
  const tiers = [
    PROFILE_COLUMNS_ONBOARDING,
    PROFILE_COLUMNS_LAUNCH,
    PROFILE_COLUMNS,
    PROFILE_COLUMNS_TWITCH,
    PROFILE_COLUMNS_LEGACY,
  ] as const;
  let start = profileColumnsTier ?? 0;
  let { data, error } = await sb.from('profiles').select(tiers[start]).eq('id', userId).maybeSingle();
  while (error && isMissingColumnError(error) && start < tiers.length - 1) {
    // Graceful fallback: drop launch-checklist columns, then gamertag, then Twitch columns, if a migration is not applied yet.
    start += 1;
    ({ data, error } = await sb.from('profiles').select(tiers[start]).eq('id', userId).maybeSingle());
  }
  if (!error) {
    profileColumnsTier = start as 0 | 1 | 2 | 3 | 4;
  }
  if (error) fail(error);
  return data ? normalizeProfile(data as unknown as Record<string, unknown>) : null;
}

/* ------------------------------------------------------------------ */
/* Wallet + ledger                                                     */
/* ------------------------------------------------------------------ */

function normalizeWallet(row: Record<string, unknown>): BackendWallet {
  const playCredits = num(row.play_credits_balance);
  const available = num(row.available_balance);
  const unplayedDeposit = num(row.unplayed_deposit_balance);
  const w9Raw = row.w9_status;
  const w9Status =
    w9Raw === 'verified' || w9Raw === 'pending' || w9Raw === 'not_required'
      ? w9Raw
      : undefined;
  const signedRaw = row.w9_signed_at;
  const signedAtMs =
    typeof signedRaw === 'string' && Number.isFinite(Date.parse(signedRaw))
      ? Date.parse(signedRaw)
      : typeof signedRaw === 'number' && Number.isFinite(signedRaw)
        ? signedRaw
        : null;
  return {
    user_id: String(row.user_id ?? ''),
    play_credits_balance: playCredits,
    referral_play_credits: num(row.referral_play_credits, playCredits),
    available_balance: available,
    withdrawable_balance: num(row.withdrawable_balance, available),
    pending_ach_balance: num(row.pending_ach_balance),
    unplayed_deposit_balance: unplayedDeposit,
    playable_balance: num(row.playable_balance, playCredits + available + unplayedDeposit),
    locked_escrow_balance: num(row.locked_escrow_balance),
    currency: String(row.currency ?? 'USD'),
    withdrawals_this_month: num(row.withdrawals_this_month),
    withdrawal_month_key: String(row.withdrawal_month_key ?? ''),
    total_deposits: num(row.total_deposits),
    total_deposits_current_year: num(row.total_deposits_current_year),
    total_entry_fees_paid: num(row.total_entry_fees_paid),
    total_gross_winnings: num(row.total_gross_winnings),
    annual_net_winnings: num(row.annual_net_winnings),
    ...(w9Status ? { w9_status: w9Status } : {}),
    w9_signed_at: signedAtMs !== null ? new Date(signedAtMs).toISOString() : null,
    w9_signed_ip: strOrNull(row.w9_signed_ip),
    w9_legal_name: strOrNull(row.w9_legal_name),
    w9_business_name: strOrNull(row.w9_business_name),
    w9_tax_classification: strOrNull(row.w9_tax_classification),
    w9_address: strOrNull(row.w9_address),
    w9_tin_last4: strOrNull(row.w9_tin_last4),
  };
}

export async function fetchMyWallet(userId: string): Promise<BackendWallet | null> {
  const sb = client();
  const { data, error } = await sb
    .from('wallets')
    .select(
      'user_id, play_credits_balance, available_balance, pending_ach_balance, unplayed_deposit_balance, playable_balance, withdrawable_balance, referral_play_credits, locked_escrow_balance, currency, withdrawals_this_month, withdrawal_month_key, total_deposits, total_deposits_current_year, total_entry_fees_paid, total_gross_winnings, annual_net_winnings, w9_status, w9_signed_at, w9_signed_ip, w9_legal_name, w9_business_name, w9_tax_classification, w9_address, w9_tin_last4',
    )
    .eq('user_id', userId)
    .maybeSingle();
  if (error) fail(error);
  return data ? normalizeWallet(data as Record<string, unknown>) : null;
}

export async function fetchMyLedger(userId: string, limit = 200): Promise<BackendLedgerRow[]> {
  const sb = client();
  const { data, error } = await sb
    .from('ledger_transactions')
    .select('id, user_id, type, amount, status, reference, title, detail, metadata, created_at, posted_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) fail(error);
  return (data ?? []).map((raw) => {
    const row = raw as Record<string, unknown>;
    return {
      id: String(row.id ?? ''),
      user_id: String(row.user_id ?? ''),
      type: String(row.type ?? 'adjustment'),
      amount: num(row.amount),
      status: String(row.status ?? 'posted'),
      reference: strOrNull(row.reference),
      title: strOrNull(row.title),
      detail: strOrNull(row.detail),
      metadata: (row.metadata as Record<string, unknown> | null) ?? null,
      created_at: String(row.created_at ?? ''),
      posted_at: strOrNull(row.posted_at),
    };
  });
}

export interface DepositRequestResult {
  ledgerId: string;
  reference: string;
  method: 'gocardless_ach' | 'card';
  amount: number;
  fee: number;
  total: number;
  status: string;
  createdAt: number;
  clearsAt: number;
}

/** Authoritative live deposit approval RPC. Re-checks the signed receipt + live switches server-side. */
export async function requestDeposit(input: {
  method: 'gocardless_ach' | 'card';
  amount: number;
}): Promise<DepositRequestResult> {
  const sb = client();
  const { data, error } = await sb.rpc('request_deposit', {
    p_method: input.method === 'card' ? 'card' : 'ach',
    p_amount_cents: Math.round(input.amount * 100),
  });
  if (error) rpcError(error);
  const row = (data ?? {}) as Record<string, unknown>;
  const reference = strOrNull(row.reference);
  if (!reference) {
    throw new BackendError('BACKEND_ERROR', 'The server did not confirm this deposit. Check your wallet history before you try again.');
  }
  const now = Date.now();
  return {
    ledgerId: String(row.ledger_id ?? ''),
    reference,
    method: row.method === 'card' ? 'card' : 'gocardless_ach',
    amount: num(row.amount),
    fee: num(row.fee),
    total: num(row.total, num(row.amount)),
    status: String(row.status ?? 'pending'),
    createdAt: num(row.created_ms, now),
    clearsAt: num(row.clears_at_ms, now + (row.method === 'card' ? 2 : 5) * 24 * 60 * 60 * 1000),
  };
}

export interface CardCheckoutSession {
  checkoutId: string;
  url: string;
}

/** Start a real Polar hosted card checkout for a pending live card deposit hold. */
export async function createCardCheckout(ledgerId: string): Promise<CardCheckoutSession> {
  const sb = client();
  let errorContext: Response | undefined;
  try {
    const res = await sb.functions.invoke('polar-card-checkout', { body: { ledger_id: ledgerId } });
    if (res.error) {
      errorContext = (res.error as { context?: Response }).context;
      throw res.error;
    }
    const data = (res.data ?? {}) as Record<string, unknown>;
    const url = typeof data.url === 'string' ? data.url : '';
    if (!/^https?:\/\//i.test(url)) {
      throw new BackendError('CARD_PROCESSOR_ERROR', 'Card checkout did not return a secure checkout link.');
    }
    return { checkoutId: String(data.checkout_id ?? ''), url };
  } catch (error) {
    if (error instanceof BackendError) throw error;
    let message = '';
    let code = '';
    try {
      if (errorContext) {
        const body = (await errorContext.clone().json()) as Record<string, unknown>;
        message = typeof body.message === 'string' ? body.message : '';
        code = typeof body.error === 'string' ? body.error : '';
      }
    } catch {
      // Keep the generic message when the error body cannot be parsed.
    }
    throw new BackendError(
      code || 'CARD_CHECKOUT_FAILED',
      message || 'Card checkout could not start. Try again in a moment.',
    );
  }
}

export interface WithdrawalRequestResult {
  id: string;
  method: 'paypal' | 'venmo';
  destination: string;
  amount: number;
  fee: number;
  net: number;
  status: string;
  createdAt: number;
}

/** Authoritative live withdrawal request RPC (request_withdrawal): gates geo, debits wallet, writes ledger + log. */
export async function requestWithdrawal(input: {
  method: 'paypal' | 'venmo';
  destination: string;
  amount: number;
}): Promise<WithdrawalRequestResult> {
  const sb = client();
  const { data, error } = await sb.rpc('request_withdrawal', {
    p_method: input.method,
    p_destination: input.destination.trim(),
    p_amount: input.amount,
  });
  if (error) rpcError(error);
  const row = (data ?? {}) as Record<string, unknown>;
  const id = strOrNull(row.id);
  if (!id) {
    throw new BackendError('BACKEND_ERROR', 'The server did not confirm this withdrawal request. Check your wallet history before you try again.');
  }
  const parsed = Date.parse(String(row.created_at ?? ''));
  return {
    id,
    method: row.method === 'venmo' ? 'venmo' : 'paypal',
    destination: String(row.destination ?? input.destination),
    amount: num(row.amount, input.amount),
    fee: num(row.fee),
    net: num(row.net, input.amount),
    status: String(row.status ?? 'pending_review'),
    createdAt: Number.isFinite(parsed) ? parsed : Date.now(),
  };
}

export interface DepositQuote {
  method: 'gocardless_ach' | 'card';
  amount: number;
  fee: number;
  total: number;
  minDeposit: number;
  maxDeposit: number;
  achFeePct: number;
  achFeeCap: number;
}

/** Server quote for live deposits: current limits and exact ACH fee/total math. */
export async function fetchDepositQuote(
  method: 'gocardless_ach' | 'card',
  amount: number,
): Promise<DepositQuote> {
  const sb = client();
  const { data, error } = await sb.rpc('quote_deposit', {
    p_method: method === 'card' ? 'card' : 'ach',
    p_amount: Number.isFinite(amount) && amount > 0 ? amount : 0,
  });
  if (error) rpcError(error);
  const row = (data ?? {}) as Record<string, unknown>;
  return {
    method: row.method === 'card' ? 'card' : 'gocardless_ach',
    amount: num(row.amount),
    fee: num(row.fee),
    total: num(row.total),
    minDeposit: num(row.min_deposit),
    maxDeposit: num(row.max_deposit),
    achFeePct: num(row.ach_fee_pct),
    achFeeCap: num(row.ach_fee_cap),
  };
}

export interface WithdrawalQuote {
  amount: number;
  /** W-9 legal name when on file, otherwise the live profile display name/username. */
  legalName: string;
  fee: number;
  net: number;
  minWithdrawal: number;
  extraWithdrawalFee: number;
  /** NULL means unlimited (VIP perk). */
  allowance: number | null;
  freeRemaining: number | null;
  usedThisMonth: number;
  availableBalance: number;
  playCreditsBalance: number;
  isVip: boolean;
  taxYear: number;
  w9Threshold: number;
  netWinnings: number;
  affiliateCommissions: number;
  /** Creator Partner 2% cash commission YTD (included in affiliateCommissions). */
  creatorCommissionsYtd: number;
  /** Creator Partner 2% cash currently inside Available Cash (0x play-through). */
  creatorCommissionCash: number;
  w9OnFile: boolean;
  w9Required: boolean;
}

/** Server quote for live withdrawals: current limits, fee, allowance, wallet balance and W-9 state. */
export async function fetchWithdrawalQuote(amount: number): Promise<WithdrawalQuote> {
  const sb = client();
  const { data, error } = await sb.rpc('quote_withdrawal', {
    p_amount: Number.isFinite(amount) && amount > 0 ? amount : 0,
  });
  if (error) rpcError(error);
  const row = (data ?? {}) as Record<string, unknown>;
  const allowanceRaw = row.allowance;
  const freeRaw = row.free_remaining;
  return {
    amount: num(row.amount),
    legalName: String(row.legal_name ?? ''),
    fee: num(row.fee),
    net: num(row.net),
    minWithdrawal: num(row.min_withdrawal),
    extraWithdrawalFee: num(row.extra_withdrawal_fee),
    allowance: allowanceRaw == null ? null : num(allowanceRaw),
    freeRemaining: freeRaw == null ? null : num(freeRaw),
    usedThisMonth: num(row.used_this_month),
    availableBalance: num(row.available_balance),
    playCreditsBalance: num(row.play_credits_balance),
    isVip: row.is_vip === true,
    taxYear: num(row.tax_year, new Date().getFullYear()),
    w9Threshold: num(row.w9_threshold, 2000),
    netWinnings: num(row.net_winnings),
    affiliateCommissions: num(row.affiliate_commissions),
    creatorCommissionsYtd: num(row.creator_commissions),
    creatorCommissionCash: num(row.creator_commission_cash),
    w9OnFile: row.w9_on_file === true,
    w9Required: row.w9_required === true,
  };
}

export interface MyW9Input {
  legalName: string;
  businessName?: string;
  taxClassification?: string;
  address: string;
  tinLast4: string;
  entityType?: 'individual' | 'business';
  signature?: string;
  esignConsent?: boolean;
  signerIp?: string;
}

/** Submit or update the signed-in player's electronic Form W-9 (last 4 digits only). */
export async function submitMyW9(input: MyW9Input): Promise<void> {
  const sb = client();
  const { error } = await sb.rpc('submit_my_w9', {
    p_legal_name: input.legalName.trim(),
    p_address: input.address.trim(),
    p_tin_last4: input.tinLast4.trim(),
    p_entity_type: input.entityType === 'business' ? 'business' : 'individual',
    p_business_name: input.businessName?.trim() || null,
    p_tax_classification: input.taxClassification?.trim() || input.entityType || 'individual',
    p_signature: input.signature?.trim() || input.legalName.trim(),
    p_esign_consent: input.esignConsent !== false,
    p_signer_ip: input.signerIp?.trim() || null,
  });
  if (error) rpcError(error);
}

/** Owner-only: update platform_settings.irs_w9_threshold and write IRS_THRESHOLD_UPDATED audit log. */
export async function saveIrsW9Threshold(threshold: number, reason: string): Promise<void> {
  const sb = client();
  const { error } = await sb.rpc('set_irs_w9_threshold', {
    p_threshold: threshold,
    p_reason: reason,
  });
  if (error) rpcError(error);
}

/** Public active Terms & Skill-Gaming Rules (empty content until the Owner publishes). */
export async function fetchPublicTerms(): Promise<PublicTerms> {
  const sb = client();
  const { data, error } = await sb.rpc('get_public_terms');
  if (error) fail(error);
  const row = (data ?? {}) as Record<string, unknown>;
  return {
    version: strOrNull(row.terms_version) ?? strOrNull(row.version) ?? '1.0',
    content: typeof row.terms_content === 'string' ? row.terms_content : typeof row.content === 'string' ? row.content : '',
    updatedAt: strOrNull(row.terms_updated_at) ?? strOrNull(row.updated_at),
  };
}

/** Complete the 2-Step Pre-Play Onboarding Gate + capture the electronic signature record. */
export async function completeProfileOnboarding(input: PrePlayOnboardingInput): Promise<BackendProfile | null> {
  const sb = client();
  const { data, error } = await sb.rpc('complete_preplay_onboarding', {
    p_display_name: input.displayName.trim(),
    p_date_of_birth: input.dateOfBirth.trim(),
    p_legal_first_name: input.legalFirstName.trim(),
    p_legal_last_name: input.legalLastName.trim(),
    p_street: input.street.trim(),
    p_city: input.city.trim(),
    p_state: input.state.trim().toUpperCase(),
    p_zip: input.zip.trim(),
    p_phone: input.phone.trim(),
    p_signature: input.signature.trim(),
    p_esign_consent: input.termsAgreed === true,
  });
  if (error) rpcError(error);
  const row = (data ?? {}) as Record<string, unknown>;
  const profileRow = (row.profile ?? row) as Record<string, unknown>;
  return normalizeProfile(profileRow);
}

/** Owner-only: publish Terms & Skill-Gaming Rules and append an immutable audit log row. */
export async function savePlatformTerms(version: string, content: string, reason: string): Promise<PublicTerms> {
  const sb = client();
  const { data, error } = await sb.rpc('set_platform_terms', {
    p_version: version.trim(),
    p_content: content.trim(),
    p_reason: reason.trim(),
  });
  if (error) rpcError(error);
  const row = (data ?? {}) as Record<string, unknown>;
  return {
    version: strOrNull(row.terms_version) ?? strOrNull(row.version) ?? version.trim(),
    content: typeof row.terms_content === 'string' ? row.terms_content : content.trim(),
    updatedAt: strOrNull(row.terms_updated_at) ?? strOrNull(row.updated_at),
  };
}

/** Staff-only (Owner, Manager, HR, Support) electronic signature verification record. */
export async function fetchStaffPlayerTermsEsign(playerId: string): Promise<TermsEsignStaffRecord | null> {
  const sb = client();
  const { data, error } = await sb.rpc('staff_get_player_terms_esign', { p_player_id: playerId });
  if (error) rpcError(error);
  return data ? (data as TermsEsignStaffRecord) : null;
}

export interface CardSettlementResult {
  ledgerId: string;
  status: string;
  amount: number;
  reference: string | null;
  availableBalance: number;
  postedAt: string | null;
}

/** Settle a pending live card deposit hold and move its credit into Available Cash. */
export async function settleCardDeposit(ledgerId: string): Promise<CardSettlementResult> {
  const sb = client();
  const { data, error } = await sb.rpc('settle_card_deposit', { p_ledger_id: ledgerId });
  if (error) rpcError(error);
  const row = (data ?? {}) as Record<string, unknown>;
  const status = String(row.status ?? '');
  if (status !== 'posted') {
    throw new BackendError('BACKEND_ERROR', 'The server did not confirm this card deposit settlement. Refresh your wallet and try again.');
  }
  return {
    ledgerId: String(row.ledger_id ?? ledgerId),
    status,
    amount: num(row.amount),
    reference: strOrNull(row.reference),
    availableBalance: num(row.available_balance),
    postedAt: strOrNull(row.posted_at),
  };
}

export interface PendingCardHold {
  ledgerId: string;
  userId: string;
  username: string;
  amount: number;
  reference: string | null;
  createdAt: string;
}

/** Staff queue: pending live card deposit holds that await settlement into Available Cash. */
export async function fetchPendingCardDeposits(): Promise<PendingCardHold[]> {
  const sb = client();
  const { data, error } = await sb.rpc('list_pending_card_deposits');
  if (error) rpcError(error);
  const rows = Array.isArray(data) ? data : [];
  return rows.map((raw) => {
    const row = raw as Record<string, unknown>;
    return {
      ledgerId: String(row.ledger_id ?? ''),
      userId: String(row.user_id ?? ''),
      username: String(row.username ?? 'Player'),
      amount: num(row.amount),
      reference: strOrNull(row.reference),
      createdAt: String(row.created_at ?? ''),
    };
  });
}

const LEDGER_TX_TYPE: Record<string, TxType> = {
  deposit_gocardless: 'deposit',
  deposit_card: 'deposit',
  withdrawal_request: 'withdrawal',
  withdrawal_payout: 'withdrawal',
  entry_lock: 'entry',
  refund: 'refund',
  prize_payout: 'winnings',
  platform_fee: 'fee',
  ach_fee: 'fee',
  affiliate_commission: 'commission',
  vip_cashback: 'cashback',
  vip_subscription: 'vip',
  adjustment: 'adjustment',
  false_report_penalty: 'false_report_penalty',
  ban_forfeiture: 'ban_forfeiture',
};

const LEDGER_STATUS: Record<string, TxStatus> = {
  posted: 'Completed',
  pending: 'Pending ACH',
  voided: 'Voided',
  rejected: 'Rejected',
};

export function walletToState(wallet: BackendWallet | null): WalletState | null {
  if (!wallet) return null;
  const signedRaw = wallet.w9_signed_at;
  const signedAt =
    typeof signedRaw === 'string' && Number.isFinite(Date.parse(signedRaw))
      ? Date.parse(signedRaw)
      : signedRaw && Number.isFinite(Number(signedRaw))
        ? Number(signedRaw)
        : null;
  const unplayedDeposit = wallet.unplayed_deposit_balance ?? 0;
  const playCredits = wallet.play_credits_balance;
  const available = wallet.available_balance;
  const totalGross = wallet.total_gross_winnings ?? 0;
  const totalFees = wallet.total_entry_fees_paid ?? 0;
  return {
    playCredits,
    referralPlayCredits: wallet.referral_play_credits ?? playCredits,
    available,
    withdrawableBalance: wallet.withdrawable_balance ?? available,
    pendingAch: wallet.pending_ach_balance,
    unplayedDeposit,
    unplayedDepositBalance: unplayedDeposit,
    playableBalance: wallet.playable_balance ?? playCredits + available + unplayedDeposit,
    totalDeposits: wallet.total_deposits ?? 0,
    totalDepositsCurrentYear: wallet.total_deposits_current_year ?? 0,
    totalEntryFeesPaid: totalFees,
    totalGrossWinnings: totalGross,
    annualNetWinnings: wallet.annual_net_winnings ?? round2(totalGross - totalFees),
    w9Status: wallet.w9_status ?? 'not_required',
    w9SignedAt: signedAt,
    w9SignedIp: wallet.w9_signed_ip ?? null,
    w9LegalName: wallet.w9_legal_name ?? null,
    w9BusinessName: wallet.w9_business_name ?? null,
    w9TaxClassification: wallet.w9_tax_classification ?? null,
    w9Address: wallet.w9_address ?? null,
    w9TinLast4: wallet.w9_tin_last4 ?? null,
    withdrawalsThisMonth: wallet.withdrawals_this_month,
    withdrawalMonthKey: wallet.withdrawal_month_key,
  };
}

/** Map Supabase ledger rows onto the existing Wallet page `Transaction` shape. */
export function ledgerToTransactions(rows: BackendLedgerRow[]): Transaction[] {
  return rows.map((row) => {
    const created = Date.parse(row.created_at);
    const type = LEDGER_TX_TYPE[row.type] ?? 'adjustment';
    const meta = row.metadata ?? {};
    // Pending rows carry the exact UI status for their rail (ACH, card hold, withdrawal review).
    const status: TxStatus =
      row.status === 'pending'
        ? row.type === 'withdrawal_request'
          ? 'Pending Review'
          : row.type === 'deposit_card'
            ? 'Card Verification / Hold'
            : 'Pending ACH'
        : (LEDGER_STATUS[row.status] ?? 'Completed');
    const bucketRaw = meta.bucket ?? meta.destination ?? meta.source;
    const bucket =
      bucketRaw === 'play_credits' || bucketRaw === 'available_cash' || bucketRaw === 'pending_ach'
        ? (bucketRaw as Transaction['bucket'])
        : undefined;
    const depositRaw = meta.deposit_method;
    const depositMethod =
      depositRaw === 'card' ? ('card' as const) : depositRaw === 'gocardless_ach' ? ('gocardless_ach' as const) : undefined;
    const clearsRaw = meta.clears_at_ms;
    const clearsAt = typeof clearsRaw === 'number' && Number.isFinite(clearsRaw) ? clearsRaw : undefined;
    const eventType =
      row.type === 'deposit_gocardless' || row.type === 'deposit_card'
        ? ('deposit' as const)
        : row.type === 'ach_fee'
          ? ('processor_fee' as const)
          : row.type === 'entry_lock'
            ? ('match_entry' as const)
            : row.type === 'prize_payout'
              ? ('match_win' as const)
              : row.type === 'platform_fee'
                ? ('platform_fee' as const)
                : row.type === 'withdrawal_request' || row.type === 'withdrawal_payout'
                  ? ('withdrawal' as const)
                  : undefined;
    return {
      id: row.id,
      type,
      ...(eventType ? { eventType } : {}),
      title: row.title || row.type.replace(/_/g, ' '),
      detail: row.detail || '',
      amount: row.amount,
      status,
      createdAt: Number.isFinite(created) ? created : Date.now(),
      reference: row.reference ?? undefined,
      bucket,
      ...(depositMethod ? { depositMethod } : {}),
      ...(clearsAt ? { clearsAt } : {}),
    };
  });
}

/* ------------------------------------------------------------------ */
/* In-house geo verification, live state permissions & compliance logs */
/* ------------------------------------------------------------------ */

export type GeoAction =
  | 'login'
  | 'deposit'
  | 'withdraw'
  | 'create_h2h'
  | 'accept_h2h'
  | 'enter_tournament'
  | 'free_tournament'
  | 'gps_verification';

export type GeoKind = 'deposit' | 'withdrawal' | 'paid_h2h' | 'paid_tournament' | 'free_tournament' | 'login';

export interface GeoCheckResult {
  allowed: boolean;
  approved: boolean;
  reason: string | null;
  message: string;
  state: string | null;
  kind: string;
  action_type?: string;
  site_access?: boolean;
  modes?: LiveModes;
  status_badge?: string;
  receipt_id?: string | null;
  geo_receipt_id?: string | null;
  expires_at?: string | null;
  status?: string;
  vpn_detected?: boolean;
  block_reason?: string | null;
  raw_coordinates_stored?: boolean;
  compliance_log?: Record<string, unknown> | null;
}

/**
 * Run the 100% in-house geo-check before any money-moving RPC. In live mode the
 * consent modal + browser geolocation run first (never before explicit consent)
 * and the returned signed 24h receipt satisfies the server-side gate.
 */
export async function runGeoCheck(input: {
  action: GeoAction;
  actionType?: string;
  kind: GeoKind;
  poolMode?: 'dynamic' | 'guaranteed';
}): Promise<GeoCheckResult> {
  const actionType = input.actionType ?? (input.kind === 'deposit'
    ? 'deposit'
    : input.kind === 'withdrawal'
      ? 'withdrawal'
      : input.kind === 'paid_h2h'
        ? 'paid_h2h_match'
        : input.kind === 'paid_tournament'
          ? 'paid_tournament'
          : input.kind === 'free_tournament'
            ? 'free_tournament'
            : 'login');
  const needsFreshReceipt = input.kind !== 'free_tournament';
  // Mandatory real-time gate: every paid/financial action runs a brand-new geo
  // check (consent + native GPS pop-up) right before the RPC executes.
  const outcome = await requestGeoVerification({
    action: input.action,
    action_type: actionType,
    kind: input.kind,
    poolMode: input.poolMode ?? 'dynamic',
    force: needsFreshReceipt,
  });
  if (outcome.declined) {
    throw new BackendError(
      'GEO_CONSENT_DECLINED',
      'Location verification was declined. Free ($0) Tournaments are still available where permitted.',
    );
  }
  if (outcome.allowed !== true || outcome.approved !== true) {
    const reason = outcome.reason ?? '';
    let code = 'GEO_CHECK_FAILED';
    if (reason === 'state' || reason === 'country') {
      code =
        outcome.site_blocked || outcome.title === 'Region Restricted' || reason === 'country'
          ? 'REGION_RESTRICTED'
          : 'STATE_MODE_LOCKED';
    } else if (reason === 'mode') {
      code = 'STATE_MODE_LOCKED';
    } else if (reason === 'timezone' || reason === 'gps_mismatch' || reason === 'region_mismatch' || reason === 'vpn') {
      code = 'VPN_DETECTED';
    } else if (reason === 'accuracy') {
      code = 'LOCATION_TOO_IMPRECISE';
    }
    throw new BackendError(code, outcome.message || 'Location check did not pass for this action.');
  }
  const receiptId = outcome.receipt_id ?? outcome.geo_receipt_id ?? null;
  if (needsFreshReceipt && !receiptId) {
    throw new BackendError(
      'GEO_CHECK_REQUIRED',
      'A fresh location receipt is required right before this action. Verify your location again.',
    );
  }
  return {
    allowed: true,
    approved: true,
    reason: null,
    message: outcome.message,
    state: outcome.state,
    kind: input.kind,
    action_type: actionType,
    site_access: outcome.site_access,
    modes: outcome.modes,
    status_badge: outcome.status_badge ?? '',
    receipt_id: receiptId,
    geo_receipt_id: receiptId,
    expires_at: outcome.expires_at ?? null,
    status: outcome.status ?? 'APPROVED',
    vpn_detected: outcome.vpn_detected === true,
    block_reason: outcome.block_reason ?? null,
    raw_coordinates_stored: false,
    compliance_log: outcome.compliance_log ?? null,
  };
}

export interface GeoEdgePayload {
  latitude?: number;
  longitude?: number;
  accuracy?: number;
  timezone?: string;
  consent_given: boolean;
  action?: string;
  action_type?: string;
  kind?: string;
  pool_mode?: 'dynamic' | 'guaranteed';
  demo_mode?: boolean;
  demo_scenario?: string;
}

export interface GeoEdgeResult {
  allowed: boolean;
  approved: boolean;
  reason: string | null;
  message: string;
  state: string | null;
  state_name: string | null;
  detected_state: string | null;
  title: string | null;
  site_blocked: boolean;
  site_access: boolean;
  modes: LiveModes;
  status_badge: string;
  receipt_id: string | null;
  geo_receipt_id: string | null;
  receipt_state: string | null;
  expires_at: string | null;
  verified_at: string | null;
  check_method: string;
  consent_version: string;
  mode: string | null;
  action_type: string | null;
  status: 'APPROVED' | 'BLOCKED';
  block_reason: string | null;
  vpn_detected: boolean;
  timezone_ok: boolean | null;
  region_ok: boolean | null;
  country_ok: boolean | null;
  demo_mode: boolean;
  demo_scenario: string | null;
  raw_coordinates_stored: boolean;
  compliance_log: Record<string, unknown> | null;
  checked_at: string | null;
}

/** Call the in-house geo-check Edge Function (coordinates in the request body only). */
export async function verifyLocationWithEdge(payload: GeoEdgePayload): Promise<GeoEdgeResult> {
  const sb = client();
  let data: unknown;
  try {
    const res = await sb.functions.invoke('geo-check', { body: payload });
    if (res.error) {
      const context = (res.error as { context?: Response }).context;
      let message = '';
      let code = '';
      try {
        if (context) {
          const body = (await context.clone().json()) as Record<string, unknown>;
          message = typeof body.message === 'string' ? body.message : '';
          code = typeof body.error === 'string' ? body.error : '';
        }
      } catch {
        // Keep the generic message when the error body cannot be parsed.
      }
      throw new BackendError(
        code || 'GEO_CHECK_FAILED',
        message || 'Location verification failed. Try again in a moment.',
      );
    }
    data = res.data;
  } catch (error) {
    if (error instanceof BackendError) throw error;
    throw new BackendError('GEO_CHECK_FAILED', 'Location verification is unavailable right now. Try again in a moment.');
  }
  const raw = (data ?? {}) as Record<string, unknown>;
  if (typeof raw.error === 'string' && raw.error) {
    throw new BackendError(raw.error, typeof raw.message === 'string' ? raw.message : 'Location verification failed.');
  }
  const modesRaw = raw.modes && typeof raw.modes === 'object' ? (raw.modes as Record<string, unknown>) : {};
  const modes: LiveModes = {
    paid_h2h_matches: modesRaw.paid_h2h_matches === true,
    dynamic_pot_paid_tournaments: modesRaw.dynamic_pot_paid_tournaments === true,
    guaranteed_fixed_prize_tournaments: modesRaw.guaranteed_fixed_prize_tournaments === true,
    free_tournaments: modesRaw.free_tournaments === true,
  };
  const complianceLogRaw = raw.compliance_log;
  return {
    allowed: raw.allowed === true,
    approved: raw.approved === true,
    reason: typeof raw.reason === 'string' ? raw.reason : null,
    message: typeof raw.message === 'string' ? raw.message : '',
    state: typeof raw.state === 'string' ? raw.state : null,
    state_name: typeof raw.state_name === 'string' ? raw.state_name : null,
    detected_state: typeof raw.detected_state === 'string' ? raw.detected_state : null,
    title: typeof raw.title === 'string' ? raw.title : null,
    site_blocked: raw.site_blocked === true,
    site_access: raw.site_access === true,
    modes,
    status_badge: typeof raw.status_badge === 'string' ? raw.status_badge : '',
    receipt_id: typeof raw.receipt_id === 'string' ? raw.receipt_id : null,
    geo_receipt_id:
      typeof raw.geo_receipt_id === 'string'
        ? raw.geo_receipt_id
        : typeof raw.receipt_id === 'string'
          ? raw.receipt_id
          : null,
    receipt_state: typeof raw.receipt_state === 'string' ? raw.receipt_state : null,
    expires_at: typeof raw.expires_at === 'string' ? raw.expires_at : null,
    verified_at: typeof raw.verified_at === 'string' ? raw.verified_at : null,
    check_method: typeof raw.check_method === 'string' ? raw.check_method : 'in_house_gps_tz_header',
    consent_version: typeof raw.consent_version === 'string' ? raw.consent_version : 'v1.0',
    mode: typeof raw.mode === 'string' ? raw.mode : null,
    action_type: typeof raw.action_type === 'string' ? raw.action_type : null,
    status: raw.status === 'APPROVED' ? 'APPROVED' : 'BLOCKED',
    block_reason: typeof raw.block_reason === 'string' ? raw.block_reason : null,
    vpn_detected: raw.vpn_detected === true,
    timezone_ok: typeof raw.timezone_ok === 'boolean' ? raw.timezone_ok : null,
    region_ok: typeof raw.region_ok === 'boolean' ? raw.region_ok : null,
    country_ok: typeof raw.country_ok === 'boolean' ? raw.country_ok : null,
    demo_mode: raw.demo_mode === true,
    demo_scenario: typeof raw.demo_scenario === 'string' ? raw.demo_scenario : null,
    raw_coordinates_stored: raw.raw_coordinates_stored === true,
    compliance_log:
      complianceLogRaw && typeof complianceLogRaw === 'object' && !Array.isArray(complianceLogRaw)
        ? (complianceLogRaw as Record<string, unknown>)
        : null,
    checked_at: typeof raw.checked_at === 'string' ? raw.checked_at : null,
  };
}

/** Live State access & mode permissions view (51 rows). */
export async function fetchStateAccessPermissions(): Promise<LiveStateRow[] | null> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from('state_access_mode_permissions')
    .select('state_code, state_name, site_access, paid_h2h_matches, dynamic_pot_paid_tournaments, guaranteed_fixed_prize_tournaments, free_tournaments, updated_by, updated_at')
    .order('state_name');
  if (error || !data) return null;
  return (data as Array<Record<string, unknown>>).map((row) => ({
    state_code: String(row.state_code ?? '').toUpperCase(),
    state_name: String(row.state_name ?? ''),
    site_access: row.site_access === true,
    paid_h2h_matches: row.paid_h2h_matches === true,
    dynamic_pot_paid_tournaments: row.dynamic_pot_paid_tournaments === true,
    guaranteed_fixed_prize_tournaments: row.guaranteed_fixed_prize_tournaments === true,
    free_tournaments: row.free_tournaments === true,
    updated_by: row.updated_by ? String(row.updated_by) : null,
    updated_at: row.updated_at ? String(row.updated_at) : null,
  }));
}

export function subscribeStatePermissions(onChange: () => void): () => void {
  if (!supabase) return () => undefined;
  const sb = supabase;
  const channel = sb
    .channel(nextChannel('state-mode-permissions'))
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'state_mode_permissions' },
      () => onChange(),
    )
    .subscribe();
  return () => {
    void sb.removeChannel(channel);
  };
}

/** Latest non-expired signed receipt for the signed-in user (own row via RLS). */
/** Profile state of record (used only as the Free ($0) play fallback). */
export async function fetchProfileStateCode(userId: string): Promise<string | null> {
  if (!supabase || !userId) return null;
  const { data, error } = await supabase.from('profiles').select('state_code').eq('id', userId).maybeSingle();
  if (error || !data) return null;
  const code = String((data as Record<string, unknown>).state_code ?? '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : null;
}

/** Persist the onboarding state of residence to the signed-in profile. */
export async function saveProfileStateCode(state: string): Promise<string | null> {
  const code = String(state ?? '').trim().toUpperCase();
  if (!supabase || !/^[A-Z]{2}$/.test(code)) return null;
  const { data, error } = await supabase.rpc('set_profile_state_code', { p_state: code });
  if (error) return null;
  const saved = String((data as Record<string, unknown> | null)?.state_code ?? code).toUpperCase();
  return /^[A-Z]{2}$/.test(saved) ? saved : null;
}

export async function fetchActiveGeoReceipt(userId: string): Promise<LiveGeoReceipt | null> {
  if (!supabase || !userId) return null;
  const { data, error } = await supabase
    .from('geo_verification_receipts')
    .select('receipt_id, detected_state, site_access, allowed_modes, check_method, consent_version, verified_at, expires_at, consent_timestamp')
    .eq('user_id', userId)
    .gt('expires_at', new Date().toISOString())
    .order('verified_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as Record<string, unknown>;
  const modesRaw = row.allowed_modes && typeof row.allowed_modes === 'object' ? (row.allowed_modes as Record<string, unknown>) : {};
  return {
    receipt_id: String(row.receipt_id),
    detected_state: String(row.detected_state ?? 'UNKNOWN').toUpperCase(),
    site_access: row.site_access === true,
    allowed_modes: {
      paid_h2h_matches: modesRaw.paid_h2h_matches === true,
      dynamic_pot_paid_tournaments: modesRaw.dynamic_pot_paid_tournaments === true,
      guaranteed_fixed_prize_tournaments: modesRaw.guaranteed_fixed_prize_tournaments === true,
      free_tournaments: modesRaw.free_tournaments === true,
    },
    check_method: String(row.check_method ?? 'in_house_gps_tz_header'),
    consent_version: String(row.consent_version ?? 'v1.0'),
    consent_verified_at: row.consent_timestamp ? String(row.consent_timestamp) : null,
    verified_at: String(row.verified_at ?? ''),
    expires_at: String(row.expires_at ?? ''),
    status_badge: null,
  };
}

/** Owner Staff Console save against the live state_mode_permissions table. */
export async function saveStateComplianceRemote(states: StateModePermission[], reason: string): Promise<void> {
  const sb = client();
  let errorContext: Response | undefined;
  try {
    const res = await sb.functions.invoke('admin-state-compliance', {
      method: 'PATCH',
      body: {
        reason,
        states: states.map((row) => ({
          state_code: row.code,
          site_access: row.siteAccess,
          paid_h2h: row.paidH2H,
          dynamic_paid_tournaments: row.dynamicPaidTournaments,
          guaranteed_paid_tournaments: row.guaranteedPaidTournaments,
          free_tournaments: row.freeTournaments,
        })),
      },
    });
    if (res.error) {
      errorContext = (res.error as { context?: Response }).context;
      throw res.error;
    }
    const data = (res.data ?? {}) as Record<string, unknown>;
    if (typeof data.error === 'string' && data.error) {
      throw new BackendError(data.error, typeof data.message === 'string' ? data.message : data.error);
    }
  } catch (error) {
    if (error instanceof BackendError) throw error;
    let message = '';
    let code = '';
    try {
      if (errorContext) {
        const body = (await errorContext.clone().json()) as Record<string, unknown>;
        message = typeof body.message === 'string' ? body.message : typeof body.detail === 'string' ? body.detail : '';
        code = typeof body.error === 'string' ? body.error : '';
      }
    } catch {
      // Ignore unparsable error bodies.
    }
    if (code === 'FORBIDDEN') {
      throw new BackendError('FORBIDDEN', 'Only an active Owner staff account can change live state permissions.');
    }
    throw new BackendError(
      code || 'STATE_SAVE_FAILED',
      message || 'Live state permissions could not be saved. Try again in a moment.',
    );
  }
}

export type ComplianceFilter = 'all' | 'geo' | 'deposits' | 'entries' | 'withdrawals' | 'blocked';

export interface ComplianceLogRow {
  log_id: string;
  user_id: string | null;
  username: string;
  action_type: string;
  geo_receipt_id: string | null;
  verified_state: string | null;
  detected_state: string | null;
  vpn_detected: boolean;
  status: 'APPROVED' | 'BLOCKED';
  block_reason: string | null;
  state_mode_snapshot: Record<string, boolean>;
  reference_id: string | null;
  amount_cents: number | null;
  consent_version: string;
  created_at: string;
}

export interface ComplianceLogQuery {
  filter?: ComplianceFilter;
  q?: string;
  userId?: string;
  state?: string;
  limit?: number;
}

/** Staff Console → Audit Log master feed (admin-compliance-logs Edge Function). */
export async function fetchComplianceLogs(
  query: ComplianceLogQuery = {},
): Promise<{ logs: ComplianceLogRow[]; count: number }> {
  const sb = client();
  const { data: sessionData } = await sb.auth.getSession();
  const token = sessionData.session?.access_token;
  if (!token) {
    throw new BackendError('AUTH_REQUIRED', 'Sign in with a staff account to view compliance logs.');
  }
  const params = new URLSearchParams();
  params.set('limit', String(query.limit ?? 500));
  if (query.filter && query.filter !== 'all') params.set('filter', query.filter);
  if (query.q && query.q.trim()) params.set('q', query.q.trim());
  if (query.userId) params.set('user_id', query.userId);
  if (query.state) params.set('state', query.state);

  let res: Response;
  try {
    res = await fetch(`${supabaseConfig.url}/functions/v1/admin-compliance-logs?${params.toString()}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: supabaseConfig.publishableKey,
      },
    });
  } catch {
    throw new BackendError('COMPLIANCE_UNREACHABLE', 'Compliance audit log is unavailable right now.');
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  if (res.status === 401) {
    throw new BackendError('AUTH_REQUIRED', 'Sign in with a staff account to view compliance logs.');
  }
  if (res.status === 403) {
    throw new BackendError(
      'FORBIDDEN',
      'Owner, Manager or HR staff access is required to view the compliance audit log.',
    );
  }
  if (!res.ok) {
    throw new BackendError(
      'COMPLIANCE_FAILED',
      typeof body.message === 'string'
        ? body.message
        : typeof body.detail === 'string'
          ? body.detail
          : 'Compliance audit log is unavailable right now.',
    );
  }
  const rawLogs = Array.isArray(body.logs) ? (body.logs as Array<Record<string, unknown>>) : [];
  const logs: ComplianceLogRow[] = rawLogs.map((row) => {
    const detectedState = row.detected_state ? String(row.detected_state) : row.verified_state ? String(row.verified_state) : null;
    const statusRaw = String(row.status ?? '').toUpperCase();
    return {
      log_id: String(row.log_id ?? ''),
      user_id: row.user_id ? String(row.user_id) : null,
      username: String(row.username ?? 'player'),
      action_type: String(row.action_type ?? ''),
      geo_receipt_id: row.geo_receipt_id ? String(row.geo_receipt_id) : null,
      verified_state: row.verified_state ? String(row.verified_state) : null,
      detected_state: detectedState,
      vpn_detected: row.vpn_detected === true,
      status:
        statusRaw === 'APPROVED' || statusRaw === 'BLOCKED'
          ? statusRaw
          : row.action_type === 'ACTION_BLOCKED_GEO'
            ? 'BLOCKED'
            : 'APPROVED',
      block_reason: row.block_reason ? String(row.block_reason) : null,
      state_mode_snapshot:
        row.state_mode_snapshot && typeof row.state_mode_snapshot === 'object'
          ? (row.state_mode_snapshot as Record<string, boolean>)
          : {},
      reference_id: row.reference_id ? String(row.reference_id) : null,
      amount_cents: row.amount_cents === null || row.amount_cents === undefined ? null : Number(row.amount_cents),
      consent_version: String(row.consent_version ?? 'v1.0'),
      created_at: String(row.created_at ?? ''),
    };
  });
  return { logs, count: logs.length };
}

/* ------------------------------------------------------------------ */
/* Matches                                                             */
/* ------------------------------------------------------------------ */

const APP_MATCH_COLUMNS_LEGACY =
  'id, game_id, game_title, game_icon, game_accent, format, format_name, status, entry_fee, prize_pool, platform_fee_pct, player1_id, player2_id, teammate1_id, teammate2_id, player1_username, player2_username, teammate1_username, teammate2_username, player1_score, player2_score, winner_id, winner_username, twitch_stream_p1, twitch_stream_p2, rules_json, score_reported_by, confirmation_deadline, match_deadline, created_at, updated_at, completed_at';
const APP_MATCH_COLUMNS =
  `${APP_MATCH_COLUMNS_LEGACY}, match_started_at, match_ended_at, dispute_status, p1_stream_id, p1_stream_started_at, p1_game_name, p1_stream_title, p1_disconnected_at, p2_stream_id, p2_stream_started_at, p2_game_name, p2_stream_title, p2_disconnected_at, p1_twitch_username, p2_twitch_username, p1_twitch_verified, p2_twitch_verified`;
let appMatchColumnsReady: boolean | null = null;

/** Run an app_matches select, falling back to the legacy column list before the Twitch migration is applied. */
async function runAppMatchesSelect(
  run: (columns: string) => PromiseLike<{ data: unknown[] | null; error: unknown }>,
): Promise<unknown[]> {
  const columns = appMatchColumnsReady === false ? APP_MATCH_COLUMNS_LEGACY : APP_MATCH_COLUMNS;
  const first = await run(columns);
  if (!first.error) {
    appMatchColumnsReady = true;
    return first.data ?? [];
  }
  if (columns === APP_MATCH_COLUMNS && isMissingColumnError(first.error)) {
    appMatchColumnsReady = false;
    const legacy = await run(APP_MATCH_COLUMNS_LEGACY);
    if (legacy.error) fail(legacy.error);
    return legacy.data ?? [];
  }
  fail(first.error);
}

export function normalizeAppMatch(raw: unknown): AppMatch {
  const row = (raw ?? {}) as Record<string, unknown>;
  const rules =
    row.rules_json && typeof row.rules_json === 'object' && !Array.isArray(row.rules_json)
      ? (row.rules_json as Record<string, unknown>)
      : null;
  return {
    id: String(row.id ?? ''),
    game_id: String(row.game_id ?? ''),
    game_title: String(row.game_title ?? row.game_id ?? 'Match'),
    game_icon: strOrNull(row.game_icon),
    game_accent: strOrNull(row.game_accent),
    format: (row.format === '2v2' || row.format === 'tournament' ? row.format : '1v1') as BackendMatchFormat,
    format_name: strOrNull(row.format_name),
    status: String(row.status ?? 'open') as BackendMatchStatus,
    entry_fee: num(row.entry_fee),
    prize_pool: num(row.prize_pool),
    platform_fee_pct: num(row.platform_fee_pct, 10),
    player1_id: strOrNull(row.player1_id),
    player2_id: strOrNull(row.player2_id),
    teammate1_id: strOrNull(row.teammate1_id),
    teammate2_id: strOrNull(row.teammate2_id),
    player1_username: strOrNull(row.player1_username),
    player2_username: strOrNull(row.player2_username),
    teammate1_username: strOrNull(row.teammate1_username),
    teammate2_username: strOrNull(row.teammate2_username),
    player1_score: row.player1_score === null || row.player1_score === undefined ? null : num(row.player1_score),
    player2_score: row.player2_score === null || row.player2_score === undefined ? null : num(row.player2_score),
    winner_id: strOrNull(row.winner_id),
    winner_username: strOrNull(row.winner_username),
    twitch_stream_p1: strOrNull(row.twitch_stream_p1),
    twitch_stream_p2: strOrNull(row.twitch_stream_p2),
    rules_json: rules,
    score_reported_by: strOrNull(row.score_reported_by),
    confirmation_deadline: strOrNull(row.confirmation_deadline),
    match_deadline: strOrNull(row.match_deadline),
    created_at: String(row.created_at ?? new Date().toISOString()),
    updated_at: strOrNull(row.updated_at),
    completed_at: strOrNull(row.completed_at),
    match_started_at: strOrNull(row.match_started_at),
    match_ended_at: strOrNull(row.match_ended_at),
    dispute_status: strOrNull(row.dispute_status) ?? 'none',
    p1_stream_id: strOrNull(row.p1_stream_id),
    p1_stream_started_at: strOrNull(row.p1_stream_started_at),
    p1_game_name: strOrNull(row.p1_game_name),
    p1_stream_title: strOrNull(row.p1_stream_title),
    p1_disconnected_at: strOrNull(row.p1_disconnected_at),
    p2_stream_id: strOrNull(row.p2_stream_id),
    p2_stream_started_at: strOrNull(row.p2_stream_started_at),
    p2_game_name: strOrNull(row.p2_game_name),
    p2_stream_title: strOrNull(row.p2_stream_title),
    p2_disconnected_at: strOrNull(row.p2_disconnected_at),
    p1_twitch_username: strOrNull(row.p1_twitch_username),
    p2_twitch_username: strOrNull(row.p2_twitch_username),
    p1_twitch_verified: row.p1_twitch_verified === true,
    p2_twitch_verified: row.p2_twitch_verified === true,
  };
}

export async function fetchOpenMatches(limit = 40): Promise<AppMatch[]> {
  if (!isBackendReady()) return [];
  const sb = client();
  const rows = await runAppMatchesSelect(
    (columns) =>
      sb
        .from('app_matches')
        .select(columns)
        .eq('status', 'open')
        .order('created_at', { ascending: false })
        .limit(limit) as unknown as PromiseLike<{ data: unknown[] | null; error: unknown }>,
  );
  return rows.map(normalizeAppMatch);
}

export async function fetchMyMatches(userId: string, limit = 40): Promise<AppMatch[]> {
  if (!isBackendReady() || !userId) return [];
  const sb = client();
  const rows = await runAppMatchesSelect(
    (columns) =>
      sb
        .from('app_matches')
        .select(columns)
        .or(
          `player1_id.eq.${userId},player2_id.eq.${userId},teammate1_id.eq.${userId},teammate2_id.eq.${userId}`,
        )
        .order('created_at', { ascending: false })
        .limit(limit) as unknown as PromiseLike<{ data: unknown[] | null; error: unknown }>,
  );
  return rows.map(normalizeAppMatch);
}

export async function fetchMatchById(matchId: string): Promise<AppMatch | null> {
  if (!isBackendReady() || !matchId) return null;
  const sb = client();
  const columns = appMatchColumnsReady === false ? APP_MATCH_COLUMNS_LEGACY : APP_MATCH_COLUMNS;
  const { data, error } = await sb.from('app_matches').select(columns).eq('id', matchId).maybeSingle();
  if (error) {
    if (columns === APP_MATCH_COLUMNS && isMissingColumnError(error)) {
      appMatchColumnsReady = false;
      const legacy = await sb.from('app_matches').select(APP_MATCH_COLUMNS_LEGACY).eq('id', matchId).maybeSingle();
      return legacy.data ? normalizeAppMatch(legacy.data) : null;
    }
    return null;
  }
  if (data) appMatchColumnsReady = true;
  return data ? normalizeAppMatch(data) : null;
}

/**
 * Public /watch feed: active matches first, then recently completed ones. Two queries keep a
 * burst of completed matches from pushing live matches out of the list.
 */
export async function fetchWatchMatches(limit = 12): Promise<AppMatch[]> {
  if (!isBackendReady()) return [];
  const sb = client();
  const [liveRows, doneRows] = await Promise.all([
    runAppMatchesSelect(
      (columns) =>
        sb
          .from('app_matches')
          .select(columns)
          .in('status', ['locked', 'ready_check', 'live', 'score_reported', 'disputed'])
          .not('player2_id', 'is', null)
          .order('created_at', { ascending: false })
          .limit(limit) as unknown as PromiseLike<{ data: unknown[] | null; error: unknown }>,
    ).catch(() => []),
    runAppMatchesSelect(
      (columns) =>
        sb
          .from('app_matches')
          .select(columns)
          .eq('status', 'completed')
          .not('player2_id', 'is', null)
          .order('completed_at', { ascending: false })
          .limit(limit) as unknown as PromiseLike<{ data: unknown[] | null; error: unknown }>,
    ).catch(() => []),
  ]);
  return [...liveRows, ...doneRows].map(normalizeAppMatch);
}

/* ------------------------------------------------------------------ */
/* Module D / Module E — AI Vision watch projection + blind settlement */
/* ------------------------------------------------------------------ */

export type BlindSettlementStatus =
  | 'PRE_MATCH'
  | 'LIVE'
  | 'BLIND_SUBMISSION'
  | 'AI_AUTO_SETTLED_GRACE'
  | 'OVERTIME_REPLAY'
  | 'TIEBREAKER_DAMAGE'
  | 'COMPLETED'
  | 'DISPUTED';

export interface BlindPrimarySubmission {
  my_score: number;
  opp_score: number;
  player_1_score: number;
  player_2_score: number;
  submitted_at: string;
}

export interface BlindDamageSubmission {
  damage: number;
  submitted_at: string;
}

export interface BlindAiReading {
  player_1: { primary: number | null; damage: number | null; confidence: number | null };
  player_2: { primary: number | null; damage: number | null; confidence: number | null };
  confidence: number | null;
  damage_confidence: number | null;
}

export interface BlindSettlementView {
  settlement_id: string;
  scope_key: string;
  match_id: string;
  match_type: 'H2H' | 'TOURNAMENT';
  status: BlindSettlementStatus;
  game_id: string;
  primary_label: string;
  secondary_label: string | null;
  primary_metric: string;
  tie_breaker_kind: 'none' | 'sports' | 'battle_damage';
  round_no: number;
  overtime_round: number;
  escrow_locked: boolean;
  blind_deadline: string | null;
  grace_deadline: string | null;
  server_now: string;
  my_slot: 'player1' | 'player2';
  my_primary_submission: BlindPrimarySubmission | null;
  opponent_primary_submission: BlindPrimarySubmission | null;
  opponent_submitted: boolean;
  my_damage_submission: BlindDamageSubmission | null;
  opponent_damage_submission: BlindDamageSubmission | null;
  opponent_damage_submitted: boolean;
  ai_reading: BlindAiReading | null;
  ai_auto_submitted: boolean;
  winner_slot: 'player1' | 'player2' | null;
  resolution_rule: string | null;
  dispute_case_id: string | null;
  can_submit_primary: boolean;
  can_submit_damage: boolean;
  can_dispute: boolean;
  can_dispute_ai_score: boolean;
  replay_armed: boolean;
  armed_at: string | null;
  previous_round: { player_1_primary?: number; player_2_primary?: number; round_no?: number; [key: string]: unknown } | null;
  my_player_id: string | null;
}

export async function getMyBlindSettlement(params: {
  settlementId?: string;
  h2hMatchId?: string;
  tournamentId?: string;
  tournamentMatchId?: string;
}): Promise<BlindSettlementView | null> {
  if (!isBackendReady()) return null;
  const sb = client();
  const { data, error } = await sb.rpc('get_my_blind_settlement', {
    p_settlement_id: params.settlementId ?? null,
    p_h2h_match_id: params.h2hMatchId ?? null,
    p_tournament_id: params.tournamentId ?? null,
    p_tournament_match_id: params.tournamentMatchId ?? null,
  });
  if (error) {
    const raw = String(error.message ?? '');
    if (/NOT_PARTICIPANT|AUTH_REQUIRED|SETTLEMENT_REF_REQUIRED/i.test(raw)) return null;
    rpcError(error);
  }
  return (data as BlindSettlementView | null) ?? null;
}

export async function submitBlindScore(
  settlementId: string,
  myScore: number,
  oppScore: number,
): Promise<BlindSettlementView> {
  const sb = client();
  const { data, error } = await sb.rpc('submit_blind_score', {
    p_settlement_id: settlementId,
    p_my_score: myScore,
    p_opp_score: oppScore,
  });
  if (error) rpcError(error);
  const view = data as BlindSettlementView;
  // AI blind-settlement H2H rooms also report the player's score to the worker.
  if (view?.match_type === 'H2H' && view.match_id) {
    void reportAiMatchScore(view.match_id, myScore, oppScore).catch(() => undefined);
  }
  return view;
}

export async function submitBlindDamage(settlementId: string, damage: number): Promise<BlindSettlementView> {
  const sb = client();
  const { data, error } = await sb.rpc('submit_blind_damage', {
    p_settlement_id: settlementId,
    p_damage: damage,
  });
  if (error) rpcError(error);
  return data as BlindSettlementView;
}

export async function disputeBlindSettlement(
  settlementId: string,
  reason: string,
): Promise<{ settlement_id: string; status: string; dispute_case_id: string; legacy_dispute_id: string }> {
  const sb = client();
  const { data, error } = await sb.rpc('dispute_blind_settlement', {
    p_settlement_id: settlementId,
    p_reason: reason,
  });
  if (error) rpcError(error);
  return data as { settlement_id: string; status: string; dispute_case_id: string; legacy_dispute_id: string };
}

export async function disputeAiScore(
  settlementId: string,
  reason = 'Player disputed the AI auto-submitted score.',
): Promise<{ settlement_id: string; status: string; dispute_case_id: string; legacy_dispute_id: string }> {
  const sb = client();
  const { data, error } = await sb.rpc('dispute_ai_score', {
    p_settlement_id: settlementId,
    p_reason: reason,
  });
  if (error) rpcError(error);
  return data as { settlement_id: string; status: string; dispute_case_id: string; legacy_dispute_id: string };
}

export interface CreateMatchInput {
  gameId: string;
  formatName: string;
  format: BackendMatchFormat;
  entryFee: number;
  rulesJson?: Record<string, unknown>;
  twitchStream?: string | null;
  teammateUsername?: string | null;
}

/** Module D public /watch projection rows (RLS: public SELECT). Active rows plus finals from the last 24 h. */
export async function fetchWatchStates(limit = 30): Promise<import('./watchLive').WatchStateRow[]> {
  if (!isBackendReady()) return [];
  const sb = client();
  const activeStatuses = ['PRE_MATCH', 'LIVE', 'BLIND_SUBMISSION', 'AI_AUTO_SETTLED_GRACE', 'OVERTIME_REPLAY', 'TIEBREAKER_DAMAGE', 'DISPUTED'];
  const recentCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const [activeRes, doneRes] = await Promise.all([
    sb
      .from('watch_match_states')
      .select('*')
      .in('status', activeStatuses)
      .order('updated_at', { ascending: false })
      .limit(limit),
    sb
      .from('watch_match_states')
      .select('*')
      .eq('status', 'COMPLETED')
      .gte('updated_at', recentCutoff)
      .order('updated_at', { ascending: false })
      .limit(12),
  ]);
  const rows = [
    ...((activeRes.error ? [] : activeRes.data) ?? []),
    ...((doneRes.error ? [] : doneRes.data) ?? []),
  ];
  return rows as unknown as import('./watchLive').WatchStateRow[];
}

export async function fetchWatchStateByScope(scopeKey: string): Promise<import('./watchLive').WatchStateRow | null> {
  if (!isBackendReady() || !scopeKey) return null;
  const sb = client();
  const { data, error } = await sb.from('watch_match_states').select('*').eq('scope_key', scopeKey).maybeSingle();
  if (error || !data) return null;
  return data as unknown as import('./watchLive').WatchStateRow;
}

/** Realtime subscription for the public /watch projection (no auth required). */
export function subscribeWatchStates(onChange: () => void): Unsubscribe {
  if (!supabase) return () => undefined;
  const sb = supabase;
  const channel = sb
    .channel(nextChannel('watch-match-states'))
    .on('postgres_changes', { event: '*', schema: 'public', table: 'watch_match_states' }, () => onChange())
    .subscribe();
  return () => {
    void sb.removeChannel(channel);
  };
}

export async function createH2hMatch(input: CreateMatchInput): Promise<string> {
  const sb = client();
  // State / VPN gate first: it writes the fresh geolocation log the RPC requires.
  await runGeoCheck({ action: 'create_h2h', actionType: 'paid_h2h_match', kind: 'paid_h2h' });
  const { data, error } = await sb.rpc('create_h2h_match', {
    p_game_id: input.gameId,
    p_format_name: input.formatName,
    p_format: input.format,
    p_entry_fee: input.entryFee,
    p_rules_json: input.rulesJson ?? {},
    p_twitch_stream: input.twitchStream?.trim() || null,
    p_teammate_username: input.teammateUsername?.trim().toLowerCase() || null,
    p_platforms: null,
  });
  if (error) rpcError(error);
  const result = (data ?? {}) as Record<string, unknown>;
  const id = strOrNull(result.match_id) ?? strOrNull(result.id) ?? strOrNull((result.match as Record<string, unknown>)?.id);
  if (!id) throw new BackendError('BACKEND_ERROR', 'The match was created but no id came back. Refresh your matches.');
  // Auto-wake the RunPod AI worker when a new H2H match is created. Best effort; never block creation.
  void notifyAiWorkerAwake('h2h', { matchId: id });
  return id;
}

/**
 * Mirror a Staff Console tournament schedule to the backend prewarm cron
 * (ai_tournament_schedule_sync). Best effort; never wakes RunPod and never blocks
 * Staff Console actions. Returns false so the caller can retry on its next tick.
 */
export async function syncTournamentWakeSchedule(input: {
  tournamentId: string;
  startsAt: string;
  status: string;
  entrantCount: number;
}): Promise<boolean> {
  if (!isBackendReady()) return true;
  try {
    const { error } = await client().rpc('ai_tournament_schedule_sync', {
      p_tournament_id: input.tournamentId,
      p_starts_at: input.startsAt,
      p_status: input.status,
      p_entrant_count: input.entrantCount,
    });
    return !error;
  } catch {
    // Schedule mirror is optional; the caller retries failed syncs on its next tick.
    return false;
  }
}

export async function joinH2hMatch(
  matchId: string,
  twitchStream?: string | null,
  teammateUsername?: string | null,
): Promise<void> {
  const sb = client();
  await runGeoCheck({ action: 'accept_h2h', actionType: 'paid_h2h_match', kind: 'paid_h2h' });
  const { error } = await sb.rpc('join_h2h_match', {
    p_match_id: matchId,
    p_twitch_stream: twitchStream?.trim() || null,
    p_teammate_username: teammateUsername?.trim().toLowerCase() || null,
  });
  if (error) rpcError(error);
}

export async function setMatchStream(matchId: string, twitchStream: string | null): Promise<void> {
  const sb = client();
  const { error } = await sb.rpc('set_match_stream', {
    p_match_id: matchId,
    p_twitch_stream: twitchStream?.trim() || null,
  });
  if (error) rpcError(error);
}

export async function submitMatchScore(matchId: string, myScore: number, oppScore: number): Promise<void> {
  const sb = client();
  const { error } = await sb.rpc('submit_match_score', {
    p_match_id: matchId,
    p_my_score: myScore,
    p_opp_score: oppScore,
  });
  if (error) rpcError(error);
  // Best-effort, non-blocking AI referee score report through the same-origin worker proxy.
  void reportAiMatchScore(matchId, myScore, oppScore).catch(() => undefined);
}

export async function confirmMatchScore(matchId: string): Promise<void> {
  const sb = client();
  const { error } = await sb.rpc('confirm_match_score', { p_match_id: matchId });
  if (error) rpcError(error);
  // Best-effort, non-blocking: send the agreed score to the AI referee worker.
  void confirmAiMatchScore(matchId).catch(() => undefined);
}

export async function disputeMatch(matchId: string, reason: string): Promise<void> {
  const sb = client();
  const { error } = await sb.rpc('dispute_match', { p_match_id: matchId, p_reason: reason });
  if (error) rpcError(error);
}

export async function cancelH2hMatch(matchId: string): Promise<void> {
  const sb = client();
  const { error } = await sb.rpc('cancel_h2h_match', { p_match_id: matchId });
  if (error) rpcError(error);
}

/* ------------------------------------------------------------------ */
/* Match chat (per-match; auto-locked by trigger on finished matches)  */
/* ------------------------------------------------------------------ */

const CLOSED_MATCH_STATUSES: BackendMatchStatus[] = ['completed', 'cancelled', 'voided', 'expired'];

/** Chat auto-locks on the server too; this mirrors the rule for the UI. */
export function isMatchChatLocked(status: BackendMatchStatus | string | null | undefined): boolean {
  return CLOSED_MATCH_STATUSES.includes(status as BackendMatchStatus);
}

function normalizeMatchMessage(raw: unknown): MatchMessage {
  const row = (raw ?? {}) as Record<string, unknown>;
  return {
    id: String(row.id ?? ''),
    match_id: String(row.match_id ?? ''),
    sender_id: strOrNull(row.sender_id),
    sender_name: String(row.sender_name ?? 'System'),
    sender_role: String(row.sender_role ?? 'player'),
    kind: String(row.kind ?? 'text'),
    body: String(row.body ?? ''),
    created_at: String(row.created_at ?? new Date().toISOString()),
  };
}

export async function fetchMatchMessages(matchId: string, limit = 100): Promise<MatchMessage[]> {
  if (!isBackendReady() || !matchId) return [];
  const sb = client();
  const { data, error } = await sb
    .from('match_messages')
    .select('id, match_id, sender_id, sender_name, sender_role, kind, body, created_at')
    .eq('match_id', matchId)
    .order('created_at', { ascending: true })
    .limit(limit);
  if (error) fail(error);
  return (data ?? []).map(normalizeMatchMessage);
}

export async function sendMatchMessage(matchId: string, body: string): Promise<MatchMessage> {
  const sb = client();
  const { data, error } = await sb.rpc('send_match_message', { p_match_id: matchId, p_body: body });
  if (error) rpcError(error);
  return normalizeMatchMessage(data);
}

/* ------------------------------------------------------------------ */
/* Public lobby chat (lobby_channels + lobby_messages view)            */
/* ------------------------------------------------------------------ */

function normalizeLobbyMessage(raw: unknown): LobbyMessage {
  const row = (raw ?? {}) as Record<string, unknown>;
  return {
    id: String(row.id ?? ''),
    game_id: String(row.game_id ?? ''),
    author_id: strOrNull(row.author_id),
    author_name: String(row.author_name ?? 'Player'),
    author_role: String(row.author_role ?? 'user'),
    body: String(row.body ?? ''),
    kind: String(row.kind ?? 'text'),
    created_at: String(row.created_at ?? new Date().toISOString()),
  };
}

export async function fetchLobbyMessages(gameId: string, limit = 80): Promise<LobbyMessage[]> {
  if (!isBackendReady() || !gameId) return [];
  const sb = client();
  const { data, error } = await sb
    .from('lobby_messages')
    .select('id, game_id, author_id, author_name, author_role, body, kind, created_at')
    .eq('game_id', gameId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) fail(error);
  // Newest `limit` rows, returned oldest-first for the feed.
  return (data ?? []).map(normalizeLobbyMessage).reverse();
}

/** Send a public lobby message through the existing moderated RPC. */
export async function sendLobbyMessage(gameId: string, body: string): Promise<LobbyMessage> {
  const sb = client();
  const { data, error } = await sb.rpc('send_public_chat_message', { p_game_id: gameId, p_body: body });
  if (error) rpcError(error);
  return normalizeLobbyMessage(data);
}

/* ------------------------------------------------------------------ */
/* Tournament entries (view + server-side spot-lock RPCs)              */
/* ------------------------------------------------------------------ */

function normalizeEntry(raw: unknown): TournamentEntry {
  const row = (raw ?? {}) as Record<string, unknown>;
  return {
    id: String(row.id ?? ''),
    tournament_id: String(row.tournament_id ?? ''),
    captain_id: String(row.captain_id ?? ''),
    captain_username: strOrNull(row.captain_username),
    teammate_id: strOrNull(row.teammate_id),
    teammate_username: strOrNull(row.teammate_username),
    bracket_mode: String(row.bracket_mode ?? '1v1'),
    payment_mode: String(row.payment_mode ?? 'captain_covers'),
    team_entry_fee: num(row.team_entry_fee),
    captain_paid: Boolean(row.captain_paid),
    teammate_paid: Boolean(row.teammate_paid),
    status: String(row.status ?? 'pending_partner') as EntryStatus,
    spot_locked: Boolean(row.spot_locked),
    spot_number: row.spot_number === null || row.spot_number === undefined ? null : num(row.spot_number),
    invite_status: String(row.invite_status ?? 'none'),
    expires_at: strOrNull(row.expires_at),
    locked_at: strOrNull(row.locked_at),
    created_at: String(row.created_at ?? ''),
    updated_at: strOrNull(row.updated_at) ?? '',
  };
}

const ENTRY_COLUMNS =
  'id, tournament_id, captain_id, captain_username, teammate_id, teammate_username, bracket_mode, payment_mode, team_entry_fee, captain_paid, teammate_paid, status, spot_locked, spot_number, invite_status, expires_at, locked_at, created_at, updated_at';

export async function fetchTournamentEntries(tournamentId: string): Promise<TournamentEntry[]> {
  if (!isBackendReady() || !tournamentId) return [];
  const sb = client();
  const { data, error } = await sb
    .from('tournament_entries')
    .select(ENTRY_COLUMNS)
    .eq('tournament_id', tournamentId)
    .order('created_at', { ascending: true });
  if (error) fail(error);
  return (data ?? []).map(normalizeEntry);
}

export interface TournamentGeoInput {
  kind: 'paid_tournament' | 'free_tournament';
  poolMode?: 'dynamic' | 'guaranteed';
}

export async function enterTournament(
  tournamentId: string,
  paymentMode: 'captain_covers' | 'split' = 'captain_covers',
  teammateUsername: string | null = null,
  geo: TournamentGeoInput = { kind: 'paid_tournament', poolMode: 'dynamic' },
): Promise<TournamentEntry> {
  const sb = client();
  await runGeoCheck({
    action: geo.kind === 'free_tournament' ? 'free_tournament' : 'enter_tournament',
    actionType: geo.kind === 'free_tournament' ? 'free_tournament' : 'paid_tournament',
    kind: geo.kind,
    poolMode: geo.poolMode ?? 'dynamic',
  });
  const { data, error } = await sb.rpc('enter_tournament', {
    p_tournament_id: tournamentId,
    p_payment_mode: paymentMode,
    p_teammate_username: teammateUsername?.trim().toLowerCase() || null,
  });
  if (error) rpcError(error);
  return normalizeEntry(data);
}

export async function acceptTournamentEntry(
  entryId: string,
  geo: TournamentGeoInput = { kind: 'paid_tournament', poolMode: 'dynamic' },
): Promise<TournamentEntry> {
  const sb = client();
  await runGeoCheck({
    action: geo.kind === 'free_tournament' ? 'free_tournament' : 'enter_tournament',
    actionType: geo.kind === 'free_tournament' ? 'free_tournament' : 'paid_tournament',
    kind: geo.kind,
    poolMode: geo.poolMode ?? 'dynamic',
  });
  const { data, error } = await sb.rpc('accept_tournament_entry', { p_entry_id: entryId });
  if (error) rpcError(error);
  return normalizeEntry(data);
}

export async function declineTournamentEntry(entryId: string): Promise<TournamentEntry> {
  const sb = client();
  const { data, error } = await sb.rpc('decline_tournament_entry', { p_entry_id: entryId });
  if (error) rpcError(error);
  return normalizeEntry(data);
}

export async function cancelTournamentEntry(entryId: string): Promise<TournamentEntry> {
  const sb = client();
  const { data, error } = await sb.rpc('cancel_tournament_entry', { p_entry_id: entryId });
  if (error) rpcError(error);
  return normalizeEntry(data);
}

/* ------------------------------------------------------------------ */
/* Realtime subscriptions (RLS applies; callers must be signed in)     */
/* ------------------------------------------------------------------ */

type Unsubscribe = () => void;

let channelSeq = 0;
function nextChannel(prefix: string): string {
  channelSeq += 1;
  return `${prefix}:${channelSeq}:${Math.random().toString(36).slice(2, 8)}`;
}

export function subscribeMatches(onChange: () => void): Unsubscribe {
  if (!supabase) return () => undefined;
  const sb = supabase;
  const channel = sb
    .channel(nextChannel('app-matches'))
    .on('postgres_changes', { event: '*', schema: 'public', table: 'matches' }, () => onChange())
    .subscribe();
  return () => {
    void sb.removeChannel(channel);
  };
}

export function subscribeWallet(userId: string, onChange: () => void): Unsubscribe {
  if (!supabase || !userId) return () => undefined;
  const sb = supabase;
  const channel = sb
    .channel(nextChannel('app-wallet'))
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'wallets', filter: `user_id=eq.${userId}` },
      () => onChange(),
    )
    .subscribe();
  return () => {
    void sb.removeChannel(channel);
  };
}

export function subscribeLedger(userId: string, onChange: () => void): Unsubscribe {
  if (!supabase || !userId) return () => undefined;
  const sb = supabase;
  const channel = sb
    .channel(nextChannel('app-ledger'))
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'ledger_transactions', filter: `user_id=eq.${userId}` },
      () => onChange(),
    )
    .subscribe();
  return () => {
    void sb.removeChannel(channel);
  };
}

export function subscribeLobbyMessages(
  gameId: string,
  onInsert: (message: LobbyMessage) => void,
): Unsubscribe {
  if (!supabase || !gameId) return () => undefined;
  const sb = supabase;
  const channel = sb
    .channel(nextChannel('app-lobby-chat'))
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'public_chat_messages', filter: `game_id=eq.${gameId}` },
      (payload) => {
        const row = normalizeLobbyMessage(payload.new);
        if (row.kind !== 'text' && row.kind !== 'system') return;
        onInsert(row);
      },
    )
    .subscribe();
  return () => {
    void sb.removeChannel(channel);
  };
}

export function subscribeMatchMessages(
  matchId: string,
  onInsert: (message: MatchMessage) => void,
): Unsubscribe {
  if (!supabase || !matchId) return () => undefined;
  const sb = supabase;
  const channel = sb
    .channel(nextChannel('app-match-chat'))
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'match_messages', filter: `match_id=eq.${matchId}` },
      (payload) => onInsert(normalizeMatchMessage(payload.new)),
    )
    .subscribe();
  return () => {
    void sb.removeChannel(channel);
  };
}

/* ------------------------------------------------------------------ */
/* Content Creator Affiliate Partner Program (live RPCs)              */
/* ------------------------------------------------------------------ */

export interface LiveCreatorCodeHistoryRow {
  code: string;
  retired_at: string;
  changed_by: string;
  reason: string;
  redirected_to: string | null;
}

export interface LiveCreatorPartner {
  user_id: string;
  username: string;
  code: string;
  status: 'active' | 'paused';
  handles: { twitch?: string; youtube?: string; tiktok?: string; kick?: string };
  primary_link: string;
  follower_count: number;
  approved_at: string;
  approved_by: string;
  code_history: LiveCreatorCodeHistoryRow[];
  /** Agreed creator commission rate (0.5–10.0%), default 2.0%. */
  payout_pct?: number;
  /** Complimentary Creator VIP ($0.00) flag. */
  complimentary_vip?: boolean;
  /** Present in staff_list_creator_affiliates responses. */
  referred_players?: number;
  total_volume?: number;
  commission_earned?: number;
  blocked_count?: number;
  total_paid_out?: number;
}

export interface LiveCreatorApplication {
  id: string;
  applicant_user_id: string;
  username: string;
  handles: { twitch?: string; youtube?: string; tiktok?: string; kick?: string };
  primary_link: string;
  follower_count: number;
  requested_code: string;
  status: 'pending' | 'approved' | 'rejected';
  submitted_at: string;
  reviewed_at: string | null;
  reviewed_by: string | null;
  review_note: string | null;
  assigned_code: string | null;
}

export interface LiveCreatorReferral {
  id: string;
  creator_user_id: string;
  referred_user_id: string;
  username: string;
  joined_at: string;
  code_at_signup: string;
  signup_ip?: string | null;
  device_fingerprint?: string | null;
  ip_flagged: boolean;
  device_flagged: boolean;
  self_referral_flagged: boolean;
  paid_h2h: number;
  paid_tournaments: number;
  commission_earned: number;
  last_settled_at: string | null;
}

export interface LiveCreatorCommission {
  id: string;
  creator_user_id: string;
  creator_code_at_settlement: string;
  referred_user_id: string;
  referred_username: string;
  source: 'h2h' | 'tournament';
  game: string;
  match_id: string;
  reference: string;
  base: number;
  amount: number;
  commission_pct?: number;
  bucket: 'available_cash';
  play_through: number;
  status: 'Credited' | 'Blocked';
  reason: string | null;
  label: string;
  created_at: string;
  event_key: string;
}

export interface LiveCreatorPortal {
  partner: LiveCreatorPartner | null;
  application: LiveCreatorApplication | null;
  referrals: LiveCreatorReferral[];
  commissions: LiveCreatorCommission[];
  /** 3-tier referral state (added by the Creator Partner terms migration). */
  vip_active?: boolean;
  settled_h2h?: number;
  settled_tournaments?: number;
  stats: {
    total_referred_players: number;
    referred_matches_settled: number;
    total_commission_earned: number;
    available_cash: number;
    total_paid_out: number;
    total_volume: number;
    blocked_count: number;
  };
}

export interface LiveStaffCreatorAffiliates {
  applications: LiveCreatorApplication[];
  partners: LiveCreatorPartner[];
  code_history: Array<{
    creator_user_id: string;
    old_code: string;
    new_code: string | null;
    redirect_to: string | null;
    changed_at: string;
    changed_by: string;
    reason: string;
  }>;
  referrals: LiveCreatorReferral[];
  commissions: LiveCreatorCommission[];
  account_options: Array<{ user_id: string; username: string; is_creator: boolean; code: string | null }>;
}

export interface LiveCreatorCodeCheck {
  ok: boolean;
  available: boolean;
  normalized: string;
  error?: string;
  unchanged?: boolean;
}

export async function fetchMyCreatorPortal(): Promise<LiveCreatorPortal | null> {
  if (!supabase) return null;
  const { data, error } = await supabase.rpc('get_my_creator_portal', {});
  if (error) {
    // Migration not applied yet: keep the page usable without a hard failure.
    if (/could not find the function|schema cache|does not exist/i.test(String(error.message ?? ''))) return null;
    rpcError(error);
  }
  const raw = (data ?? {}) as Record<string, unknown>;
  const stats = (raw.stats ?? {}) as Record<string, unknown>;
  return {
    partner: (raw.partner ?? null) as LiveCreatorPartner | null,
    application: (raw.application ?? null) as LiveCreatorApplication | null,
    referrals: Array.isArray(raw.referrals) ? (raw.referrals as LiveCreatorReferral[]) : [],
    commissions: Array.isArray(raw.commissions) ? (raw.commissions as LiveCreatorCommission[]) : [],
    vip_active: raw.vip_active === true || stats.vip_active === true,
    settled_h2h: num(raw.settled_h2h ?? stats.settled_h2h),
    settled_tournaments: num(raw.settled_tournaments ?? stats.settled_tournaments),
    stats: {
      total_referred_players: num(stats.total_referred_players),
      referred_matches_settled: num(stats.referred_matches_settled),
      total_commission_earned: num(stats.total_commission_earned),
      available_cash: num(stats.available_cash),
      total_paid_out: num(stats.total_paid_out),
      total_volume: num(stats.total_volume),
      blocked_count: num(stats.blocked_count),
    },
  };
}

export async function validateCreatorCodeLive(code: string): Promise<LiveCreatorCodeCheck> {
  const sb = client();
  const { data, error } = await sb.rpc('validate_creator_code', { p_code: code });
  if (error) rpcError(error);
  const raw = (data ?? {}) as Record<string, unknown>;
  return {
    ok: raw.ok === true,
    available: raw.available === true,
    normalized: String(raw.normalized ?? ''),
    error: raw.error == null ? undefined : String(raw.error),
    unchanged: raw.unchanged === true,
  };
}

/** Stable browser device hash used by live Creator anti-fraud checks (never a secret). */
function creatorDeviceHash(): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const key = 'vanta_creator_device_v1';
    let value = window.localStorage.getItem(key);
    if (!value) {
      const cryptoApi = globalThis.crypto;
      value =
        cryptoApi && typeof cryptoApi.randomUUID === 'function'
          ? `dev-${cryptoApi.randomUUID()}`
          : `dev-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
      window.localStorage.setItem(key, value);
    }
    return value;
  } catch {
    return null;
  }
}

export async function applyCreatorPartnerLive(input: {
  handles: { twitch?: string; youtube?: string; tiktok?: string; kick?: string };
  primaryLink: string;
  followerCount: number;
  requestedCode: string;
}): Promise<{ ok: boolean; id: string; status: string; requested_code: string; message?: string }> {
  const sb = client();
  const { data, error } = await sb.rpc('apply_creator_partner', {
    p_handles: input.handles,
    p_primary_link: input.primaryLink,
    p_follower_count: input.followerCount,
    p_requested_code: input.requestedCode,
    p_signup_ip: null,
    p_device_hash: creatorDeviceHash(),
  });
  if (error) rpcError(error);
  return (data ?? {}) as { ok: boolean; id: string; status: string; requested_code: string; message?: string };
}

export async function updateMyCreatorCodeLive(
  code: string,
  redirectOld: boolean,
): Promise<{ ok: boolean; old_code: string; new_code: string; link: string; message?: string }> {
  const sb = client();
  const { data, error } = await sb.rpc('update_my_creator_code', {
    p_new_code: code,
    p_redirect_old: redirectOld,
  });
  if (error) rpcError(error);
  return (data ?? {}) as { ok: boolean; old_code: string; new_code: string; link: string; message?: string };
}

export async function claimCreatorReferralLive(
  code: string,
  signupIp?: string | null,
  deviceHash?: string | null,
): Promise<{ ok: boolean; referral: LiveCreatorReferral; resolved_code: string }> {
  const sb = client();
  const { data, error } = await sb.rpc('claim_creator_referral', {
    p_code: code,
    p_signup_ip: signupIp ?? null,
    p_device_hash: deviceHash ?? creatorDeviceHash(),
  });
  if (error) rpcError(error);
  return (data ?? {}) as { ok: boolean; referral: LiveCreatorReferral; resolved_code: string };
}

export interface StaffCreatorCommissionLedgerRow {
  id: string;
  title: string;
  amount: number;
  detail: string;
  created_at: string;
}

/** Tagged Creator 2% ledger rows for the live Staff Player Inspector. */
export async function fetchStaffCreatorCommissionLedger(
  playerId: string,
): Promise<StaffCreatorCommissionLedgerRow[]> {
  const sb = client();
  const { data, error } = await sb.rpc('staff_creator_commission_ledger', { p_player_id: playerId });
  if (error) rpcError(error);
  return Array.isArray(data) ? (data as StaffCreatorCommissionLedgerRow[]) : [];
}

export async function fetchStaffCreatorAffiliates(): Promise<LiveStaffCreatorAffiliates> {
  const sb = client();
  const { data, error } = await sb.rpc('staff_list_creator_affiliates', {});
  if (error) rpcError(error);
  const raw = (data ?? {}) as Record<string, unknown>;
  return {
    applications: Array.isArray(raw.applications) ? (raw.applications as LiveCreatorApplication[]) : [],
    partners: Array.isArray(raw.partners) ? (raw.partners as LiveCreatorPartner[]) : [],
    code_history: Array.isArray(raw.code_history)
      ? (raw.code_history as LiveStaffCreatorAffiliates['code_history'])
      : [],
    referrals: Array.isArray(raw.referrals) ? (raw.referrals as LiveCreatorReferral[]) : [],
    commissions: Array.isArray(raw.commissions) ? (raw.commissions as LiveCreatorCommission[]) : [],
    account_options: Array.isArray(raw.account_options)
      ? (raw.account_options as LiveStaffCreatorAffiliates['account_options'])
      : [],
  };
}

export async function staffReviewCreatorApplicationLive(
  applicationId: string,
  decision: 'Approved' | 'Rejected',
  code: string | null,
  reason: string,
): Promise<{ ok: boolean; id: string; status: string; assigned_code?: string }> {
  const sb = client();
  const { data, error } = await sb.rpc('staff_review_creator_application', {
    p_application_id: applicationId,
    p_decision: decision.toLowerCase(),
    p_code: code,
    p_reason: reason,
  });
  if (error) rpcError(error);
  return (data ?? {}) as { ok: boolean; id: string; status: string; assigned_code?: string };
}

export async function staffUpsertCreatorPartnerLive(
  userId: string,
  code: string,
  reason: string,
  redirectOld: boolean,
): Promise<{ ok: boolean; old_code?: string; new_code?: string; unchanged?: boolean }> {
  const sb = client();
  const { data, error } = await sb.rpc('staff_upsert_creator_partner', {
    p_user_id: userId,
    p_code: code,
    p_reason: reason,
    p_redirect_old: redirectOld,
  });
  if (error) rpcError(error);
  return (data ?? {}) as { ok: boolean; old_code?: string; new_code?: string; unchanged?: boolean };
}

export async function staffSaveCreatorPartnerTermsLive(input: {
  userId: string;
  isCreatorPartner: boolean;
  payoutPct: number;
  reason?: string;
}): Promise<{ ok: boolean; partner?: LiveCreatorPartner; payout_pct?: number; is_creator_partner?: boolean }> {
  const sb = client();
  const { data, error } = await sb.rpc('staff_save_creator_partner_terms', {
    p_player_id: input.userId,
    p_is_creator_partner: input.isCreatorPartner,
    p_payout_pct: input.payoutPct,
    p_reason: input.reason ?? null,
  });
  if (error) rpcError(error);
  return (data ?? {}) as { ok: boolean; partner?: LiveCreatorPartner; payout_pct?: number; is_creator_partner?: boolean };
}

export async function staffSetCreatorPartnerStatusLive(
  userId: string,
  status: 'active' | 'paused',
  reason: string,
): Promise<{ ok: boolean }> {
  const sb = client();
  const { data, error } = await sb.rpc('staff_set_creator_partner_status', {
    p_user_id: userId,
    p_status: status,
    p_reason: reason,
  });
  if (error) rpcError(error);
  return (data ?? {}) as { ok: boolean };
}

export async function staffValidateCreatorCodeLive(
  code: string,
  forUserId?: string | null,
  applicationId?: string | null,
  allowUnchanged = false,
): Promise<LiveCreatorCodeCheck> {
  const sb = client();
  const { data, error } = await sb.rpc('staff_validate_creator_code', {
    p_code: code,
    p_for_user: forUserId ?? null,
    p_application_id: applicationId ?? null,
    p_allow_unchanged: allowUnchanged,
  });
  if (error) rpcError(error);
  const raw = (data ?? {}) as Record<string, unknown>;
  return {
    ok: raw.ok === true,
    available: raw.available === true,
    normalized: String(raw.normalized ?? ''),
    error: raw.error == null ? undefined : String(raw.error),
    unchanged: raw.unchanged === true,
  };
}

/* ------------------------------------------------------------------ */
/* Launch readiness: emergency controls, checklist & Win Receipt       */
/* ------------------------------------------------------------------ */

/** Public read of Owner emergency circuit breakers (safe for any signed-in visitor). */
export async function fetchEmergencyControls(): Promise<EmergencyControls> {
  const sb = client();
  const { data, error } = await sb.rpc('get_emergency_controls');
  if (error) rpcError(error);
  const raw = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  return normalizeEmergencyControls({
    pauseEntries: raw.pauseEntries ?? raw.pause_entries,
    pauseDeposits: raw.pauseDeposits ?? raw.pause_deposits,
    pauseWithdrawals: raw.pauseWithdrawals ?? raw.pause_withdrawals,
    message: raw.message,
    updatedAt: raw.updatedAt ?? raw.updated_at ?? null,
    updatedBy: raw.updatedBy ?? raw.updated_by ?? null,
  });
}

/** Owner-only live toggle. The database re-checks the Owner role and writes the audit log. */
export async function ownerSetEmergencySwitchLive(
  key: CircuitBreakerKey,
  on: boolean,
  message: string,
  reason: string,
): Promise<EmergencyControls> {
  const sb = client();
  const { data, error } = await sb.rpc('owner_set_emergency_switch', {
    p_key: key,
    p_on: on,
    p_message: message,
    p_reason: reason,
  });
  if (error) rpcError(error);
  return normalizeEmergencyControls(data);
}

export async function ownerSetEmergencyMessageLive(
  message: string,
  reason: string,
): Promise<EmergencyControls> {
  const sb = client();
  const { data, error } = await sb.rpc('owner_set_emergency_message', {
    p_message: message,
    p_reason: reason,
  });
  if (error) rpcError(error);
  return normalizeEmergencyControls(data);
}

export async function markMyStreamCheckPassedLive(label: string): Promise<void> {
  const sb = client();
  const { error } = await sb.rpc('mark_my_stream_check_passed', { p_label: label });
  if (error) rpcError(error);
}

export async function dismissMyLaunchChecklistLive(): Promise<void> {
  const sb = client();
  const { error } = await sb.rpc('dismiss_my_launch_checklist');
  if (error) rpcError(error);
}

/** Public Win Receipt fetch. Returns null when the receipt is in grace, overturned or not found. */
export async function fetchPublicWinReceipt(receiptKey: string): Promise<WinReceipt | null> {
  try {
    const sb = client();
    const { data, error } = await sb.rpc('get_public_win_receipt', { p_match_key: receiptKey });
    if (error) return null;
    const row = Array.isArray(data) ? data[0] : data;
    return mapLiveWinReceipt(row);
  } catch {
    return null;
  }
}
