import type { MediaProvider, MediaType } from './mediaModel';
import { isNotMediaAssetKind } from './clientSubmissionKind';

export type MediaProcessingState = 'pending' | 'processing' | 'ready' | 'error' | 'missing' | 'unknown';
export type MediaProviderAccessState = 'signed' | 'public' | 'unknown';

export interface DiscoveredProviderAsset {
  provider: MediaProvider;
  providerAssetId: string;
  mediaType: MediaType;
  filename: string | null;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  sizeBytes: number | null;
  createdAt: string | null;
  modifiedAt: string | null;
  processingState: MediaProcessingState;
  accessState: MediaProviderAccessState;
  metadata: Record<string, unknown>;
}

export interface MediaDiscoveryAdapter {
  readonly provider: MediaProvider;
  discover(): Promise<DiscoveredProviderAsset[]>;
}

interface CloudflareRestConfig {
  accountId: string;
  apiToken: string;
  apiBaseUrl?: string;
  fetch?: typeof fetch;
}

export interface HostedImagesBinding {
  info(stream: ReadableStream<Uint8Array>): Promise<{ width?: number; height?: number; fileSize?: number; format?: string }>;
  hosted: {
    list(options: { limit: number; cursor?: string; sortOrder: 'asc' | 'desc' }): Promise<{
      images: Array<{
        id: string;
        filename?: string;
        uploaded?: string;
        requireSignedURLs: boolean;
        draft?: boolean;
        meta?: Record<string, unknown>;
        variants: string[];
      }>;
      cursor?: string;
      listComplete: boolean;
    }>;
    image(id: string): {
      bytes(): Promise<ReadableStream<Uint8Array> | null>;
    };
  };
}

/**
 * Read-only image facts observed through the hosted Images binding.
 *
 * A key is present only when the binding reported it, so the result can be
 * spread over a fact set without blanking anything that was not seen.
 */
export interface ObservedImageFacts {
  width?: number;
  height?: number;
  sizeBytes?: number;
  contentType?: string;
}

/** Reads one hosted image's facts. Resolves to `{}` when nothing was observed. */
export type HostedImageFactsReader = (providerAssetId: string) => Promise<ObservedImageFacts>;

/**
 * The only route to an image's size and dimensions on an account whose REST
 * `GET /images/v1/{id}/blob` is refused: the Images binding reads the bytes
 * in-process and `info()` measures them. This is a read, never a mutation.
 */
export function hostedImageFactsReader(binding: HostedImagesBinding): HostedImageFactsReader {
  return async (providerAssetId) => {
    const bytes = await binding.hosted.image(providerAssetId).bytes();
    if (!bytes) return {};
    const info = await binding.info(bytes);
    const facts: ObservedImageFacts = {};
    const width = positiveNumber(info.width);
    const height = positiveNumber(info.height);
    const sizeBytes = nonNegativeNumber(info.fileSize);
    if (width !== null) facts.width = width;
    if (height !== null) facts.height = height;
    if (sizeBytes !== null) facts.sizeBytes = sizeBytes;
    if (typeof info.format === 'string' && info.format.startsWith('image/')) facts.contentType = info.format;
    return facts;
  };
}

interface CloudflareImagesAdapterConfig extends Partial<CloudflareRestConfig> {
  binding?: HostedImagesBinding;
}

interface CloudflareImagesResponse {
  success?: boolean;
  result?: {
    continuation_token?: string;
    images?: Array<{
      id?: string;
      filename?: string;
      uploaded?: string;
      requireSignedURLs?: boolean;
      draft?: boolean;
      meta?: unknown;
      variants?: string[];
    }>;
  };
  errors?: Array<{ message?: string }>;
}

interface CloudflareStreamVideo {
  uid?: string;
  created?: string;
  modified?: string;
  uploaded?: string;
  duration?: number;
  input?: { width?: number; height?: number };
  size?: number;
  maxSizeBytes?: number;
  meta?: unknown;
  status?: { state?: string };
  readyToStream?: boolean;
  requireSignedURLs?: boolean;
}

