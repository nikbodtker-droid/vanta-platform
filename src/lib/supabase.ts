import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const url = String(import.meta.env.VITE_SUPABASE_URL ?? '')
  .trim()
  .replace(/\/+$/, '');
const publishableKey = String(
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || import.meta.env.VITE_SUPABASE_ANON_KEY || '',
).trim();

/** Public project URL, display host and publishable key from the Vite env file (.env / .env.local). */
export const supabaseConfig = {
  url,
  host: url.replace(/^https?:\/\//, '') || 'Supabase',
  publishableKey,
};

/** True when both public Supabase values are present. */
export const supabaseConfigured = Boolean(supabaseConfig.url && supabaseConfig.publishableKey);

/** Error parameters Supabase Auth can put in the URL when an OAuth callback fails. */
export interface AuthCallbackFailure {
  code: string;
  description: string;
}

function readAuthCallbackFailure(): AuthCallbackFailure | null {
  if (typeof window === 'undefined') return null;
  try {
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const search = new URLSearchParams(window.location.search);
    const pick = (key: string) => hash.get(key) || search.get(key) || '';
    const code = pick('error_code') || pick('error');
    const description = pick('error_description');
    if (!code && !description) return null;
    return { code: code || 'oauth_error', description };
  } catch {
    return null;
  }
}

/** Parsed once at boot, before supabase-js reads the callback hash and changes the URL. */
export const authCallbackFailure: AuthCallbackFailure | null = readAuthCallbackFailure();

/**
 * Browser Supabase client for the VANTA project. It uses the publishable key,
 * so every read and write is limited by Row Level Security. Null when the env
 * values are missing.
 */
export const supabase: SupabaseClient | null = supabaseConfigured
  ? createClient(supabaseConfig.url, supabaseConfig.publishableKey)
  : null;
