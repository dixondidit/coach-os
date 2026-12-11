import { CloudflareManagementTransport, MediaProviderRequestError } from './cloudflareManagementTransport';

export { MediaProviderRequestError } from './cloudflareManagementTransport';

export interface CloudflareImagesManagementConfig {
  accountId: string;
  apiToken: string;
  signingKey: string;
  apiBaseUrl?: string;
  fetch?: typeof fetch;
}

/**
 * Every image we upload is private (signed URLs only), so Cloudflare assigns its
 * id: it refuses to make an image with a custom id private ("The image contains
 * a custom ID and cannot be set to private"). Neither request takes an id.
 */
export interface DirectImageUploadRequest {
  expiresAt: string;
  metadata: Record<string, string | number | boolean>;
}

export interface DirectImageUpload {
  providerAssetId: string;
  uploadUrl: string;
}

export interface RemoteImageImportRequest {
  sourceUrl: string;
  metadata: Record<string, string | number | boolean>;
}

/**
 * What Cloudflare's image details say about an image, without its bytes:
 * `GET /images/v1/{id}` alone. This is everything Cloudflare tells us about an
 * image on this account (see `inspectDetails`).
 */
export interface InspectedCloudflareImage {
  providerAssetId: string;
  filename: string | null;
  uploadedAt: string | null;
  requireSignedUrls: boolean;
  draft: boolean;
  metadata: Record<string, unknown>;
  deliveryUrl: string;
}

/**
 * Image details plus facts measured from the original bytes. Only
 * `inspectWithBytes` produces this, and only where the account permits
 * `GET /images/v1/{id}/blob` — which this one does not (#110, #332).
 */
export interface CloudflareImageWithBytes extends InspectedCloudflareImage {
  contentType: string;
  width: number | null;
  height: number | null;
  sizeBytes: number;
  contentFingerprint: string;
}

interface CloudflareImageDetails {
  id?: string;
  filename?: string;
  uploaded?: string;
  requireSignedURLs?: boolean;
  draft?: boolean;
  meta?: unknown;
  variants?: string[];
}

export class CloudflareImagesManagementAdapter {
  private readonly transport: CloudflareManagementTransport;

  constructor(private readonly config: CloudflareImagesManagementConfig) {
    this.transport = new CloudflareManagementTransport({
      apiToken: config.apiToken,
      serviceName: 'Cloudflare Images',
      fetch: config.fetch,
    });
  }