interface CloudflareStreamResponse {
  success?: boolean;
  result?: CloudflareStreamVideo[] | {
    videos?: CloudflareStreamVideo[];
    total?: number;
    range?: number;
  };
  errors?: Array<{ message?: string }>;
}

export class CloudflareImagesDiscoveryAdapter implements MediaDiscoveryAdapter {
  readonly provider = 'cloudflare-images' as const;
  private readonly request: typeof fetch;

  constructor(private readonly config: CloudflareImagesAdapterConfig) {
    this.request = config.fetch || fetch;
  }

  async discover(): Promise<DiscoveredProviderAsset[]> {
    if (this.config.binding) return this.discoverWithBinding();
    if (!this.config.accountId || !this.config.apiToken) throw new Error('Cloudflare Images discovery is not configured');
    const assets: DiscoveredProviderAsset[] = [];
    let continuationToken: string | undefined;

    do {
      const url = providerUrl(this.config, `accounts/${this.config.accountId}/images/v2`);
      url.searchParams.set('per_page', '1000');
      url.searchParams.set('sort_order', 'desc');
      if (continuationToken) url.searchParams.set('continuation_token', continuationToken);
      const payload = await cloudflareJson<CloudflareImagesResponse>(this.request, url, this.config.apiToken);

      // A coach reply's images (ADR 0043) and live-session images (#601) are not Media Assets.
      const pageAssets = (payload.result?.images || []).filter((image): image is typeof image & { id: string } => Boolean(image.id) && !isNotMediaAssetKind(recordValue(image.meta).kind)).map((image) => {
        const metadata = recordValue(image.meta);
        const filename = image.filename || null;
        return imageAsset(image.id, filename, image.uploaded, image.requireSignedURLs, image.draft, metadata, image.variants, {});
      });
      assets.push(...pageAssets);
      continuationToken = payload.result?.continuation_token;
    } while (continuationToken);

    return assets;
  }

  private async discoverWithBinding(): Promise<DiscoveredProviderAsset[]> {
    const assets: DiscoveredProviderAsset[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.config.binding!.hosted.list({ limit: 1000, cursor, sortOrder: 'desc' });
      const catalogueImages = page.images.filter((image) => !isNotMediaAssetKind(recordValue(image.meta).kind));
      const pageAssets = await mapWithConcurrency(catalogueImages, 8, async (image) => {
        const filename = image.filename || null;
        const metadata = recordValue(image.meta);
        const bytes = await this.config.binding!.hosted.image(image.id).bytes();
        const facts = bytes ? await this.config.binding!.info(bytes) : {};
        return imageAsset(image.id, filename, image.uploaded, image.requireSignedURLs, image.draft, metadata, image.variants, facts);
      });
      assets.push(...pageAssets);
      cursor = page.cursor;
      if (page.listComplete) cursor = undefined;
    } while (cursor);
    return assets;
  }
}

export class CloudflareStreamDiscoveryAdapter implements MediaDiscoveryAdapter {
  readonly provider = 'cloudflare-stream' as const;
  private readonly request: typeof fetch;

  constructor(private readonly config: CloudflareRestConfig) {
    this.request = config.fetch || fetch;
  }

