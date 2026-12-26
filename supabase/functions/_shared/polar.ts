// Shared Polar (Standard Webhooks) helpers for Supabase Edge Functions.
// Polar signs `{webhook-id}.{webhook-timestamp}.{rawBody}` with HMAC-SHA256 and
// sends `webhook-signature: v1,<base64>`. Secrets generated before 2026-09-08 use
// the UTF-8 bytes of the full `whsec_...` secret; newer secrets use the base64-decoded
// suffix. Both keys are tried, matching the official Polar SDK.

const TOLERANCE_SECONDS = 5 * 60;

function decodeBase64(value: string): Uint8Array | null {
  try {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

type HeaderInput = Headers | Record<string, string | undefined>;

function readHeader(input: HeaderInput, name: string): string {
  if (input instanceof Headers) return input.get(name) ?? '';
  const lower = Object.fromEntries(
    Object.entries(input).map(([key, value]) => [key.toLowerCase(), value ?? '']),
  );
  return lower[name] ?? '';
}

async function importSigningKeys(secret: string): Promise<CryptoKey[]> {
  const candidates: Uint8Array[] = [new TextEncoder().encode(secret)];
  if (secret.startsWith('whsec_')) {
    const decoded = decodeBase64(secret.slice('whsec_'.length));
    if (decoded && decoded.byteLength > 0) candidates.push(decoded);
  }
  return Promise.all(
    candidates.map((key) =>
      crypto.subtle.importKey(
        'raw',
        key as BufferSource,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['verify'],
      ),
    ),
  );
}

/** Verify a Polar webhook signature against the raw request body. */
export async function verifyPolarWebhookSignature(
  rawBody: string,
  headers: HeaderInput,
  secret: string,
  nowSeconds: number = Date.now() / 1000,
): Promise<boolean> {
  if (!secret) return false;
  const id = readHeader(headers, 'webhook-id').trim();
  const timestampRaw = readHeader(headers, 'webhook-timestamp').trim();
  const signatureHeader = readHeader(headers, 'webhook-signature').trim();
  if (!id || !timestampRaw || !signatureHeader) return false;

  const timestamp = Number(timestampRaw);
  if (!Number.isFinite(timestamp)) return false;
  if (Math.abs(nowSeconds - timestamp) > TOLERANCE_SECONDS) return false;

  const signedContent = `${id}.${Math.floor(timestamp)}.${rawBody}`;
  const signedBytes = new TextEncoder().encode(signedContent);
  const keys = await importSigningKeys(secret);

  for (const entry of signatureHeader.split(/\s+/)) {
    const [version, encoded] = entry.split(',', 2);
    if (version !== 'v1' || !encoded) continue;
    const provided = decodeBase64(encoded);
    if (!provided) continue;
    for (const key of keys) {
      const valid = await crypto.subtle.verify(
        'HMAC',
        key,
        provided as BufferSource,
        signedBytes as BufferSource,
      );
      if (valid) return true;
    }
  }
  return false;
}
