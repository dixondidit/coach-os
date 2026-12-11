import { env } from 'cloudflare:workers';
import { CF_IMAGES_API_TOKEN, CF_MEDIA_ACCOUNT_ID, CF_MEDIA_API_BASE_URL, CF_STREAM_API_TOKEN } from 'astro:env/server';
import { CloudflareImagesDiscoveryAdapter, CloudflareStreamDiscoveryAdapter, hostedImageFactsReader, type HostedImageFactsReader, type MediaDiscoveryAdapter } from './mediaProviders';

export function configuredMediaDiscoveryAdapters(): MediaDiscoveryAdapter[] | null {
  const imagesBinding = CF_MEDIA_API_BASE_URL ? undefined : env.IMAGES;
  if (!CF_MEDIA_ACCOUNT_ID || !CF_STREAM_API_TOKEN || (!imagesBinding && !CF_IMAGES_API_TOKEN)) return null;
  const restConfig = { accountId: CF_MEDIA_ACCOUNT_ID, apiBaseUrl: CF_MEDIA_API_BASE_URL };
  return [
    new CloudflareImagesDiscoveryAdapter({ ...restConfig, binding: imagesBinding, apiToken: CF_IMAGES_API_TOKEN }),
    new CloudflareStreamDiscoveryAdapter({ ...restConfig, apiToken: CF_STREAM_API_TOKEN }),
  ];
}

/**
 * Image fact reading for Media Reconciliation, or `undefined` where there is no
 * hosted Images binding (the test-provider override, or a runtime without one).
 * Mirrors the binding choice discovery makes, so both see the same bytes.
 */
export function configuredHostedImageFacts(): HostedImageFactsReader | undefined {
  const imagesBinding = CF_MEDIA_API_BASE_URL ? undefined : env.IMAGES;
  return imagesBinding ? hostedImageFactsReader(imagesBinding) : undefined;
}