  async discover(): Promise<DiscoveredProviderAsset[]> {
    const assets: DiscoveredProviderAsset[] = [];
    const seen = new Set<string>();
    let before: string | undefined;
    do {
      const url = providerUrl(this.config, `accounts/${this.config.accountId}/stream`);
      url.searchParams.set('limit', '1000');
      url.searchParams.set('include_counts', 'true');
      url.searchParams.set('asc', 'false');
      if (before) url.searchParams.set('before', before);
      const payload = await cloudflareJson<CloudflareStreamResponse>(this.request, url, this.config.apiToken);
      const videos = Array.isArray(payload.result) ? payload.result : payload.result?.videos || [];
      for (const video of videos) {
        if (!video.uid || seen.has(video.uid)) continue;
        seen.add(video.uid);
        const metadata = recordValue(video.meta);
        // Message videos, a client's (ADR 0042) or a coach reply's (ADR 0043),
        // share the account but are not Media Assets: never offer them for
        // adoption, catalogue or cleanup.
        if (isNotMediaAssetKind(metadata.kind)) continue;
        assets.push({
          provider: this.provider,
          providerAssetId: video.uid,
          mediaType: 'video',
          filename: stringValue(metadata.name) || null,
          width: positiveNumber(video.input?.width),
          height: positiveNumber(video.input?.height),
          durationSeconds: nonNegativeNumber(video.duration),
          sizeBytes: nonNegativeNumber(video.size) ?? nonNegativeNumber(video.maxSizeBytes),
          createdAt: video.uploaded || video.created || null,
          modifiedAt: video.modified || null,
          processingState: streamProcessingState(video.status?.state, video.readyToStream),
          accessState: typeof video.requireSignedURLs === 'boolean' ? video.requireSignedURLs ? 'signed' : 'public' : 'unknown',
          metadata,
        });
      }
      const nextBefore = videos.at(-1)?.created || videos.at(-1)?.uploaded;
      if (videos.length < 1000 || !nextBefore || nextBefore === before) break;
      before = nextBefore;
    } while (before);
    return assets;
  }
}

async function cloudflareJson<T extends { success?: boolean; errors?: Array<{ message?: string }> }>(request: typeof fetch, url: URL, apiToken: string): Promise<T> {
  const response = await request(url, { headers: { Authorization: `Bearer ${apiToken}` } });
  const payload = await response.json().catch(() => ({})) as T;
  if (!response.ok || payload.success === false) {
    throw new Error(payload.errors?.[0]?.message || `Cloudflare request failed (${response.status})`);
  }
  return payload;
}

function inferredImageType(filename: string | null, metadata: Record<string, unknown>): MediaType {
  return metadata.animated === true || filename?.toLocaleLowerCase().endsWith('.gif') ? 'animation' : 'image';
}

function streamProcessingState(state: string | undefined, ready: boolean | undefined): MediaProcessingState {
  if (ready || state === 'ready') return 'ready';
  if (state === 'error') return 'error';
  if (state === 'pendingupload') return 'pending';
  if (state) return 'processing';
  return 'unknown';
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function imageAsset(id: string, filename: string | null, uploaded: string | undefined, requireSignedURLs: boolean | undefined, draft: boolean | undefined, metadata: Record<string, unknown>, variants: string[] | undefined, facts: { width?: number; height?: number; fileSize?: number }): DiscoveredProviderAsset {
  return {
    provider: 'cloudflare-images',
    providerAssetId: id,
    mediaType: inferredImageType(filename, metadata),
    filename,
    width: positiveNumber(facts.width),
    height: positiveNumber(facts.height),
    durationSeconds: null,
    sizeBytes: nonNegativeNumber(facts.fileSize),
    createdAt: uploaded || null,
    modifiedAt: null,
    processingState: draft ? 'pending' : 'ready',
    accessState: typeof requireSignedURLs === 'boolean' ? requireSignedURLs ? 'signed' : 'public' : 'unknown',
    metadata: { ...metadata, variants: variants || [] },
  };
}

function providerUrl(config: Pick<CloudflareRestConfig, 'apiBaseUrl'>, path: string) {
  const base = config.apiBaseUrl || 'https://api.cloudflare.com/client/v4';
  return new URL(path, base.endsWith('/') ? base : `${base}/`);
}

function stringValue(value: unknown) {
  return typeof value === 'string' && value.length ? value : undefined;
}

function positiveNumber(value: unknown) {
  return typeof value === 'number' && value > 0 ? value : null;
}

function nonNegativeNumber(value: unknown) {
  return typeof value === 'number' && value >= 0 ? value : null;
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, transform: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await transform(items[index]);
    }
  }));
  return results;
}