  async createDirectUpload(input: DirectImageUploadRequest): Promise<DirectImageUpload> {
    const body = new FormData();
    body.set('expiry', input.expiresAt);
    body.set('metadata', JSON.stringify(input.metadata));
    body.set('requireSignedURLs', 'true');
    const payload = await this.transport.json<{ id?: string; uploadURL?: string }>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/images/v2/direct_upload`),
      { method: 'POST', body },
    );
    if (!payload.result?.id || !payload.result.uploadURL) {
      throw new MediaProviderRequestError('Cloudflare Images did not return an upload URL', 'indeterminate');
    }
    return { providerAssetId: payload.result.id, uploadUrl: payload.result.uploadURL };
  }

  async importFromUrl(input: RemoteImageImportRequest): Promise<{ providerAssetId: string }> {
    const body = new FormData();
    body.set('url', input.sourceUrl);
    body.set('metadata', JSON.stringify(input.metadata));
    body.set('requireSignedURLs', 'true');
    const payload = await this.transport.json<CloudflareImageDetails>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/images/v1`),
      { method: 'POST', body },
      { failureMessage: (status) => `Cloudflare Images could not import the remote image (${status})` },
    );
    if (!payload.result?.id) {
      throw new MediaProviderRequestError('Cloudflare Images did not return the imported image identity', 'indeterminate');
    }
    return { providerAssetId: payload.result.id };
  }

  /**
   * The details-only inspection every image path uses: upload verification,
   * remote-import verification, adoption, coach reply attachments and Media
   * Reconciliation. One `GET /images/v1/{id}`, never the bytes.
   *
   * `GET /images/v1/{id}/blob` returns 403 "Authentication error" on this
   * account, although Cloudflare documents the same permissions for it as for
   * the details call. Every path that downloaded the original failed on it in
   * turn: adoption (fixed in `9560091`), reconciliation (#110), and upload and
   * import verification (#332). So nothing that has to succeed reads the bytes.
   *
   * What the details cannot say — content type, dimensions, size, fingerprint —
   * is left to the caller to treat as *not observed*, never as absent. A
   * missing delivery variant is a definite failure: without one the image can
   * be neither previewed nor delivered.
   */
  async inspectDetails(providerAssetId: string): Promise<InspectedCloudflareImage> {
    const payload = await this.transport.json<CloudflareImageDetails>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/images/v1/${encodeURIComponent(providerAssetId)}`),
    );
    const image = payload.result;
    if (!image?.id) throw new MediaProviderRequestError('Cloudflare Images did not return image details', 'indeterminate');
    const deliveryUrl = (image.variants || []).find(isCloudflareDeliveryUrl);
    if (!deliveryUrl) throw new MediaProviderRequestError('Cloudflare Images did not return a delivery variant', 'failed', 422);
    return {
      providerAssetId: image.id,
      filename: image.filename || null,
      uploadedAt: image.uploaded || null,
      requireSignedUrls: image.requireSignedURLs === true,
      draft: image.draft === true,
      metadata: recordValue(image.meta),
      deliveryUrl,
    };
  }

  /**
   * Details plus facts measured from the original bytes, via
   * `GET /images/v1/{id}/blob`.
   *
   * **This account refuses that endpoint (403).** The only caller is Media
   * Reconciliation's per-asset sweep, which attempts it once per run and falls
   * back to `inspectDetails` on a 401/403 (#110), so an account that permits
   * the download still gets a fingerprint. Never use it for anything that must
   * succeed — verification in particular (#332).
   */
  async inspectWithBytes(providerAssetId: string): Promise<CloudflareImageWithBytes> {
    const details = await this.inspectDetails(providerAssetId);
    const blobUrl = providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/images/v1/${encodeURIComponent(providerAssetId)}/blob`);
    const blobResponse = await this.transport.raw(blobUrl, {}, {
      failureMessage: (status) => `Cloudflare Images could not inspect the uploaded image (${status})`,
    });
    const bytes = new Uint8Array(await blobResponse.arrayBuffer());
    const facts = inspectImageBytes(bytes);
    if (!facts.contentType) throw new MediaProviderRequestError('Uploaded content is not a supported image', 'failed', 422);
    return {
      ...details,
      contentType: facts.contentType,
      width: facts.width,
      height: facts.height,
      sizeBytes: bytes.byteLength,
      contentFingerprint: await sha256Fingerprint(bytes),
    };
  }

  async setAccessPolicy(providerAssetId: string, accessPolicy: 'private' | 'public') {
    const requireSignedUrls = accessPolicy === 'private';
    const payload = await this.transport.json<CloudflareImageDetails>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/images/v1/${encodeURIComponent(providerAssetId)}`),
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requireSignedURLs: requireSignedUrls }),
      },
      { failureMessage: (status) => `Cloudflare Images could not update access (${status})` },
    );
    if (payload.result?.requireSignedURLs !== requireSignedUrls) {
      throw new MediaProviderRequestError('Cloudflare Images did not confirm the access policy', 'indeterminate');
    }
    // Cloudflare rotates the image id when the access policy changes, which
    // invalidates every delivery URL built from the old one. The response
    // carries the new identity, so the caller is told rather than left holding
    // an id that has just stopped existing.
    return {
      requireSignedUrls,
      providerAssetId: payload.result.id || providerAssetId,
      deliveryUrl: (payload.result.variants || []).find(isCloudflareDeliveryUrl),
    };
  }

  /**
   * Write our ownership metadata onto an image we manage.
   *
   * The caller supplies the *complete* metadata object: Cloudflare replaces
   * rather than merges it, so anything omitted here is erased at the provider.
   *
   * The response identity is returned for the same reason `setAccessPolicy`
   * returns it — Cloudflare has been observed rotating an image's id on a
   * change, which invalidates every delivery URL built from the old one. It is
   * reported rather than assumed unchanged.
   */
  async setOwnershipMetadata(providerAssetId: string, metadata: Record<string, string | number | boolean>) {
    const payload = await this.transport.json<CloudflareImageDetails>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/images/v1/${encodeURIComponent(providerAssetId)}`),
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ metadata }),
      },
      { failureMessage: (status) => `Cloudflare Images could not update ownership metadata (${status})` },
    );
    if (!payload.result?.id) {
      throw new MediaProviderRequestError('Cloudflare Images did not confirm the ownership metadata', 'indeterminate');
    }
    return {
      providerAssetId: payload.result.id,
      deliveryUrl: (payload.result.variants || []).find(isCloudflareDeliveryUrl),
    };
  }

  async inspectAsset(providerAssetId: string) {
    const payload = await this.transport.json<CloudflareImageDetails>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/images/v1/${encodeURIComponent(providerAssetId)}`),
    );
    const image = payload.result;
    if (!image?.id) throw new MediaProviderRequestError('Cloudflare Images did not return image details', 'indeterminate');
    return {
      providerAssetId: image.id,
      exists: true,
      private: image.requireSignedURLs === true,
      ready: image.draft !== true,
      scheduledDeletionAt: null,
    };
  }

  async deleteAsset(providerAssetId: string): Promise<void> {
    await this.transport.json<unknown>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/images/v1/${encodeURIComponent(providerAssetId)}`),
      { method: 'DELETE' },
      { failureMessage: (status) => `Cloudflare Images could not delete the asset (${status})` },
    );
  }

  async signPreview(deliveryUrl: string, expiresAt: number): Promise<{ url: string; expiresAt: number }> {
    return signCloudflareImagePreview(deliveryUrl, this.config.signingKey, expiresAt);
  }

  /** The asset as its resting still — see `signCloudflareImageStill`. */
  async signStill(deliveryUrl: string, now: number, transformOrigin?: string): Promise<{ url: string; expiresAt: number }> {
    return signCloudflareImageStill(deliveryUrl, this.config.signingKey, now, transformOrigin);
  }

}

