import { CF_IMAGES_SIGNING_KEY, CF_STREAM_API_TOKEN, MEDIA_SIGNED_DELIVERY_ENABLED } from 'astro:env/server';
import type { AdoptionProviderAdapter } from './mediaAdoption';
import { imagesManagementAdapter } from './mediaImageRoutes';
import { streamManagementAdapter } from './mediaStreamRoutes';

export function mediaAdoptionReadiness() {
  return {
    signedDeliveryEnabled: MEDIA_SIGNED_DELIVERY_ENABLED,
    providerSigningAvailable: (provider: 'cloudflare-images' | 'cloudflare-stream') =>
      provider === 'cloudflare-images' ? Boolean(CF_IMAGES_SIGNING_KEY) : Boolean(CF_STREAM_API_TOKEN),
  };
}

export function mediaAdoptionProviderAdapter(provider: 'cloudflare-images' | 'cloudflare-stream'): AdoptionProviderAdapter {
  if (provider === 'cloudflare-images') {
    const adapter = imagesManagementAdapter();
    return {
      setAccessPolicy: (providerAssetId, policy) => adapter.setAccessPolicy(providerAssetId, policy),
      setOwnershipMetadata: (providerAssetId, metadata) => adapter.setOwnershipMetadata(providerAssetId, metadata),
      inspect: async (providerAssetId) => {
        // Details only — adoption has no uploaded bytes to validate, and the
        // blob endpoint is not available on every account. See
        // CloudflareImagesManagementAdapter.inspectDetails.
        const image = await adapter.inspectDetails(providerAssetId);
        return {
          ready: !image.draft,
          accessPolicy: image.requireSignedUrls ? 'private' as const : 'public' as const,
          originalFilename: image.filename,
          contentType: null,
          width: null,
          height: null,
          durationSeconds: null,
          sizeBytes: null,
          createdAt: image.uploadedAt,
          modifiedAt: image.uploadedAt,
          status: image.draft ? 'draft' : 'ready',
          metadata: { ...image.metadata, deliveryUrl: image.deliveryUrl },
          contentFingerprint: null,
        };
      },
    };
  }
  const adapter = streamManagementAdapter();
  return {
    setAccessPolicy: (providerAssetId, policy) => adapter.setAccessPolicy(providerAssetId, policy),
      setOwnershipMetadata: (providerAssetId, metadata) => adapter.setOwnershipMetadata(providerAssetId, metadata),
    inspect: async (providerAssetId) => {
      const video = await adapter.inspectVideo(providerAssetId);
      return {
        ready: video.readyToStream && video.state === 'ready',
        accessPolicy: video.requireSignedUrls ? 'private' as const : 'public' as const,
        originalFilename: video.filename,
        contentType: video.contentType,
        width: video.width,
        height: video.height,
        durationSeconds: video.durationSeconds,
        sizeBytes: video.sizeBytes,
        createdAt: video.uploadedAt,
        modifiedAt: video.modifiedAt,
        status: video.state,
        metadata: { ...video.metadata, previewUrl: video.previewUrl, thumbnailUrl: video.thumbnailUrl },
        contentFingerprint: null,
      };
    },
  };
}
