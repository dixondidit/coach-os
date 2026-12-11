import type { PrescriptionStill } from './prescriptionMedia';

/**
 * The client dashboard's one way to turn a Media Asset identity into a link it
 * can render. Every signed link is private to the client and lives four hours
 * (ADR 0009/0017), so a page asks for each one once and shares the answer:
 * a row's resting still, the poster behind the player, and the print sheet all
 * resolve the same request to the same promise, and a repeat after the link
 * has lapsed signs again. A failed request is not remembered — a retry is a
 * real request.
 */

export type SignedDelivery = { url?: string; iframeUrl?: string; expiresAt: number };

export type ClientMediaRequest =
  | { kind: 'delivery'; mediaAssetStableId: string; variant?: 'still' }
  | { kind: 'thumbnail'; mediaAssetStableId: string; timeSeconds: number }
  | { kind: 'playback'; mediaAssetStableId: string; posterTimeSeconds?: number | null; autoplay?: boolean };

/** The resting still a Prescription rests on, as the request that signs it. A delivery still is the static, bounded variant. */
export function stillRequest(still: Extract<PrescriptionStill, { source: 'signed' }>): ClientMediaRequest {
  return still.endpoint === 'thumbnail'
    ? { kind: 'thumbnail', mediaAssetStableId: still.mediaAssetStableId, timeSeconds: still.timeSeconds ?? 0 }
    : { kind: 'delivery', mediaAssetStableId: still.mediaAssetStableId, variant: 'still' };
}

export function clientMediaRequestKey(request: ClientMediaRequest): string {
  switch (request.kind) {
    case 'delivery': return `delivery:${request.mediaAssetStableId}:${request.variant ?? 'full'}`;
    case 'thumbnail': return `thumbnail:${request.mediaAssetStableId}:${request.timeSeconds}`;
    case 'playback': return `playback:${request.mediaAssetStableId}:${request.posterTimeSeconds ?? 'none'}:${request.autoplay ? 'autoplay' : 'manual'}`;
  }
}

type PageLocation = { origin: string; href: string };

export function clientMediaEndpoint(request: ClientMediaRequest, location: PageLocation): URL {
  const endpoint = new URL(`/api/media/${request.kind}/${encodeURIComponent(request.mediaAssetStableId)}`, location.origin);
  // Local development reads the client from the page's `impersonate` query.
  const impersonate = new URL(location.href).searchParams.get('impersonate');
  if (impersonate) endpoint.searchParams.set('impersonate', impersonate);
  if (request.kind === 'delivery' && request.variant) endpoint.searchParams.set('variant', request.variant);
  if (request.kind === 'thumbnail') endpoint.searchParams.set('timeSeconds', String(request.timeSeconds));
  if (request.kind === 'playback') {
    if (request.posterTimeSeconds !== null && request.posterTimeSeconds !== undefined) endpoint.searchParams.set('posterTimeSeconds', String(request.posterTimeSeconds));
    if (request.autoplay) endpoint.searchParams.set('autoplay', '1');
  }
  return endpoint;
}

export type ClientMediaSigner = {
  /** Rewrites a dashboard API URL for the runtime it is running in — the Coach OS preview proxies it. */
  apiUrl: (input: string | URL) => string;
  fetch?: typeof fetch;
  location?: PageLocation;
  /** Seconds. */
  now?: () => number;
};

/** A link is treated as lapsed this long before it actually is, so an image fetched late still loads. */
const EXPIRY_MARGIN_SECONDS = 60;

type CacheEntry = { promise: Promise<SignedDelivery>; expiresAt: number };
const cache = new Map<string, CacheEntry>();

export function signClientMedia(request: ClientMediaRequest, signer: ClientMediaSigner): Promise<SignedDelivery> {
  const key = clientMediaRequestKey(request);
  const now = signer.now ? signer.now() : Date.now() / 1000;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now + EXPIRY_MARGIN_SECONDS) return cached.promise;

  const entry: CacheEntry = {
    // Unknown until the answer arrives; a concurrent caller joins the flight.
    expiresAt: Number.POSITIVE_INFINITY,
    promise: (async () => {
      const location = signer.location ?? window.location;
      const response = await (signer.fetch ?? fetch)(signer.apiUrl(clientMediaEndpoint(request, location)));
      const payload = await response.json() as { delivery?: SignedDelivery };
      if (!response.ok || !payload.delivery) throw new Error('Media unavailable');
      return payload.delivery;
    })(),
  };
  cache.set(key, entry);
  entry.promise.then(
    (delivery) => { entry.expiresAt = delivery.expiresAt; },
    () => { if (cache.get(key) === entry) cache.delete(key); },
  );
  return entry.promise;
}

/** Forgets every signed link. Tests only. */
export function resetClientMediaSigning() {
  cache.clear();
}
