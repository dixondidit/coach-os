import type { APIContext } from 'astro';
import { logEvent } from './logEvent';
import { CF_ACCESS_LIBRARY_SERVICE_SUB, CF_IMAGES_API_TOKEN, CF_IMAGES_SIGNING_KEY, CF_MEDIA_ACCOUNT_ID, CF_MEDIA_API_BASE_URL, MEDIA_CATALOGUE_MANAGE_ENABLED } from 'astro:env/server';
import { CloudflareImagesManagementAdapter } from './cloudflareImagesManagement';
import { isLibraryServiceIdentity } from './libraryServiceAuth';
import { MediaWorkflowError } from './mediaImageWorkflow';
import type { MediaMetadataConfig } from './mediaOwnership';
import { getWorkerTenantConfig } from './workerTenant';

export function authorizeMediaManagement(locals: APIContext['locals']) {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!MEDIA_CATALOGUE_MANAGE_ENABLED) {
    return Response.json({ error: 'Media Catalogue management capability is disabled' }, { status: 403 });
  }
  return null;
}

export function mediaManagementActorIdentity(locals: APIContext['locals']) {
  return String(locals.user?.common_name || locals.user?.sub || 'media-service');
}

export function mediaMetadataConfig(): MediaMetadataConfig {
  const tenant = getWorkerTenantConfig();
  return {
    prefix: tenant.mediaMetadataPrefix,
    legacyPrefix: tenant.mediaLegacyMetadataPrefix,
  };
}

export function imagesManagementAdapter() {
  if (!CF_MEDIA_ACCOUNT_ID || !CF_IMAGES_API_TOKEN || !CF_IMAGES_SIGNING_KEY) {
    throw new MediaWorkflowError(503, 'Cloudflare Images management is not configured', false);
  }
  return new CloudflareImagesManagementAdapter({
    accountId: CF_MEDIA_ACCOUNT_ID,
    apiToken: CF_IMAGES_API_TOKEN,
    signingKey: CF_IMAGES_SIGNING_KEY,
    apiBaseUrl: CF_MEDIA_API_BASE_URL,
  });
}

export function mediaWorkflowErrorResponse(cause: unknown) {
  if (cause instanceof MediaWorkflowError) {
    return Response.json({ error: cause.message, recordedOutcome: cause.recordedOutcome, ...cause.details }, { status: cause.status });
  }
  logEvent('media-image.failed', { status: 500 }, cause);
  return Response.json({ error: 'Media image workflow failed', recordedOutcome: false }, { status: 500 });
}
