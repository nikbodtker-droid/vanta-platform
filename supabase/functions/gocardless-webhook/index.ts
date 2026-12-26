// POST /functions/v1/gocardless-webhook — GoCardless ACH deposit settlement (verify_jwt = false).
// Verifies the Webhook-Signature HMAC, then on payment confirmation moves the pending ACH
// balance into Available Balance, books deposit + ACH fee ledger rows (idempotent per payment id).
//
// GoCardless sends `Webhook-Signature: <hex hmac-sha256(rawBody, webhook_secret)>`.
// The payment resource is fetched from the GoCardless API when GOCARDENLESS_ACCESS_TOKEN is set
// (amount in pence, metadata.user_id, metadata.reference); otherwise the event's embedded
// `resource` is used for local testing.
// Secrets: GOCARDLESS_WEBHOOK_SECRET, GOCARDLESS_ACCESS_TOKEN (optional for sandbox)
import { serviceClient } from '../_shared/http.ts';

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifySignature(secret: string, rawBody: string, signatureHeader: string): Promise<boolean> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
  return safeEqual(toHex(mac), signatureHeader.trim().toLowerCase());
}

interface PaymentResource {
  id: string;
  amount?: number; // pence
  amount_confirmed?: number;
  status?: string;
  reference?: string;
  metadata?: Record<string, string>;
  links?: { payment?: string };
}

