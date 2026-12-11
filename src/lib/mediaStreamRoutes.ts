import { CF_MEDIA_ACCOUNT_ID, CF_MEDIA_API_BASE_URL, CF_STREAM_API_TOKEN, CF_STREAM_SIGNING_KEY_ID, CF_STREAM_SIGNING_KEY_JWK, MEDIA_STREAM_MAX_DURATION_SECONDS, MEDIA_STREAM_MAX_SIZE_BYTES } from 'astro:env/server';
import { CloudflareStreamManagementAdapter } from './cloudflareStreamManagement';
import { MediaWorkflowError } from './mediaImageWorkflow';

export { authorizeMediaManagement, mediaManagementActorIdentity, mediaMetadataConfig, mediaWorkflowErrorResponse } from './mediaImageRoutes';

export function streamManagementAdapter() {
  if (!CF_MEDIA_ACCOUNT_ID || !CF_STREAM_API_TOKEN) {
    throw new MediaWorkflowError(503, 'Cloudflare Stream management is not configured', false);
  }
  return new CloudflareStreamManagementAdapter({
    accountId: CF_MEDIA_ACCOUNT_ID,
    apiToken: CF_STREAM_API_TOKEN,
    apiBaseUrl: CF_MEDIA_API_BASE_URL,
    signingKey: streamSigningKey(),
  });
}

/**
 * The Stream signing key for local token signing, or undefined when either
 * half is unset. Trimmed, since a pasted secret can carry a trailing newline.
 */
export function streamSigningKey() {
  const id = CF_STREAM_SIGNING_KEY_ID?.trim();
  const jwk = CF_STREAM_SIGNING_KEY_JWK?.trim();
  return id && jwk ? { id, jwk } : undefined;
}

export function streamUploadLimits() {
  return {
    maxSizeBytes: MEDIA_STREAM_MAX_SIZE_BYTES,
    maxDurationSeconds: MEDIA_STREAM_MAX_DURATION_SECONDS,
  };
}
