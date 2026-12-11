/**
 * Cloudflare RealtimeKit webhook verification and payload parsing (#581).
 *
 * RealtimeKit signs the exact raw request body with RSA-SHA256
 * (RSASSA-PKCS1-v1_5 + SHA-256) and sends the Base64 signature in the
 * `rtk-signature` header. The public key is published at
 * `https://api.realtime.cloudflare.com/.well-known/webhooks.json` and may also
 * be pinned via `CF_REALTIME_WEBHOOK_PUBLIC_KEY`.
 */

export const DEFAULT_REALTIME_WEBHOOK_KEY_URL = 'https://api.realtime.cloudflare.com/.well-known/webhooks.json';

const KEY_CACHE_TTL_MS = 60 * 60 * 1000;
const KEY_REFRESH_COOLDOWN_MS = 60 * 1000;

type CachedKey = {
  url: string;
  key: CryptoKey;
  fetchedAt: number;
};

let cachedRemoteKey: CachedKey | null = null;

/** Clears the cached remote public key (used by unit tests). */
export function resetRealtimeWebhookKeyCache(): void {
  cachedRemoteKey = null;
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> | null {
  const cleaned = value.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
  try {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export async function importSpkiPublicKey(pem: string): Promise<CryptoKey> {
  const header = '-----BEGIN PUBLIC KEY-----';
  const footer = '-----END PUBLIC KEY-----';
  const start = pem.indexOf(header);
  const end = pem.indexOf(footer);
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Invalid SPKI PEM public key');
  }
  const body = pem.slice(start + header.length, end);
  const der = decodeBase64(body);
  if (!der || !der.length) throw new Error('Invalid base64 in SPKI public key');
  return crypto.subtle.importKey(
    'spki',
    der,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );
}

async function fetchRemotePublicKey(url: string, fetchFn: typeof fetch): Promise<CryptoKey> {
  // Cloudflare Workers rejects `redirect: 'error'` without the `fetch_redirect_error` compat flag;
  // use `manual` and refuse any 3xx/opaque redirect explicitly.
  const response = await fetchFn(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
    redirect: 'manual',
  });
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Webhook public key endpoint unexpectedly redirected (HTTP ${response.status})`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Webhook public key endpoint answered HTTP ${response.status}`);
  }
  const parsed = await response.json().catch(() => null) as { success?: boolean; data?: { publicKey?: unknown } } | null;
  const pem = typeof parsed?.data?.publicKey === 'string' ? parsed.data.publicKey.trim() : '';
  if (!pem) throw new Error('Webhook public key payload was missing data.publicKey');
  return importSpkiPublicKey(pem);
}

async function verifyWithKey(key: CryptoKey, signatureBytes: Uint8Array<ArrayBuffer>, rawBytes: Uint8Array<ArrayBuffer>): Promise<boolean> {
  return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signatureBytes, rawBytes);
}

export async function verifyRealtimeWebhookSignature(options: {
  rawBody: string | Uint8Array<ArrayBuffer>;
  signatureHeader: string | null;
  publicKeyPem?: string;
  publicKeyUrl?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
}): Promise<boolean> {
  const signature = options.signatureHeader?.trim();
  if (!signature) return false;
  const signatureBytes = decodeBase64(signature);
  if (!signatureBytes || !signatureBytes.length) return false;
  const rawBytes: Uint8Array<ArrayBuffer> = typeof options.rawBody === 'string'
    ? new TextEncoder().encode(options.rawBody)
    : options.rawBody;

  const pinnedPem = options.publicKeyPem?.trim();
  if (pinnedPem) {
    try {
      const key = await importSpkiPublicKey(pinnedPem);
      return await verifyWithKey(key, signatureBytes, rawBytes);
    } catch {
      return false;
    }
  }

  const url = options.publicKeyUrl?.trim() || DEFAULT_REALTIME_WEBHOOK_KEY_URL;
  const fetchFn = options.fetchFn ?? fetch;
  const now = (options.now ?? Date.now)();

  const hasFreshCache = cachedRemoteKey && cachedRemoteKey.url === url && now - cachedRemoteKey.fetchedAt < KEY_CACHE_TTL_MS;
  let key: CryptoKey;
  let fromCache = false;
  if (hasFreshCache) {
    key = cachedRemoteKey!.key;
    fromCache = true;
  } else {
    key = await fetchRemotePublicKey(url, fetchFn);
    cachedRemoteKey = { url, key, fetchedAt: now };
  }

  if (await verifyWithKey(key, signatureBytes, rawBytes)) return true;

  // One refresh on mismatch in case Cloudflare rotated the signing key, throttled to prevent cache-bust DoS.
  if (fromCache && now - cachedRemoteKey!.fetchedAt >= KEY_REFRESH_COOLDOWN_MS) {
    const refreshed = await fetchRemotePublicKey(url, fetchFn);
    cachedRemoteKey = { url, key: refreshed, fetchedAt: now };
    return verifyWithKey(refreshed, signatureBytes, rawBytes);
  }
  return false;
}

export type ParsedRealtimeWebhookEvent =
  | { kind: 'transcript'; event: 'meeting.transcript'; meetingId: string; realtimeSessionId: string }
  | { kind: 'ignored'; event: string };

const SAFE_ID = /^[A-Za-z0-9_-]{4,128}$/;

function safeId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SAFE_ID.test(trimmed) ? trimmed : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Parses a verified RealtimeKit webhook JSON body. Throws on malformed JSON or
 * missing required identifiers for `meeting.transcript`.
 */
export function parseRealtimeWebhookEvent(rawBody: string): ParsedRealtimeWebhookEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new Error('Invalid JSON payload');
  }
  const root = asRecord(parsed);
  if (!root || typeof root.event !== 'string' || !root.event.trim()) {
    throw new Error('Webhook payload is missing event');
  }
  const event = root.event.trim();
  if (event !== 'meeting.transcript') {
    return { kind: 'ignored', event };
  }

  const meeting = asRecord(root.meeting);
  const session = asRecord(root.session);
  const data = asRecord(root.data);

  const meetingId = safeId(meeting?.id) ?? safeId(root.meetingId) ?? safeId(root.meeting_id) ?? safeId(data?.meeting_id);
  const realtimeSessionId =
    safeId(meeting?.sessionId)
    ?? safeId(meeting?.session_id)
    ?? safeId(session?.id)
    ?? safeId(root.sessionId)
    ?? safeId(root.session_id)
    ?? safeId(data?.session_id);

  if (!meetingId || !realtimeSessionId) {
    throw new Error('meeting.transcript payload is missing meeting or session id');
  }
  return { kind: 'transcript', event: 'meeting.transcript', meetingId, realtimeSessionId };
}