async function fetchPayment(paymentId: string, fallback: PaymentResource | null): Promise<PaymentResource | null> {
  const token = Deno.env.get('GOCARDLESS_ACCESS_TOKEN');
  if (!token) return fallback;
  const response = await fetch(`https://api.gocardless.com/payments/${encodeURIComponent(paymentId)}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'GoCardless-Version': '2015-07-22',
      Accept: 'application/json',
    },
  });
  if (!response.ok) return fallback;
  const data = (await response.json()) as { payments?: PaymentResource };
  return data.payments ?? fallback;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const secret = Deno.env.get('GOCARDLESS_WEBHOOK_SECRET');
  if (!secret) return new Response('Webhook not configured', { status: 500 });

  const rawBody = await req.text();
  const signature = req.headers.get('Webhook-Signature') ?? '';
  if (!(await verifySignature(secret, rawBody, signature))) {
    return new Response('Invalid signature', { status: 403 });
  }

  let payload: { events?: Array<Record<string, unknown>> };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response('Bad JSON', { status: 400 });
  }

  const supabase = serviceClient();

  try {
    for (const event of payload.events ?? []) {
      const resourceType = String(event.resource_type ?? '');
      const action = String(event.action ?? '');
      const links = (event.links ?? {}) as Record<string, string>;
      const embedded = (event.resource ?? null) as PaymentResource | null;
      // Confirmed payments are collected; paid_out means funds settled to the platform.
      if (resourceType !== 'payments' || !['confirmed', 'paid_out'].includes(action)) continue;

      const paymentId = links.payment ?? embedded?.id;
      if (!paymentId) continue;
      const payment = await fetchPayment(paymentId, embedded);
      if (!payment) {
        console.error('[gocardless-webhook] payment not resolved', paymentId);
        continue;
      }

      const userId = payment.metadata?.user_id;
      const amountPence = Number(payment.amount_confirmed ?? payment.amount ?? 0);
      if (!userId || !(amountPence > 0)) {
        console.error('[gocardless-webhook] payment missing metadata.user_id or amount', paymentId);
        continue;
      }
      const gross = Math.round(amountPence) / 100;

      const { data: settings } = await supabase.from('platform_settings').select('ach_fee_pct, ach_fee_cap').eq('id', true).single();
      const feePct = Number(settings?.ach_fee_pct ?? 0.5);
      const feeCap = Number(settings?.ach_fee_cap ?? 5);
      // Product model: the deposit is credited in full; the ACH fee is charged ON TOP at
      // checkout (bank debit = credit + fee) and is never deducted from the wallet credit.
      // `metadata.credit_amount` lets checkout pass the credit explicitly when the collected
      // amount differs (e.g. partial confirmation or processor fees).
      const metaCredit = Number(payment.metadata?.credit_amount ?? 0);
      const credit = metaCredit > 0 ? Math.round(metaCredit * 100) / 100 : gross;
      const fee = Math.min(Math.round(credit * (feePct / 100) * 100) / 100, feeCap);

      const reference = `gc_payment:${paymentId}`;
      const settlementDetail = `GoCardless payment ${paymentId}`;
      // Idempotency 1: legacy settled row keyed by the GoCardless payment id.
      const { data: existingLegacy, error: legacyLookupError } = await supabase
        .from('ledger_transactions')
        .select('id')
        .eq('user_id', userId)
        .eq('type', 'deposit_gocardless')
        .eq('reference', reference)
        .limit(1);
      if (legacyLookupError) {
        console.error('[gocardless-webhook] legacy idempotency lookup failed', legacyLookupError);
        return new Response('Ledger lookup failed', { status: 500 });
      }
      if (existingLegacy && existingLegacy.length > 0) continue;
      // Idempotency 2: a request_deposit pending row settled by an earlier delivery.
      const { data: existingSettled, error: settledLookupError } = await supabase
        .from('ledger_transactions')
        .select('id')
        .eq('user_id', userId)
        .eq('type', 'deposit_gocardless')
        .eq('detail', settlementDetail)
        .limit(1);
      if (settledLookupError) {
        console.error('[gocardless-webhook] settlement idempotency lookup failed', settledLookupError);
        return new Response('Ledger lookup failed', { status: 500 });
      }
      if (existingSettled && existingSettled.length > 0) continue;

      // Settle the pending row created by request_deposit (reference GC-ACH-XXXXXX) when present,
      // so it leaves Transaction History -> Pending. Match the GoCardless metadata reference when
      // provided, otherwise the oldest pending ACH deposit for this user and amount.
      const requestedRefRaw = String(payment.metadata?.reference ?? payment.reference ?? '').trim();
      const requestedRef = /^GC-ACH-[A-Z0-9]{6}$/i.test(requestedRefRaw) ? requestedRefRaw.toUpperCase() : '';
      let pendingQuery = supabase
        .from('ledger_transactions')
        .select('id')
        .eq('user_id', userId)
        .eq('type', 'deposit_gocardless')
        .eq('status', 'pending')
        .eq('amount', credit);
      if (requestedRef) pendingQuery = pendingQuery.eq('reference', requestedRef);
      const { data: pendingRows, error: pendingLookupError } = await pendingQuery
        .order('created_at', { ascending: true })
        .limit(1);
      if (pendingLookupError) {
        console.error('[gocardless-webhook] pending ledger lookup failed', pendingLookupError);
        return new Response('Ledger lookup failed', { status: 500 });
      }
      const pendingRow = pendingRows?.[0] ?? null;
      let settledPending = false;
      if (pendingRow) {
        // The ledger guard permits pending -> posted while amount/user/type/reference/metadata stay frozen.
        const { data: settledRows, error: settleError } = await supabase
          .from('ledger_transactions')
          .update({ status: 'posted', posted_at: new Date().toISOString(), detail: settlementDetail })
          .eq('id', pendingRow.id)
          .eq('status', 'pending')
          .select('id');
        if (settleError) {
          console.error('[gocardless-webhook] pending settlement failed', settleError);
          return new Response('Ledger write failed', { status: 500 });
        }
        // No row updated means a concurrent delivery already settled it: acknowledge and skip.
        if (!settledRows || settledRows.length === 0) continue;
        settledPending = true;
      }

      if (!settledPending) {
        // Legacy path: no request_deposit row (e.g. externally initiated payment).
        // Idempotency: the unique (type, reference) index rejects duplicate deliveries.
        const { error: ledgerError } = await supabase.from('ledger_transactions').insert({
          user_id: userId,
          type: 'deposit_gocardless',
          amount: credit,
          status: 'posted',
          reference,
          title: 'ACH deposit · GoCardless',
          detail: payment.reference ?? paymentId,
          metadata: {
            payment_id: paymentId,
            credit,
            fee,
            bank_debit: Math.round((credit + fee) * 100) / 100,
            event_action: action,
          },
          posted_at: new Date().toISOString(),
        });
        if (ledgerError) {
          // 23505 = already settled — acknowledge and skip wallet mutation.
          if (ledgerError.code === '23505') continue;
          console.error('[gocardless-webhook] ledger deposit failed', ledgerError);
          return new Response('Ledger write failed', { status: 500 });
        }

        if (fee > 0) {
          // Informational fee line only — the fee was collected at checkout, not from the wallet.
          await supabase.from('ledger_transactions').insert({
            user_id: userId,
            type: 'ach_fee',
            amount: -fee,
            status: 'posted',
            reference: `${reference}:fee`,
            title: 'ACH deposit fee (paid at checkout)',
            detail: `${feePct}% of $${credit.toFixed(2)} (capped at $${feeCap.toFixed(2)}); not deducted from wallet credit`,
            metadata: { payment_id: paymentId, fee_pct: feePct, fee_cap: feeCap, paid_at_checkout: true },
            posted_at: new Date().toISOString(),
          });
        }
      }

      // request_deposit already credited unplayed_deposit_balance (playable, 1x playthrough)
      // when the pending row was created, so settling that row must not credit again.
      // Legacy externally initiated payments credit unplayed_deposit_balance here.
      if (!settledPending) {
        const { data: wallet } = await supabase
          .from('wallets')
          .select('unplayed_deposit_balance, pending_ach_balance')
          .eq('user_id', userId)
          .maybeSingle();
        if (wallet) {
          await supabase
            .from('wallets')
            .update({
              pending_ach_balance: Math.max(0, Number(wallet.pending_ach_balance) - credit),
              unplayed_deposit_balance:
                Math.round((Number(wallet.unplayed_deposit_balance) + credit) * 100) / 100,
              updated_at: new Date().toISOString(),
            })
            .eq('user_id', userId);
        }
      }
    }

    // GoCardless retries any non-2xx response, so always acknowledge processed events.
    return new Response(null, { status: 204 });
  } catch (error) {
    console.error('[gocardless-webhook]', error);
    return new Response('Processing error', { status: 500 });
  }
});
