import { CloudflareManagementTransport, MediaProviderRequestError } from './cloudflareManagementTransport';
import type { MediaCaptionTrack } from './mediaModel';
import { streamContentTypeForFilename } from './mediaStreamPolicy';

export interface CloudflareStreamManagementConfig {
  accountId: string;
  apiToken: string;
  apiBaseUrl?: string;
  fetch?: typeof fetch;
  /**
   * A Stream signing key, as `POST /stream/keys` returns it: `jwk` is the
   * base64-encoded JWK (raw JSON also works). With one, playback, thumbnail
   * and download tokens are signed here instead of by the `/token` API.
   */
  signingKey?: { id: string; jwk: string };
}

export interface TusStreamUploadRequest {
  filename: string;
  sizeBytes: number;
  expiresAt: string;
  maxDurationSeconds: number;
  metadata: Record<string, string>;
  /** Sent as Upload-Creator; Stream records it as the video's `creator`. */
  creator?: string;
  /** ISO time at which Stream deletes the video (at least 30 days out). */
  scheduledDeletion?: string;
}

export interface TusStreamUpload {
  providerAssetId: string;
  uploadUrl: string;
}

export interface RemoteStreamImportRequest {
  sourceUrl: string;
  maxDurationSeconds: number;
  metadata: Record<string, string>;
}

export interface InspectedStreamVideo {
  providerAssetId: string;
  filename: string | null;
  contentType: string | null;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  sizeBytes: number | null;
  uploadedAt: string | null;
  modifiedAt: string | null;
  requireSignedUrls: boolean;
  readyToStream: boolean;
  state: 'processing' | 'ready' | 'error' | 'unknown';
  progressPercent: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  metadata: Record<string, unknown>;
  creator: string | null;
  previewUrl: string | null;
  thumbnailUrl: string | null;
  scheduledDeletionAt: string | null;
}

export type StreamCaptionTrack = MediaCaptionTrack;

export interface StreamDownloadState {
  status: 'inprogress' | 'ready' | 'error';
  percentComplete: number | null;
}

interface CloudflareStreamVideo {
  uid?: string;
  uploaded?: string;
  modified?: string;
  duration?: number;
  size?: number;
  input?: { width?: number; height?: number };
  meta?: unknown;
  creator?: string;
  preview?: string;
  thumbnail?: string;
  requireSignedURLs?: boolean;
  readyToStream?: boolean;
  scheduledDeletion?: string;
  status?: {
    state?: string;
    pctComplete?: string;
    errorReasonCode?: string;
    errorReasonText?: string;
    errReasonCode?: string;
    errReasonText?: string;
  };
}

interface CloudflareStreamCaption {
  language?: string;
  label?: string;
  generated?: boolean;
  status?: string;
}

export class CloudflareStreamManagementAdapter {
  private readonly transport: CloudflareManagementTransport;
  private localSigningKey: Promise<CryptoKey | null> | undefined;

  constructor(private readonly config: CloudflareStreamManagementConfig) {
    this.transport = new CloudflareManagementTransport({
      apiToken: config.apiToken,
      serviceName: 'Cloudflare Stream',
      fetch: config.fetch,
    });
  }

