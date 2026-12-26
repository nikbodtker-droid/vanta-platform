// POST /functions/v1/polar-card-checkout — start a real Polar hosted card checkout for a pending
// card deposit hold. Authenticated player only. Creates an ad-hoc fixed-price Checkout Session
// carrying ledger_id/reference/user_id metadata so the signed order.paid webhook can settle it.
// One active session is persisted per hold and reused until it expires, preventing duplicate
// payable checkouts for the same deposit.
//
// Secrets: POLAR_ACCESS_TOKEN (Organization Access Token), POLAR_PRODUCT_ID,
//          POLAR_API_BASE (optional), POLAR_API_VERSION (optional, default 2026-10),
//          APP_URL (required public app origin for checkout return URLs).
import { json, preflight, serviceClient } from '../_shared/http.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface LedgerHold {
  id: string;
  user_id: string;
  type: string;
  status: string;
  reference: string | null;
  amount: number;
  metadata: Record<string, unknown> | null;
}

function processorError(): Response {
  return json(
    { error: 'CARD_PROCESSOR_ERROR', message: 'Card checkout could not start. Try again in a moment.' },
    502,
  );
}

async function releaseClaim(
  supabase: ReturnType<typeof serviceClient>,
  ledgerId: string,
  claimToken: string,
): Promise<void> {
  const { error } = await supabase
    .from('card_checkout_sessions')
    .delete()
    .eq('ledger_id', ledgerId)
    .eq('claim_token', claimToken)
    .is('checkout_url', null);
  if (error) console.error('[polar-card-checkout] claim release failed', error);
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return json({ error: 'AUTH_REQUIRED', message: 'Sign in to start a card deposit.' }, 401);

  const supabase = serviceClient();
  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  if (userError || !userData.user) {
    return json({ error: 'INVALID_TOKEN', message: 'Sign in again to start a card deposit.' }, 401);
  }
  const user = userData.user;

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    body = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return json({ error: 'INVALID_BODY', message: 'Invalid checkout request.' }, 400);
  }

  const ledgerId = String(body.ledger_id ?? body.ledgerId ?? '').trim();
  if (!UUID_RE.test(ledgerId)) {
    return json({ error: 'INVALID_LEDGER_ID', message: 'Choose a valid pending card deposit.' }, 400);
  }

  const { data: holdData, error: holdError } = await supabase
    .from('ledger_transactions')
    .select('id, user_id, type, status, reference, amount, metadata')
    .eq('id', ledgerId)
    .maybeSingle<LedgerHold>();
  if (holdError) {
    console.error('[polar-card-checkout] hold lookup failed', holdError);
    return json({ error: 'LEDGER_LOOKUP_FAILED', message: 'Could not load the card deposit hold.' }, 500);
  }
  // Do not reveal another player's hold.
  if (!holdData || holdData.type !== 'deposit_card' || holdData.user_id !== user.id) {
    return json({ error: 'CARD_DEPOSIT_NOT_FOUND', message: 'Card deposit hold was not found.' }, 404);
  }
  if (holdData.status !== 'pending') {
    return json({ error: 'CARD_DEPOSIT_NOT_PENDING', message: 'This card deposit hold is no longer pending.' }, 409);
  }

  const total = Number(holdData.metadata?.total ?? holdData.amount);
  const amountCents = Math.round(total * 100);
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    console.error('[polar-card-checkout] hold has invalid amount', holdData.id, total);
    return json({ error: 'INVALID_HOLD_AMOUNT', message: 'The card deposit hold has an invalid amount.' }, 500);
  }

  const accessToken = Deno.env.get('POLAR_ACCESS_TOKEN')?.trim();
  const productId = Deno.env.get('POLAR_PRODUCT_ID')?.trim();
  if (!accessToken || !productId) {
    return json(
      {
        error: 'CARD_PROCESSOR_NOT_CONFIGURED',
        message: 'Card checkout is not configured yet. Your hold stays pending for staff review.',
      },
      503,
    );
  }

  const origin = (Deno.env.get('APP_URL')?.trim() || '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s]+$/i.test(origin)) {
    console.error('[polar-card-checkout] APP_URL is missing or invalid');
    return json(
      { error: 'APP_URL_NOT_CONFIGURED', message: 'Card checkout return URL is not configured.' },
      503,
    );
  }

  // Atomic per-hold claim: reuse an unexpired session URL, stop concurrent starts, or reclaim a stale one.
  const { data: claimData, error: claimError } = await supabase.rpc('claim_card_checkout_session', {
    p_ledger_id: holdData.id,
    p_user_id: user.id,
  });
  if (claimError) {
    const message = claimError.message ?? '';
    if (message.includes('CARD_DEPOSIT_NOT_PENDING')) {
      return json({ error: 'CARD_DEPOSIT_NOT_PENDING', message: 'This card deposit hold is no longer pending.' }, 409);
    }
    if (message.includes('CARD_DEPOSIT_NOT_FOUND')) {
      return json({ error: 'CARD_DEPOSIT_NOT_FOUND', message: 'Card deposit hold was not found.' }, 404);
    }
    console.error('[polar-card-checkout] checkout claim failed', claimError);
    return json({ error: 'CHECKOUT_CLAIM_FAILED', message: 'Card checkout could not start. Try again in a moment.' }, 500);
  }
  const claim = (claimData ?? {}) as Record<string, unknown>;
  if (claim.claimed !== true) {
    const existingUrl = String(claim.checkout_url ?? '').trim();
    if (claim.in_progress === true) {
      return json(
        { error: 'CHECKOUT_IN_PROGRESS', message: 'Card checkout is already starting. Try again in a moment.' },
        409,
      );
    }
    if (/^https?:\/\//i.test(existingUrl)) {
      return json({ checkout_id: String(claim.checkout_id ?? ''), url: existingUrl, reused: true });
    }
    return json({ error: 'CHECKOUT_CLAIM_FAILED', message: 'Card checkout could not start. Try again in a moment.' }, 500);
  }
  const claimToken = String(claim.claim_token ?? '');
  if (!UUID_RE.test(claimToken)) {
    console.error('[polar-card-checkout] claim response missing token');
    return json({ error: 'CHECKOUT_CLAIM_FAILED', message: 'Card checkout could not start. Try again in a moment.' }, 500);
  }

  const apiBase = (Deno.env.get('POLAR_API_BASE')?.trim() || 'https://api.polar.sh/v1').replace(/\/+$/, '');
  const apiVersion = Deno.env.get('POLAR_API_VERSION')?.trim() || '2026-10';
  const reference = holdData.reference ?? '';
  const checkoutBody: Record<string, unknown> = {
    products: [productId],
    prices: {
      [productId]: [
        {
          amount_type: 'fixed',
          price_amount: amountCents,
          price_currency: 'usd',
          tax_behavior: 'inclusive',
        },
      ],
    },
    success_url: `${origin}/wallet?card_checkout=success&reference=${encodeURIComponent(reference)}`,
    return_url: `${origin}/wallet`,
    metadata: {
      ledger_id: holdData.id,
      reference,
      user_id: holdData.user_id,
      source: 'vanta_card_deposit',
    },
    customer_metadata: {
      ledger_id: holdData.id,
      user_id: holdData.user_id,
    },
  };
  if (user.email) checkoutBody.customer_email = user.email;

  let response: Response;
  try {
    response = await fetch(`${apiBase}/checkouts/`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Polar-Version': apiVersion,
        Accept: 'application/json',
      },
      body: JSON.stringify(checkoutBody),
    });
  } catch (error) {
    console.error('[polar-card-checkout] Polar request failed', error);
    await releaseClaim(supabase, holdData.id, claimToken);
    return processorError();
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    console.error('[polar-card-checkout] Polar API error', response.status, detail.slice(0, 500));
    await releaseClaim(supabase, holdData.id, claimToken);
    return processorError();
  }

  let checkout: { id?: string; url?: string; expires_at?: string };
  try {
    checkout = (await response.json()) as { id?: string; url?: string; expires_at?: string };
  } catch {
    console.error('[polar-card-checkout] Polar returned invalid JSON');
    await releaseClaim(supabase, holdData.id, claimToken);
    return processorError();
  }
  const url = String(checkout.url ?? '').trim();
  const expiresRaw = String(checkout.expires_at ?? '').trim();
  const expiresAt = Number.isFinite(Date.parse(expiresRaw))
    ? new Date(expiresRaw).toISOString()
    : new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  if (!checkout.id || !/^https?:\/\//i.test(url)) {
    console.error('[polar-card-checkout] Polar checkout response missing id/url', checkout.id);
    await releaseClaim(supabase, holdData.id, claimToken);
    return processorError();
  }

  const { data: savedRows, error: saveError } = await supabase
    .from('card_checkout_sessions')
    .update({ checkout_id: checkout.id, checkout_url: url, expires_at: expiresAt })
    .eq('ledger_id', holdData.id)
    .eq('claim_token', claimToken)
    .select('ledger_id');
  if (saveError || !savedRows || savedRows.length === 0) {
    console.error('[polar-card-checkout] failed to persist checkout session', saveError ?? 'claim no longer current');
  }

  return json({ checkout_id: checkout.id, url, expires_at: expiresAt });
});
