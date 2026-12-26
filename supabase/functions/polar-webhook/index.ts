// POST /functions/v1/polar-webhook — Polar card payment settlement (verify_jwt = false).
// Verifies the Standard Webhooks signature over the raw body, handles `order.paid`, checks the
// order amount/currency/metadata against the pending card hold, then settles it with the
// service role so funds move from Pending into Available Cash automatically.
//
// Secrets: POLAR_WEBHOOK_SECRET (required), POLAR_ACCESS_TOKEN (optional order API re-check),
//          POLAR_API_BASE (optional), POLAR_API_VERSION (optional, default 2026-10).
import { json, serviceClient } from '../_shared/http.ts';
import { verifyPolarWebhookSignature } from '../_shared/polar.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CARD_REF_RE = /^GC-CARD-[A-Z0-9]{6}$/i;

interface PolarOrder {
  id?: string;
  status?: string;
  paid?: boolean;
  total_amount?: number;
  currency?: string;
  metadata?: Record<string, unknown>;
}

interface LedgerHold {
  id: string;
  user_id: string;
  type: string;
  status: string;
  reference: string | null;
  amount: number;
  metadata: Record<string, unknown> | null;
}

async function fetchOrder(orderId: string, fallback: PolarOrder): Promise<PolarOrder> {
  const token = Deno.env.get('POLAR_ACCESS_TOKEN')?.trim();
  if (!token) return fallback;
  const apiBase = (Deno.env.get('POLAR_API_BASE')?.trim() || 'https://api.polar.sh/v1').replace(/\/+$/, '');
  const apiVersion = Deno.env.get('POLAR_API_VERSION')?.trim() || '2026-10';
  try {
    const response = await fetch(`${apiBase}/orders/${encodeURIComponent(orderId)}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Polar-Version': apiVersion,
        Accept: 'application/json',
      },
    });
    if (!response.ok) {
      console.error('[polar-webhook] order re-check failed', orderId, response.status);
      return fallback;
    }
    const payload = (await response.json()) as Record<string, unknown>;
    const order = (payload.order && typeof payload.order === 'object' ? payload.order : payload) as PolarOrder;
    return order && typeof order === 'object' ? order : fallback;
  } catch (error) {
    console.error('[polar-webhook] order re-check error', orderId, error);
    return fallback;
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const secret = Deno.env.get('POLAR_WEBHOOK_SECRET')?.trim();
  if (!secret) return new Response('Webhook not configured', { status: 500 });

  const rawBody = await req.text();
  if (!(await verifyPolarWebhookSignature(rawBody, req.headers, secret))) {
    return new Response('Invalid signature', { status: 403 });
  }

  let event: Record<string, unknown>;
  try {
    event = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return new Response('Bad JSON', { status: 400 });
  }
  if (!event || typeof event !== 'object') return new Response('Bad JSON', { status: 400 });

  const eventType = String(event.type ?? '');
  if (eventType !== 'order.paid') {
    return json({ received: true, ignored: true, reason: 'event_type' }, 202);
  }

  const embedded = (event.data ?? null) as PolarOrder | null;
  if (!embedded || typeof embedded !== 'object') {
    return json({ error: 'INVALID_EVENT', message: 'Missing order data.' }, 400);
  }
  const orderId = String(embedded.id ?? '').trim();
  if (!orderId) return json({ error: 'INVALID_EVENT', message: 'Missing order id.' }, 400);

  const order = await fetchOrder(orderId, embedded);
  if (String(order.status ?? '').toLowerCase() !== 'paid' || order.paid === false) {
    return json({ error: 'ORDER_NOT_PAID', message: 'Order is not paid.' }, 409);
  }
  if (String(order.currency ?? '').toLowerCase() !== 'usd') {
    return json({ error: 'UNSUPPORTED_CURRENCY', message: 'Only USD card deposits are supported.' }, 422);
  }
  const totalCents = Number(order.total_amount);
  if (!Number.isInteger(totalCents) || totalCents <= 0) {
    return json({ error: 'INVALID_AMOUNT', message: 'Order amount is invalid.' }, 400);
  }

  const metadata =
    order.metadata && typeof order.metadata === 'object' ? (order.metadata as Record<string, unknown>) : {};
  const ledgerIdRaw = String(metadata.ledger_id ?? '').trim();
  const referenceRaw = String(metadata.reference ?? '').trim().toUpperCase();
  const userIdRaw = String(metadata.user_id ?? '').trim();
  const hasLedgerId = UUID_RE.test(ledgerIdRaw);
  const hasReference = CARD_REF_RE.test(referenceRaw);
  if (!hasLedgerId && !hasReference) {
    return json(
      { error: 'MISSING_HOLD_METADATA', message: 'Webhook metadata does not identify a card deposit hold.' },
      400,
    );
  }

  const supabase = serviceClient();
  let query = supabase
    .from('ledger_transactions')
    .select('id, user_id, type, status, reference, amount, metadata')
    .eq('type', 'deposit_card');
  query = hasLedgerId ? query.eq('id', ledgerIdRaw) : query.eq('reference', referenceRaw.toUpperCase());
  const { data: holds, error: holdError } = await query.limit(1);
  if (holdError) {
    console.error('[polar-webhook] hold lookup failed', holdError);
    return new Response('Ledger lookup failed', { status: 500 });
  }
  const hold = (holds?.[0] ?? null) as LedgerHold | null;
  if (!hold) return json({ error: 'CARD_DEPOSIT_NOT_FOUND', message: 'Card deposit hold was not found.' }, 404);

  if (userIdRaw && userIdRaw !== hold.user_id) {
    return json({ error: 'HOLD_USER_MISMATCH', message: 'Payment metadata does not match the card hold owner.' }, 409);
  }
  if (referenceRaw && referenceRaw !== String(hold.reference ?? '').toUpperCase()) {
    return json({ error: 'HOLD_REFERENCE_MISMATCH', message: 'Payment metadata does not match the card hold.' }, 409);
  }

  const expectedCents = Math.round(Number(hold.metadata?.total ?? hold.amount) * 100);
  if (!Number.isFinite(expectedCents) || totalCents !== expectedCents) {
    return json(
      { error: 'CARD_PAYMENT_AMOUNT_MISMATCH', message: 'Payment amount does not match the card deposit hold.' },
      409,
    );
  }

  // Duplicate delivery (or a staff settlement that already won the race): acknowledge, never credit twice.
  if (hold.status === 'posted') {
    return json({ received: true, already_settled: true, ledger_id: hold.id }, 200);
  }
  if (hold.status !== 'pending') {
    return json({ error: 'CARD_DEPOSIT_NOT_PENDING', message: 'Card deposit hold is not pending.' }, 409);
  }

  const webhookId = req.headers.get('webhook-id')?.trim() || null;
  const { data: settled, error: settleError } = await supabase.rpc('settle_card_deposit_from_processor', {
    p_ledger_id: hold.id,
    p_processor: 'polar',
    p_processor_payment_id: orderId,
    p_amount_cents: expectedCents,
    p_event_id: webhookId,
  });
  if (settleError) {
    const message = settleError.message ?? '';
    if (message.includes('CARD_DEPOSIT_NOT_PENDING')) {
      const { data: latest } = await supabase
        .from('ledger_transactions')
        .select('status')
        .eq('id', hold.id)
        .maybeSingle<{ status: string }>();
      if (latest?.status === 'posted') {
        return json({ received: true, already_settled: true, ledger_id: hold.id }, 200);
      }
      return json({ error: 'CARD_DEPOSIT_NOT_PENDING', message: 'Card deposit hold is not pending.' }, 409);
    }
    if (message.includes('CARD_DEPOSIT_NOT_FOUND')) {
      return json({ error: 'CARD_DEPOSIT_NOT_FOUND', message: 'Card deposit hold was not found.' }, 404);
    }
    if (message.includes('CARD_PAYMENT_AMOUNT_MISMATCH')) {
      return json(
        { error: 'CARD_PAYMENT_AMOUNT_MISMATCH', message: 'Payment amount does not match the card deposit hold.' },
        409,
      );
    }
    console.error('[polar-webhook] settlement failed', settleError);
    return new Response('Settlement failed', { status: 500 });
  }

  const result = (settled ?? {}) as Record<string, unknown>;
  return json(
    {
      received: true,
      settled: true,
      ledger_id: hold.id,
      reference: hold.reference,
      amount: Number(result.amount ?? hold.amount),
      processor_payment_id: orderId,
    },
    200,
  );
});