  async createTusUpload(input: TusStreamUploadRequest): Promise<TusStreamUpload> {
    const metadata = [
      encodeTusMetadata('name', input.filename),
      'requiresignedurls',
      encodeTusMetadata('expiry', input.expiresAt),
      encodeTusMetadata('maxdurationseconds', String(input.maxDurationSeconds)),
      ...(input.scheduledDeletion ? [encodeTusMetadata('scheduleddeletion', input.scheduledDeletion)] : []),
      ...Object.entries(input.metadata).map(([key, value]) => encodeTusMetadata(key, value)),
    ];
    const response = await this.transport.raw(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream?direct_user=true`),
      {
        method: 'POST',
        headers: {
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(input.sizeBytes),
          'Upload-Metadata': metadata.join(','),
          ...(input.creator ? { 'Upload-Creator': input.creator } : {}),
        },
      },
      { failureMessage: (status) => `Cloudflare Stream upload reservation failed (${status})` },
    );
    const uploadUrl = response.headers.get('Location');
    const providerAssetId = response.headers.get('stream-media-id');
    if (!uploadUrl || !providerAssetId) {
      throw new MediaProviderRequestError('Cloudflare Stream did not return an upload URL', 'indeterminate');
    }
    return { providerAssetId, uploadUrl };
  }

  async importFromUrl(input: RemoteStreamImportRequest): Promise<{ providerAssetId: string }> {
    const payload = await this.transport.json<CloudflareStreamVideo>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream/copy`),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          input: input.sourceUrl,
          requireSignedURLs: true,
          maxDurationSeconds: input.maxDurationSeconds,
          meta: input.metadata,
        }),
      },
      { failureMessage: (status) => `Cloudflare Stream could not import the remote video (${status})` },
    );
    if (!payload.result?.uid) {
      throw new MediaProviderRequestError('Cloudflare Stream did not return the imported video identity', 'indeterminate');
    }
    if (payload.result.requireSignedURLs !== true) {
      throw new MediaProviderRequestError('Imported Stream video is not private', 'failed', 422);
    }
    return { providerAssetId: payload.result.uid };
  }

  async inspectVideo(providerAssetId: string): Promise<InspectedStreamVideo> {
    const video = await this.inspectVideoDetails(providerAssetId);
    const metadata = recordValue(video.meta);
    const filename = typeof metadata.name === 'string' ? metadata.name : null;
    return {
      providerAssetId: video.uid,
      filename,
      contentType: filename ? streamContentTypeForFilename(filename) : null,
      width: positiveNumber(video.input?.width),
      height: positiveNumber(video.input?.height),
      durationSeconds: nonNegativeNumber(video.duration),
      sizeBytes: nonNegativeNumber(video.size),
      uploadedAt: video.uploaded || null,
      modifiedAt: video.modified || null,
      requireSignedUrls: video.requireSignedURLs === true,
      readyToStream: video.readyToStream === true,
      state: streamState(video.status?.state, video.readyToStream === true),
      progressPercent: numericString(video.status?.pctComplete),
      errorCode: video.status?.errorReasonCode || video.status?.errReasonCode || null,
      errorMessage: video.status?.errorReasonText || video.status?.errReasonText || null,
      metadata,
      creator: video.creator || null,
      previewUrl: video.preview || null,
      thumbnailUrl: video.thumbnail || null,
      scheduledDeletionAt: video.scheduledDeletion || null,
    };
  }

  async setAccessPolicy(providerAssetId: string, accessPolicy: 'private' | 'public') {
    const requireSignedUrls = accessPolicy === 'private';
    const payload = await this.transport.json<CloudflareStreamVideo>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream/${encodeURIComponent(providerAssetId)}`),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requireSignedURLs: requireSignedUrls }),
      },
      { failureMessage: (status) => `Cloudflare Stream could not update access (${status})` },
    );
    if (payload.result?.requireSignedURLs !== requireSignedUrls) {
      throw new MediaProviderRequestError('Cloudflare Stream did not confirm the access policy', 'indeterminate');
    }
    // Stream keeps its uid across an access-policy change, unlike Images. The
    // identity is reported the same way regardless, so the caller never has to
    // know which providers rotate.
    return { requireSignedUrls, providerAssetId: payload.result.uid || providerAssetId };
  }

  /**
   * Write our ownership metadata onto a video we manage.
   *
   * The caller supplies the complete `meta` object, as Stream replaces it. The
   * uid is returned for symmetry with Images, whose id can rotate; Stream keeps
   * its uid, so the caller never has to know which providers do what.
   */
  async setOwnershipMetadata(providerAssetId: string, metadata: Record<string, string | number | boolean>) {
    const payload = await this.transport.json<CloudflareStreamVideo>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream/${encodeURIComponent(providerAssetId)}`),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ meta: metadata }),
      },
      { failureMessage: (status) => `Cloudflare Stream could not update ownership metadata (${status})` },
    );
    return { providerAssetId: payload.result?.uid || providerAssetId, deliveryUrl: undefined as string | undefined };
  }

  async inspectAsset(providerAssetId: string) {
    const video = await this.inspectVideoDetails(providerAssetId);
    return {
      providerAssetId: video.uid,
      exists: true,
      private: video.requireSignedURLs === true,
      ready: video.readyToStream === true && video.status?.state === 'ready',
      scheduledDeletionAt: video.scheduledDeletion || null,
    };
  }

  async deleteAsset(providerAssetId: string): Promise<void> {
    await this.transport.json<unknown>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream/${encodeURIComponent(providerAssetId)}`),
      { method: 'DELETE' },
      { failureMessage: (status) => `Cloudflare Stream could not delete the asset (${status})` },
    );
  }

  async listCaptionTracks(providerAssetId: string): Promise<StreamCaptionTrack[]> {
    const payload = await this.transport.json<CloudflareStreamCaption[]>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream/${encodeURIComponent(providerAssetId)}/captions`),
    );
    return (payload.result || []).flatMap((track) => normalizeCaptionTrack(track) || []);
  }

  async generateCaptionTrack(providerAssetId: string, language: 'en'): Promise<StreamCaptionTrack> {
    const payload = await this.transport.json<CloudflareStreamCaption>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream/${encodeURIComponent(providerAssetId)}/captions/${language}/generate`),
      { method: 'POST' },
    );
    const track = normalizeCaptionTrack(payload.result);
    if (!track) throw new MediaProviderRequestError('Cloudflare Stream did not return caption details', 'indeterminate');
    return track;
  }

  async uploadCaptionTrack(providerAssetId: string, language: string, file: Blob, filename: string): Promise<StreamCaptionTrack> {
    const body = new FormData();
    body.append('file', file, filename);
    const payload = await this.transport.json<CloudflareStreamCaption>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream/${encodeURIComponent(providerAssetId)}/captions/${encodeURIComponent(language)}`),
      { method: 'PUT', body },
    );
    const track = normalizeCaptionTrack(payload.result);
    if (!track) throw new MediaProviderRequestError('Cloudflare Stream did not return caption details', 'indeterminate');
    return track;
  }

  async inspectCaptionVtt(providerAssetId: string, language: string): Promise<string> {
    const response = await this.transport.raw(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream/${encodeURIComponent(providerAssetId)}/captions/${encodeURIComponent(language)}/vtt`),
    );
    return response.text();
  }

  async deleteCaptionTrack(providerAssetId: string, language: string): Promise<void> {
    await this.transport.json<unknown>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream/${encodeURIComponent(providerAssetId)}/captions/${encodeURIComponent(language)}`),
      { method: 'DELETE' },
    );
  }

  async signPlayback(input: { providerAssetId: string; previewUrl: string; expiresAt: number } & StreamPlaybackPresentation) {
    const preview = new URL(input.previewUrl);
    if (!this.isAllowedStreamHost(preview)) {
      throw new MediaProviderRequestError('Cloudflare Stream playback host is invalid', 'failed');
    }
    const token = await this.createViewToken(input.providerAssetId, input.expiresAt);
    return streamPlaybackDelivery(preview.origin, token, input, input.expiresAt);
  }

  publicPlayback(input: { providerAssetId: string; previewUrl: string } & StreamPlaybackPresentation) {
    const preview = new URL(input.previewUrl);
    if (!this.isAllowedStreamHost(preview)) {
      throw new MediaProviderRequestError('Cloudflare Stream playback host is invalid', 'failed');
    }
    return streamPlaybackDelivery(preview.origin, input.providerAssetId, input, 0);
  }

  async signThumbnail(input: { providerAssetId: string; previewUrl: string; timeSeconds: number; expiresAt: number }) {
    const preview = new URL(input.previewUrl);
    if (!this.isAllowedStreamHost(preview)) {
      throw new MediaProviderRequestError('Cloudflare Stream thumbnail host is invalid', 'failed');
    }
    const token = await this.createViewToken(input.providerAssetId, input.expiresAt);
    return { url: streamThumbnailUrl(preview.origin, token, input.timeSeconds), expiresAt: input.expiresAt };
  }

  /**
   * Ask Stream to build the MP4 download for a ready video. Safe to repeat:
   * Stream answers with the current state of the one default download.
   */
  async createDownload(providerAssetId: string): Promise<StreamDownloadState> {
    const payload = await this.transport.json<{ default?: { status?: string; percentComplete?: number } }>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream/${encodeURIComponent(providerAssetId)}/downloads`),
      { method: 'POST' },
      { failureMessage: (status) => `Cloudflare Stream could not prepare the MP4 download (${status})` },
    );
    const state = payload.result?.default?.status;
    return {
      status: state === 'ready' ? 'ready' : state === 'error' ? 'error' : 'inprogress',
      percentComplete: typeof payload.result?.default?.percentComplete === 'number' ? payload.result.default.percentComplete : null,
    };
  }

  /** A short-lived URL for the MP4 download of a video that requires signed URLs. */
  async signDownload(input: { providerAssetId: string; previewUrl: string; expiresAt: number }) {
    const preview = new URL(input.previewUrl);
    if (!this.isAllowedStreamHost(preview)) {
      throw new MediaProviderRequestError('Cloudflare Stream download host is invalid', 'failed');
    }
    const token = await this.createViewToken(input.providerAssetId, input.expiresAt, true);
    return { url: new URL(`/${encodeURIComponent(token)}/downloads/default.mp4`, preview.origin).toString(), expiresAt: input.expiresAt };
  }

  /**
   * Permit production `https://*.cloudflarestream.com` playback/thumbnail hosts, plus
   * exact-origin loopback `http://127.0.0.1` / `http://localhost` mocks when configured via `apiBaseUrl`.
   */
  private isAllowedStreamHost(preview: URL): boolean {
    if (preview.protocol === 'https:' && preview.hostname.endsWith('.cloudflarestream.com')) {
      return true;
    }
    if (!this.config.apiBaseUrl) return false;
    try {
      const api = new URL(this.config.apiBaseUrl);
      return (
        api.protocol === 'http:'
        && (api.hostname === '127.0.0.1' || api.hostname === 'localhost')
        && preview.origin === api.origin
      );
    } catch {
      return false;
    }
  }

  /** Set the time Stream deletes a video. Stream requires 30 to 1,096 days after upload. */
  async setScheduledDeletion(providerAssetId: string, scheduledDeletion: string) {
    const payload = await this.transport.json<CloudflareStreamVideo>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream/${encodeURIComponent(providerAssetId)}`),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scheduledDeletion }),
      },
      { failureMessage: (status) => `Cloudflare Stream could not schedule deletion (${status})` },
    );
    return { scheduledDeletionAt: payload.result?.scheduledDeletion || null };
  }

  /**
   * A token for one video. Signed locally when a signing key is configured;
   * otherwise, or when that key cannot be read, Stream's `/token` API signs it.
   */
  private async createViewToken(providerAssetId: string, expiresAt: number, downloadable = false) {
    const key = await this.readSigningKey();
    if (key && this.config.signingKey) {
      return signStreamToken({ key, keyId: this.config.signingKey.id, providerAssetId, expiresAt, downloadable });
    }
    const payload = await this.transport.json<{ token?: string }>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream/${encodeURIComponent(providerAssetId)}/token`),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ exp: expiresAt, downloadable }),
      },
    );
    const token = payload.result?.token;
    if (!token) throw new MediaProviderRequestError('Cloudflare Stream did not return a playback token', 'indeterminate');
    return token;
  }

  private readSigningKey() {
    const signingKey = this.config.signingKey;
    if (!signingKey) return Promise.resolve(null);
    // The import error can quote the key material, so only a fixed message is logged.
    this.localSigningKey ??= importStreamSigningKey(signingKey.jwk).catch(() => {
      console.error('Cloudflare Stream signing key is unreadable; falling back to the /token API');
      return null;
    });
    return this.localSigningKey;
  }

  private async inspectVideoDetails(providerAssetId: string): Promise<CloudflareStreamVideo & { uid: string }> {
    const payload = await this.transport.json<CloudflareStreamVideo>(
      providerUrl(this.config.apiBaseUrl, `accounts/${this.config.accountId}/stream/${encodeURIComponent(providerAssetId)}`),
    );
    const video = payload.result;
    if (!video?.uid) throw new MediaProviderRequestError('Cloudflare Stream did not return video details', 'indeterminate');
    return { ...video, uid: video.uid };
  }

}

