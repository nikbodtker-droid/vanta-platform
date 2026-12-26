/**
 * Origin for the Python AI Referee / Vision Worker (/wager, /vision, /clip-review,
 * /gatekeeper).
 *
 * Browser code always uses same-origin relative paths. In Vite dev/preview the
 * Vite proxy forwards those paths to AI_VISION_WORKER_URL; in production the
 * Netlify Edge Function `ai-worker-proxy` forwards them. Both proxies read the
 * server-side AI_WORKER_SECRET and inject X-VANTA-WORKER-SECRET, so the shared
 * secret is never shipped in the browser bundle and the worker can reject every
 * unauthenticated request.
 *
 * The Netlify proxy also verifies the caller's Supabase session before injecting
 * the worker secret on job routes. `aiWorkerAuthHeaders` attaches the current
 * Supabase access token (same-origin requests only) for that check.
 */
import { supabase } from './supabase';

export function aiWorkerBaseUrl(): string {
  return '';
}

/** Authorization header for Netlify's ai-worker-proxy; empty when signed out. */
export async function aiWorkerAuthHeaders(): Promise<Record<string, string>> {
  if (!supabase) return {};
  try {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}
