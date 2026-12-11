// A stand-in for the browser push services (FCM, Mozilla autopush, Apple) at
// the Worker's outbound boundary. Pass `service.fetch` as the sender's `send`.
//
// It does what a real push service and the receiving browser do between them:
// checks the VAPID JWT signature and claims (RFC 8292), then decrypts the
// aes128gcm body with the device's private key (RFC 8291). Tests read the
// plaintext each device would show from `service.deliveries`.

type Delivery = { endpoint: string; payload: unknown; ttl: string | null; topic: string | null; urgency: string | null };

const bytes = (value: string) => new Uint8Array(Buffer.from(value, 'base64url'));
const base64url = (value: ArrayBuffer | Uint8Array) => Buffer.from(value instanceof Uint8Array ? value : new Uint8Array(value)).toString('base64url');
const utf8 = (value: string) => new TextEncoder().encode(value);

async function hkdf(salt: Uint8Array<ArrayBuffer>, ikm: BufferSource, info: Uint8Array<ArrayBuffer>, length: number) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

/** A browser push subscription with its private half, as `pushManager.subscribe` would make it. */
export async function createPushDevice(endpoint: string) {
  const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const subscription = { endpoint, expirationTime: null, keys: { p256dh: base64url(publicKey), auth: base64url(auth) } };

  /** Decrypts one aes128gcm push body to the text the service worker would receive. */
  async function decrypt(body: Uint8Array) {
    const salt = body.slice(0, 16);
    const idLength = body[20];
    const senderKey = body.slice(21, 21 + idLength);
    const ciphertext = body.slice(21 + idLength);
    const sender = await crypto.subtle.importKey('raw', senderKey, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: sender }, keys.privateKey, 256);
    const ikm = await hkdf(auth, secret, new Uint8Array([...utf8('WebPush: info\0'), ...publicKey, ...senderKey]), 32);
    const cek = await crypto.subtle.importKey('raw', await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16), 'AES-GCM', false, ['decrypt']);
    const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);
    const padded = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, cek, ciphertext));
    let end = padded.length - 1;
    while (end >= 0 && padded[end] === 0) end -= 1;
    if (padded[end] !== 2) throw new Error('Push record is not a final aes128gcm record');
    return new TextDecoder().decode(padded.slice(0, end));
  }

  return { subscription, decrypt };
}

type Device = Awaited<ReturnType<typeof createPushDevice>>;

async function assertVapid(authorization: string | null, endpoint: string, vapidPublicKey: string) {
  const match = /^vapid t=([^,]+), k=(.+)$/.exec(authorization ?? '');
  if (!match) throw new Error(`Authorization is not a VAPID header: ${authorization}`);
  const [, jwt, key] = match;
  if (key !== vapidPublicKey) throw new Error('VAPID key does not match the Worker key');
  const [header, claims, signature] = jwt.split('.');
  const verifier = await crypto.subtle.importKey('raw', bytes(key), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifier, bytes(signature), utf8(`${header}.${claims}`))) {
    throw new Error('VAPID signature does not verify');
  }
  const { aud, exp, sub } = JSON.parse(Buffer.from(claims, 'base64url').toString()) as { aud: string; exp: number; sub: string };
  if (aud !== new URL(endpoint).origin) throw new Error(`VAPID audience ${aud} is not the endpoint origin`);
  if (exp * 1000 > Date.now() + 24 * 60 * 60 * 1000) throw new Error('VAPID expiry is more than 24 hours away');
  if (!/^(mailto:|https:)/.test(sub)) throw new Error(`VAPID subject ${sub} is not mailto: or https:`);
}

/**
 * A push service holding `devices`. `status` picks each endpoint's answer
 * (default 201 Created). Requests to unknown endpoints fail the test.
 */
export function fakePushService(options: { vapidPublicKey: string; devices: Device[]; status?: (endpoint: string) => number }) {
  const deliveries: Delivery[] = [];
  const failures: unknown[] = [];

  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      const endpoint = String(input);
      const device = options.devices.find((candidate) => candidate.subscription.endpoint === endpoint);
      if (!device) throw new Error(`No device at ${endpoint}`);
      const headers = new Headers(init?.headers);
      await assertVapid(headers.get('authorization'), endpoint, options.vapidPublicKey);
      if (headers.get('content-encoding') !== 'aes128gcm') throw new Error(`Content-Encoding is ${headers.get('content-encoding')}`);
      const status = options.status?.(endpoint) ?? 201;
      if (status === 201) {
        const body = new Uint8Array(await new Response(init?.body).arrayBuffer());
        deliveries.push({ endpoint, payload: JSON.parse(await device.decrypt(body)), ttl: headers.get('ttl'), topic: headers.get('topic'), urgency: headers.get('urgency') });
      }
      return new Response(null, { status });
    } catch (error) {
      failures.push(error);
      throw error;
    }
  }) as typeof globalThis.fetch;

  return { fetch, deliveries, failures };
}

/** A VAPID key pair in the format the Worker reads from its secrets. */
export async function createVapidKeys() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const { d } = await crypto.subtle.exportKey('jwk', keys.privateKey);
  return { publicKey: base64url(await crypto.subtle.exportKey('raw', keys.publicKey)), privateKey: d! };
}
