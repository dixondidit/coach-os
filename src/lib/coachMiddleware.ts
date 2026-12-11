import type { APIContext, MiddlewareNext } from 'astro';
import { defineMiddleware } from 'astro:middleware';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import {
  CF_ACCESS_AUDIENCE_TAG,
  CF_ACCESS_LIBRARY_AUDIENCE_TAG,
  CF_ACCESS_MOCK_MODE,
  CF_ACCESS_MOCK_SERVICE_SUB,
  CF_ACCESS_TEAM_DOMAIN,
} from 'astro:env/server';
import { env } from 'cloudflare:workers';
import { requiresCloudflareAccess } from './accessPolicy';
import { mockEmailCookieName } from './coachBranding';
import { withSecurityHeaders } from './securityHeaders';
import { getSiteExtensions } from './siteExtensions';
import { getWorkerTenantConfig, syncWorkerGuides } from './workerTenant';

// Cache the JWKS to avoid refetching on every request (reused across warm invocations)
let JWKS: ReturnType<typeof createRemoteJWKSet> | null = null;

function canonicalHostname(publicOrigin: string, siteHostname: string | undefined): string | undefined {
  if (publicOrigin) {
    try {
      return new URL(publicOrigin).hostname;
    } catch {
      // Ignore invalid PUBLIC_ORIGIN values and fall back to Astro's site config.
    }
  }
  return siteHostname;
}

/**
 * Create the shared Astro middleware for Worker deployments:
 * - runs optional site-extension `preAuth` hooks before Access checks,
 * - syncs configured dashboard guides (`COACH_DASHBOARD_GUIDES`),
 * - handles local mock auth in dev using configured branding/coach identity,
 * - verifies Cloudflare Access JWTs fail-closed in production.
 */
export function createCoachMiddleware() {
  return defineMiddleware(async (context, next) => withSecurityHeaders(await authenticate(context, next)));
}

async function authenticate(context: APIContext, next: MiddlewareNext): Promise<Response> {
  const { request, locals, url } = context;

  syncWorkerGuides();

  const extensions = getSiteExtensions();
  if (extensions.preAuth) {
    const hooked = await extensions.preAuth({ request, pathname: url.pathname, db: env?.DB });
    if (hooked) return hooked;
  }

  // Signature-verified webhooks (/api/media/stream/webhook, /api/realtime/webhook) bypass Access.
  if (!requiresCloudflareAccess(url.pathname)) return next();

  const tenant = getWorkerTenantConfig();

  // 1. Mock Mode (Dev Only)
  if (import.meta.env?.DEV && CF_ACCESS_MOCK_MODE) {
    console.log('[Access] Mock Mode Enabled');
    if (CF_ACCESS_MOCK_SERVICE_SUB) {
      locals.user = { sub: CF_ACCESS_MOCK_SERVICE_SUB };
      return next();
    }

    const primaryCookie = mockEmailCookieName(tenant.branding);
    const legacyCookie = tenant.branding.legacyStoragePrefix
      ? mockEmailCookieName({ storagePrefix: tenant.branding.legacyStoragePrefix })
      : null;
    const cookieEmail = context.cookies.get(primaryCookie)?.value
      || (legacyCookie ? context.cookies.get(legacyCookie)?.value : undefined);
    const email = (cookieEmail || tenant.coachEmail || '').trim().toLowerCase();
    console.log('Looking up client:', email);
    locals.user = {
      ...(email ? { email } : {}),
      sub: 'mock-user-id',
    };

    const impersonate = url.searchParams.get('impersonate');
    if (impersonate) {
      console.log(`[Dev] Impersonating: ${impersonate}`);
      locals.user.email = impersonate.toLowerCase().trim();
      // Reads only: the workout-checks route refuses to write another client's marks.
      locals.user.impersonating = true;
    }

    return next();
  }

  // 2. Production/Real Verification
  const token = request.headers.get('Cf-Access-Jwt-Assertion');

  if (!token) {
    if (!CF_ACCESS_TEAM_DOMAIN) {
      return new Response('Access Denied: Missing Token and Cloudflare Configuration', { status: 403 });
    }

    if (url.pathname.startsWith('/api/')) {
      console.error('API 401: Missing Cf-Access-Jwt-Assertion. Is this route protected by Cloudflare Access?');
      return new Response(
        JSON.stringify({ error: 'Unauthorized: Missing Access Token. Check Access Policy.' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const canonicalHost = canonicalHostname(tenant.branding.publicOrigin, context.site?.hostname);
    if (canonicalHost && url.hostname !== canonicalHost) {
      const canonicalUrl = new URL(url);
      canonicalUrl.hostname = canonicalHost;
      canonicalUrl.protocol = 'https:';
      canonicalUrl.port = '';
      return context.redirect(canonicalUrl.toString());
    }

    console.error(`No Cloudflare Access assertion for ${url.hostname}${url.pathname}. Is this hostname and path covered by an Access application?`);
    return new Response(
      'Access Denied: this address is not protected by Cloudflare Access, so you cannot be signed in here.',
      { status: 403 },
    );
  }

  try {
    const audience = url.pathname.startsWith('/api/admin/')
      ? CF_ACCESS_LIBRARY_AUDIENCE_TAG
      : CF_ACCESS_AUDIENCE_TAG;
    if (!CF_ACCESS_TEAM_DOMAIN || !audience) {
      console.error('Missing Cloudflare Access Environment Variables');
      throw new Error('Configuration Error');
    }

    if (!JWKS) {
      JWKS = createRemoteJWKSet(new URL(`${CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`));
    }

    const { payload } = await jwtVerify(token, JWKS, {
      issuer: CF_ACCESS_TEAM_DOMAIN,
      audience,
    });

    const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : undefined;

    if (import.meta.env?.DEV) {
      console.log('Looking up client:', email);
    }

    locals.user = { sub: payload.sub as string, ...payload, ...(email ? { email } : {}) };

    if (import.meta.env?.DEV && locals.user.email) {
      const impersonate = url.searchParams.get('impersonate');
      if (impersonate) {
        console.log(`[Dev] Impersonating: ${impersonate}`);
        locals.user.email = impersonate.toLowerCase().trim();
        locals.user.impersonating = true;
      }
    }

    return next();
  } catch (err) {
    console.error('[Access] Verification Failed:', err);
    return new Response('Access Denied: your sign-in could not be verified by this application.', { status: 403 });
  }
}
