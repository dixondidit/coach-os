import { isSupportedStreamContentType } from './mediaStreamPolicy';

export const REMOTE_FINGERPRINT_MAX_BYTES = 64 * 1024 * 1024;

const supportedImageTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'image/avif',
  'image/heic',
]);

const credentialQueryNames = [
  'access_token',
  'api_key',
  'apikey',
  'auth',
  'authorization',
  'key',
  'password',
  'secret',
  'sig',
  'signature',
  'token',
  'x-amz-credential',
  'x-amz-signature',
  'x-goog-credential',
  'x-goog-signature',
];

const webpageHosts = [
  'facebook.com',
  'instagram.com',
  'linkedin.com',
  'tiktok.com',
  'twitter.com',
  'vimeo.com',
  'x.com',
  'youtu.be',
  'youtube.com',
];

export interface InspectedRemoteMediaSource {
  url: string;
  mediaType: 'image' | 'animation' | 'video';
  filename: string;
  contentType: string;
  sizeBytes: number | null;
  durationSeconds: number | null;
  contentFingerprint: string | null;
}

export class MediaRemoteImportError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'MediaRemoteImportError';
  }
}

export async function inspectRemoteMediaSource(options: {
  url: string;
  fetch?: typeof fetch;
  fingerprintMaxBytes?: number;
}): Promise<InspectedRemoteMediaSource> {
  const request = options.fetch || fetch;
  const sourceUrl = validateRemoteMediaUrl(options.url);
  const response = await request(sourceUrl, { method: 'HEAD', redirect: 'follow' });
  if (!response.ok) throw new MediaRemoteImportError(422, `Remote media could not be inspected (${response.status})`);
  if (response.url) validateRemoteMediaUrl(response.url);

  const contentType = normalizeContentType(response.headers.get('Content-Type'));
  const mediaType = remoteMediaType(contentType);
  if (!mediaType) {
    throw new MediaRemoteImportError(422, 'Remote URL must point directly to a supported image or video file');
  }
  const declaredSize = contentLength(response.headers.get('Content-Length'));
  if (declaredSize === 0) throw new MediaRemoteImportError(422, 'Remote media file is empty');
  const fingerprintLimit = options.fingerprintMaxBytes ?? REMOTE_FINGERPRINT_MAX_BYTES;
  let sizeBytes = declaredSize;
  let contentFingerprint: string | null = null;

  if (declaredSize !== null && declaredSize <= fingerprintLimit) {
    const content = await request(sourceUrl, { method: 'GET', redirect: 'follow' });
    if (!content.ok) throw new MediaRemoteImportError(422, `Remote media could not be read (${content.status})`);
    if (content.url) validateRemoteMediaUrl(content.url);
    const returnedType = normalizeContentType(content.headers.get('Content-Type'));
    if (returnedType && returnedType !== contentType) {
      throw new MediaRemoteImportError(422, 'Remote media type changed during inspection');
    }
    const bytes = await content.arrayBuffer();
    if (bytes.byteLength === 0) throw new MediaRemoteImportError(422, 'Remote media file is empty');
    if (bytes.byteLength > fingerprintLimit) {
      throw new MediaRemoteImportError(413, 'Remote media exceeds the fingerprint inspection limit');
    }
    sizeBytes = bytes.byteLength;
    contentFingerprint = await sha256Fingerprint(bytes);
  }

  return {
    url: sourceUrl.toString(),
    mediaType,
    filename: remoteFilename(sourceUrl),
    contentType,
    sizeBytes,
    durationSeconds: null,
    contentFingerprint,
  };
}

export function validateRemoteMediaUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MediaRemoteImportError(400, 'Enter a valid remote media URL');
  }
  if (url.protocol !== 'https:') throw new MediaRemoteImportError(400, 'Remote media must use HTTPS');
  if (url.username || url.password || hasCredentialQuery(url)) {
    throw new MediaRemoteImportError(400, 'Credential-bearing remote URLs are not allowed');
  }
  const hostname = url.hostname.toLocaleLowerCase().replace(/\.$/, '');
  if (webpageHosts.some((host) => hostname === host || hostname.endsWith(`.${host}`))) {
    throw new MediaRemoteImportError(400, 'Webpage and social-platform URLs must remain External Media References');
  }
  url.hash = '';
  return url;
}

async function sha256Fingerprint(bytes: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `sha256:${[...digest].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

function hasCredentialQuery(url: URL) {
  return [...url.searchParams.keys()].some((name) => credentialQueryNames.includes(name.toLocaleLowerCase()));
}

function normalizeContentType(value: string | null) {
  return (value || '').split(';', 1)[0].trim().toLocaleLowerCase();
}

function remoteMediaType(contentType: string): InspectedRemoteMediaSource['mediaType'] | null {
  if (supportedImageTypes.has(contentType)) return contentType === 'image/gif' ? 'animation' : 'image';
  if (isSupportedStreamContentType(contentType)) return 'video';
  return null;
}

function contentLength(value: string | null) {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function remoteFilename(url: URL) {
  const segment = url.pathname.split('/').filter(Boolean).at(-1);
  if (!segment) return 'remote-media';
  try {
    return decodeURIComponent(segment).slice(0, 255) || 'remote-media';
  } catch {
    return segment.slice(0, 255);
  }
}