async function sha256Fingerprint(bytes: Uint8Array) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice().buffer));
  return `sha256:${bytesToHex(digest)}`;
}

export async function signCloudflareImagePreview(deliveryUrl: string, signingKey: string, expiresAt: number): Promise<{ url: string; expiresAt: number }> {
    const url = new URL(deliveryUrl);
    if (!isCloudflareDeliveryUrl(url.toString())) throw new Error('Invalid Cloudflare Images delivery URL');
    url.searchParams.set('exp', String(expiresAt));
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(signingKey),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const value = `${url.pathname}?${url.searchParams.toString()}`;
    const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value));
    url.searchParams.set('sig', bytesToHex(new Uint8Array(signature)));
    return { url: url.toString(), expiresAt };
}

/** Still links are cut at these boundaries, so everyone asking inside a window gets the same link. */
export const STILL_WINDOW_SECONDS = 2 * 60 * 60;

/** What a resting still asks the zone's image transformation for: one frame, scaled to fit 640×480. */
export const STILL_TRANSFORM_OPTIONS = 'anim=false,width=640,height=480,fit=scale-down';

/**
 * When a still signed at `now` lapses: the end of the window after the current
 * one, so the link lives between two and four hours — inside ADR 0009/0017's
 * four — and is byte-identical for every viewer inside a window. That is what
 * lets the zone cache one transformation per asset per window rather than one
 * per viewer.
 */
export function stillExpiresAt(now: number): number {
  return (Math.floor(now / STILL_WINDOW_SECONDS) + 2) * STILL_WINDOW_SECONDS;
}

/**
 * The same asset as a resting still: one static frame (an animation's first),
 * scaled to fit 640×480 — what a row, a grid or paper shows in place of the
 * full upload. The frame comes from the zone's image transformation over the
 * *signed* upload. It cannot be a flexible variant of the upload: Cloudflare
 * will not serve one for an image that requires a signed URL, whatever
 * signature is attached (`403 err=9425`), so the signature goes on the upload
 * and the resizing happens on the zone. The transformation reads the upload
 * through the zone's own Cloudflare Images path (`/cdn-cgi/imagedelivery/`,
 * which honours the same signature) rather than from imagedelivery.net, which
 * the resizer cannot fetch (`err=9524`); that also makes the source same-zone,
 * so no source allowlist is involved. The signed path and query ride inside the
 * transformation URL, so what it fetches is still private and lapses with the
 * signature.
 */
