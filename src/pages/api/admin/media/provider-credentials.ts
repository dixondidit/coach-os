export const prerender = false;

import type { APIRoute } from 'astro';
import {
  CF_ACCESS_LIBRARY_SERVICE_SUB,
  CF_IMAGES_API_TOKEN,
  CF_IMAGES_SIGNING_KEY,
  CF_MEDIA_ACCOUNT_ID,
  CF_MEDIA_API_BASE_URL,
  CF_STREAM_API_TOKEN,
} from 'astro:env/server';
import { isLibraryServiceIdentity } from '../../../../lib/libraryServiceAuth';
import { signCloudflareImagePreview } from '../../../../lib/cloudflareImagesManagement';

/**
 * What credentials this deployment is actually holding, and whether Cloudflare
 * accepts them — asked from inside the deployment that will use them.
 *
 * A token that verifies from a laptop says nothing about what a Pages build
 * bound weeks or minutes ago, and "Authentication error" from a provider call
 * cannot distinguish a stale value from a missing permission. This reports the
 * fingerprint so it can be compared against a token in hand, and asks
 * Cloudflare directly so its verdict is not inferred from a failed workflow.
 *
 * A SHA-256 prefix identifies a token without disclosing it.
 */
export const GET: APIRoute = async ({ locals, url }) => {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return Response.json({
    accountId: CF_MEDIA_ACCOUNT_ID || null,
    apiBaseUrlOverridden: Boolean(CF_MEDIA_API_BASE_URL),
    images: await describeToken(CF_IMAGES_API_TOKEN),
    stream: await describeToken(CF_STREAM_API_TOKEN),
    imagesSigningKey: await describeSigningKey(url.searchParams.get('deliveryUrl')),
  });
};

/**
 * Signed image delivery has never carried a byte, so the signing key has never
 * been proven against Cloudflare. This signs a real delivery URL inside the
 * deployment and fetches it, reporting Cloudflare's verdict rather than
 * inferring it from a broken image in a browser.
 */
async function describeSigningKey(deliveryUrl: string | null) {
  if (!CF_IMAGES_SIGNING_KEY) return { present: false as const };
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(CF_IMAGES_SIGNING_KEY));
  const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 16);
  const base = {
    present: true as const,
    length: CF_IMAGES_SIGNING_KEY.length,
    trimmedLength: CF_IMAGES_SIGNING_KEY.trim().length,
    fingerprint,
  };
  if (!deliveryUrl) return base;
  try {
    const signed = await signCloudflareImagePreview(deliveryUrl, CF_IMAGES_SIGNING_KEY, Math.floor(Date.now() / 1000) + 600);
    const response = await fetch(signed.url, { method: 'GET' });
    return {
      ...base,
      probe: {
        status: response.status,
        cfImages: response.headers.get('cf-images'),
        contentType: response.headers.get('content-type'),
        signedUrlLength: signed.url.length,
      },
    };
  } catch (cause) {
    return { ...base, probe: { error: cause instanceof Error ? cause.message : 'signing failed' } };
  }
}

async function describeToken(token?: string) {
  if (!token) return { present: false as const };
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 16);
  return {
    present: true as const,
    length: token.length,
    // Whitespace survives a copy-paste and is invisible in a dashboard field.
    trimmedLength: token.trim().length,
    fingerprint,
    verify: await verifyToken(token),
  };
}

async function verifyToken(token: string) {
  try {
    const response = await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
      headers: { Authorization: `Bearer ${token}` },
    });
    const payload = await response.json().catch(() => ({})) as {
      success?: boolean;
      result?: { status?: string };
      errors?: Array<{ code?: number; message?: string }>;
    };
    return {
      status: response.status,
      success: Boolean(payload.success),
      tokenStatus: payload.result?.status ?? null,
      error: payload.errors?.[0]?.message ?? null,
      errorCode: payload.errors?.[0]?.code ?? null,
    };
  } catch (cause) {
    return { status: 0, success: false, tokenStatus: null, error: cause instanceof Error ? cause.message : 'unreachable', errorCode: null };
  }
}