export async function verifyStreamWebhookSignature(options: {
  body: string;
  signatureHeader: string | null;
  secret: string;
  now?: number;
  toleranceSeconds?: number;
}) {
  if (!options.signatureHeader || !options.secret) return false;
  const fields = Object.fromEntries(options.signatureHeader.split(',').map((part) => part.trim().split('=', 2)));
  const timestamp = Number(fields.time);
  const supplied = fields.sig1;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? 5 * 60;
  if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > tolerance || !/^[a-f0-9]{64}$/i.test(supplied || '')) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(options.secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${options.body}`)));
  const expected = [...signature].map((value) => value.toString(16).padStart(2, '0')).join('');
  let difference = expected.length ^ supplied.length;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= expected.charCodeAt(index) ^ (supplied.charCodeAt(index) || 0);
  }
  return difference === 0;
}

/** Import a Stream signing key's JWK, base64-encoded as Stream returns it or as raw JSON. */
export async function importStreamSigningKey(jwk: string) {
  const json = jwk.trim().startsWith('{') ? jwk : atob(jwk.trim());
  return crypto.subtle.importKey('jwk', JSON.parse(json) as JsonWebKey, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

/**
 * Mint a Stream signed-URL token (RS256 JWT) the way Stream's `/token` API
 * would: `sub` is the video uid, `exp` the expiry in epoch seconds, and
 * `downloadable` is set only for MP4 download tokens. `nbf` sits a minute in
 * the past so a small clock difference with Stream's edge cannot reject a
 * fresh token.
 */
export async function signStreamToken(input: {
  key: CryptoKey;
  keyId: string;
  providerAssetId: string;
  expiresAt: number;
  downloadable?: boolean;
  now?: number;
}) {
  const issuedAt = Math.floor((input.now ?? Date.now()) / 1000);
  const header = { alg: 'RS256', kid: input.keyId };
  const claims = {
    sub: input.providerAssetId,
    kid: input.keyId,
    exp: input.expiresAt,
    nbf: issuedAt - 60,
    ...(input.downloadable ? { downloadable: true } : {}),
  };
  const unsigned = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', input.key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

function base64Url(value: string | Uint8Array) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function providerUrl(apiBaseUrl: string | undefined, path: string) {
  const base = apiBaseUrl || 'https://api.cloudflare.com/client/v4';
  return new URL(path, base.endsWith('/') ? base : `${base}/`);
}

/**
 * How the player opens. It never autoplays on its own (ADR 0004); `autoplay`
 * is set only when the client's own tap is what created the player (ADR 0039),
 * and `muted` lets that autoplay through on phones, which otherwise hold an
 * unmuted video for a second tap — so it is asked for only where the video has
 * nothing to say.
 */
export type StreamPlaybackPresentation = { posterTimeSeconds?: number | null; autoplay?: boolean; muted?: boolean };

function streamPlaybackDelivery(origin: string, playbackIdentity: string, presentation: StreamPlaybackPresentation, expiresAt: number) {
  const iframe = new URL(`/${encodeURIComponent(playbackIdentity)}/iframe`, origin);
  iframe.searchParams.set('autoplay', presentation.autoplay ? 'true' : 'false');
  if (presentation.autoplay && presentation.muted) iframe.searchParams.set('muted', 'true');
  iframe.searchParams.set('loop', 'false');
  iframe.searchParams.set('controls', 'true');
  if (presentation.posterTimeSeconds !== undefined && presentation.posterTimeSeconds !== null) {
    iframe.searchParams.set('poster', streamThumbnailUrl(origin, playbackIdentity, presentation.posterTimeSeconds));
  }
  return { iframeUrl: iframe.toString(), expiresAt };
}

function encodeTusMetadata(key: string, value: string) {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `${key} ${btoa(binary)}`;
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function positiveNumber(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function nonNegativeNumber(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function numericString(value: string | undefined) {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function streamState(state: string | undefined, ready: boolean): InspectedStreamVideo['state'] {
  if (ready && state === 'ready') return 'ready';
  if (state === 'error') return 'error';
  if (state === 'inprogress' || state === 'pendingupload' || state === 'downloading') return 'processing';
  return 'unknown';
}

function captionStatus(status: string | undefined): StreamCaptionTrack['status'] {
  if (status === 'ready') return 'ready';
  if (status === 'error') return 'error';
  return 'processing';
}

function normalizeCaptionTrack(track: CloudflareStreamCaption | undefined): StreamCaptionTrack | null {
  if (!track?.language || !track.label) return null;
  return {
    language: track.language,
    label: track.label,
    origin: track.generated ? 'generated' : 'supplied',
    status: captionStatus(track.status),
  };
}

function streamThumbnailUrl(origin: string, token: string, timeSeconds: number) {
  const thumbnail = new URL(`/${encodeURIComponent(token)}/thumbnails/thumbnail.jpg`, origin);
  thumbnail.searchParams.set('time', `${timeSeconds}s`);
  thumbnail.searchParams.set('width', '640');
  thumbnail.searchParams.set('height', '480');
  thumbnail.searchParams.set('fit', 'clip');
  return thumbnail.toString();
}