export function stillTransformUrl(signedDeliveryUrl: string, transformOrigin: string): string {
  if (!isCloudflareDeliveryUrl(signedDeliveryUrl)) throw new Error('Invalid Cloudflare Images delivery URL');
  const signed = new URL(signedDeliveryUrl);
  const zone = new URL(transformOrigin).origin;
  return `${zone}/cdn-cgi/image/${STILL_TRANSFORM_OPTIONS}/${zone}/cdn-cgi/imagedelivery${signed.pathname}${signed.search}`;
}

/**
 * Signs a resting still: the upload, at the window's expiry, wrapped in the
 * zone transformation when a transform origin is configured. Without one the
 * still is the signed upload itself — full size, and an animation keeps
 * moving — the degraded shape of a still, never a broken image.
 */
export async function signCloudflareImageStill(deliveryUrl: string, signingKey: string, now: number, transformOrigin?: string): Promise<{ url: string; expiresAt: number }> {
  const signed = await signCloudflareImagePreview(deliveryUrl, signingKey, stillExpiresAt(now));
  return transformOrigin ? { url: stillTransformUrl(signed.url, transformOrigin), expiresAt: signed.expiresAt } : signed;
}

export function inspectImageBytes(bytes: Uint8Array): { contentType: string | null; width: number | null; height: number | null } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 24
    && bytes[0] === 0x89
    && ascii(bytes, 1, 3) === 'PNG'
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a) {
    return { contentType: 'image/png', width: positive(view.getUint32(16)), height: positive(view.getUint32(20)) };
  }
  if (bytes.length >= 10 && (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a')) {
    return { contentType: 'image/gif', width: positive(view.getUint16(6, true)), height: positive(view.getUint16(8, true)) };
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    const dimensions = readWebpDimensions(bytes, view);
    return { contentType: 'image/webp', ...dimensions };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return { contentType: 'image/jpeg', ...readJpegDimensions(bytes, view) };
  }
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === 'ftyp') {
    const brand = ascii(bytes, 8, 4);
    if (brand === 'avif' || brand === 'avis') return { contentType: 'image/avif', width: null, height: null };
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) return { contentType: 'image/heic', width: null, height: null };
  }
  const prefix = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 2048))).trimStart().toLowerCase();
  if (prefix.startsWith('<svg') || (prefix.startsWith('<?xml') && prefix.includes('<svg'))) {
    return { contentType: 'image/svg+xml', width: null, height: null };
  }
  return { contentType: null, width: null, height: null };
}

function providerUrl(apiBaseUrl: string | undefined, path: string) {
  const base = apiBaseUrl || 'https://api.cloudflare.com/client/v4';
  return new URL(path, base.endsWith('/') ? base : `${base}/`);
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function isCloudflareDeliveryUrl(value: string) {
  try {
    return new URL(value).origin === 'https://imagedelivery.net';
  } catch {
    return false;
  }
}

function readJpegDimensions(bytes: Uint8Array, view: DataView) {
  let offset = 2;
  while (offset + 8 < bytes.length) {
    if (bytes[offset] !== 0xff) { offset += 1; continue; }
    const marker = bytes[offset + 1];
    const length = view.getUint16(offset + 2);
    if (marker >= 0xc0 && marker <= 0xc3) {
      return { width: positive(view.getUint16(offset + 7)), height: positive(view.getUint16(offset + 5)) };
    }
    if (length < 2) break;
    offset += 2 + length;
  }
  return { width: null, height: null };
}

function readWebpDimensions(bytes: Uint8Array, view: DataView) {
  if (bytes.length >= 30 && ascii(bytes, 12, 4) === 'VP8X') {
    return { width: 1 + uint24(view, 24), height: 1 + uint24(view, 27) };
  }
  return { width: null, height: null };
}

function ascii(bytes: Uint8Array, offset: number, length: number) {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function uint24(view: DataView, offset: number) {
  return view.getUint8(offset) | view.getUint8(offset + 1) << 8 | view.getUint8(offset + 2) << 16;
}

function positive(value: number) {
  return value > 0 ? value : null;
}

function bytesToHex(bytes: Uint8Array) {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
}
