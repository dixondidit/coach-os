import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import * as jose from 'jose';

// The Cloudflare Access check in src/middleware.ts runs here with the real
// `jose` verifier (#349, A36). Only the key fetch is swapped: the JWKS is a
// local key pair, so tokens minted below exercise the real signature, expiry,
// issuer and audience checks, and the /api/admin/ audience switch.

const TEAM = 'https://team.cloudflareaccess.com';
const AUDIENCE = 'dashboard-aud';
const LIBRARY_AUDIENCE = 'library-aud';

const { publicKey, privateKey } = await jose.generateKeyPair('ES256');
const { privateKey: strangerKey } = await jose.generateKeyPair('ES256');
const jwks = jose.createLocalJWKSet({ keys: [{ ...(await jose.exportJWK(publicKey)), kid: 'access-key', alg: 'ES256' }] });

const shared = globalThis as any;
shared.__accessEnv = {
  CF_ACCESS_TEAM_DOMAIN: TEAM,
  CF_ACCESS_AUDIENCE_TAG: AUDIENCE,
  CF_ACCESS_LIBRARY_AUDIENCE_TAG: LIBRARY_AUDIENCE,
};
shared.__accessJose = jose;
shared.__accessJwks = jwks;
shared.__accessCertsUrls = [];

const virtualModules: Record<string, string> = {
  'astro:middleware': 'export const defineMiddleware = (fn) => fn;',
  'cloudflare:workers': 'export const env = {};',
  'astro:env/server': `const env = globalThis.__accessEnv;
    export const CF_ACCESS_TEAM_DOMAIN = env.CF_ACCESS_TEAM_DOMAIN;
    export const CF_ACCESS_AUDIENCE_TAG = env.CF_ACCESS_AUDIENCE_TAG;
    export const CF_ACCESS_LIBRARY_AUDIENCE_TAG = env.CF_ACCESS_LIBRARY_AUDIENCE_TAG;
    export const CF_ACCESS_MOCK_MODE = false;
    export const CF_ACCESS_MOCK_SERVICE_SUB = undefined;`,
  jose: `export const createRemoteJWKSet = (url) => { globalThis.__accessCertsUrls.push(String(url)); return globalThis.__accessJwks; };
    export const jwtVerify = (...args) => globalThis.__accessJose.jwtVerify(...args);`,
};
const middlewareUrl = new URL('../src/middleware.ts', import.meta.url).href;
const coachMiddlewareUrl = new URL('../src/lib/coachMiddleware.ts', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    const source = virtualModules[specifier];
    if (source === undefined) return next(specifier, context);
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  },
  load(url, context, next) {
    if (url !== middlewareUrl && url !== coachMiddlewareUrl) return next(url, context);
    // Outside Vite, import.meta.env is undefined; this is the production path.
    const source = readFileSync(new URL(url), 'utf8')
      .replaceAll('import.meta.env?.DEV', 'false')
      .replaceAll('import.meta.env.DEV', 'false');
    return { format: 'module-typescript', source, shortCircuit: true };
  },
});

const { onRequest } = await import('../src/middleware');

type Claims = { aud?: string; iss?: string; email?: string; expiresIn?: string | number; key?: CryptoKey };

function token({ aud = AUDIENCE, iss = TEAM, email = 'Client@Example.com', expiresIn = '5m', key = privateKey }: Claims = {}) {
  return new jose.SignJWT({ email })
    .setProtectedHeader({ alg: 'ES256', kid: 'access-key' })
    .setSubject('access-user')
    .setIssuer(iss)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(key);
}

async function run(path: string, claims?: Claims) {
  const url = new URL(path, 'https://coaching.example');
  const locals: Record<string, any> = {};
  const context = {
    request: new Request(url, { headers: { 'Cf-Access-Jwt-Assertion': await token(claims) } }),
    url,
    locals,
    site: new URL('https://coaching.example'),
    redirect: (location: string) => Response.redirect(location, 302),
  };
  const original = console.error;
  console.error = () => {};
  try {
    const response: Response = await (onRequest as any)(context, async () => new Response('page'));
    return { status: response.status, user: locals.user };
  } finally {
    console.error = original;
  }
}

test('a valid Access token signs the client in with a lowercased email, using the team certs', async () => {
  const { status, user } = await run('/dashboard');
  assert.equal(status, 200);
  assert.equal(user.email, 'client@example.com');
  assert.equal(user.sub, 'access-user');
  assert.deepEqual(shared.__accessCertsUrls, [`${TEAM}/cdn-cgi/access/certs`]);
});

test('admin APIs accept only the library audience, and the dashboard only its own', async () => {
  assert.equal((await run('/api/admin/library', { aud: LIBRARY_AUDIENCE })).status, 200);
  assert.equal((await run('/api/admin/library', { aud: AUDIENCE })).status, 403);
  assert.equal((await run('/dashboard', { aud: LIBRARY_AUDIENCE })).status, 403);
});

test('a token from another issuer, an expired token, or one signed with another key is refused', async () => {
  assert.equal((await run('/dashboard', { iss: 'https://other.cloudflareaccess.com' })).status, 403);
  assert.equal((await run('/dashboard', { expiresIn: Math.floor(Date.now() / 1000) - 60 })).status, 403);
  assert.equal((await run('/dashboard', { key: strangerKey })).status, 403);
});
