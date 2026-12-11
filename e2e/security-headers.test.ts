import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { withSecurityHeaders } from '../src/lib/securityHeaders';

// Every Worker response refuses to be framed and carries nosniff and the
// referrer policy (#379). The middleware runs for real below, with Astro's
// virtual modules and jose stubbed and import.meta.env.DEV made switchable.

const expected = {
  'content-security-policy': "frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
};

function assertSecured(response: Response) {
  for (const [name, value] of Object.entries(expected)) assert.equal(response.headers.get(name), value, name);
}

test('a plain response gains the headers in place', async () => {
  const response = new Response('hello', { status: 201, headers: { 'Content-Type': 'text/plain' } });
  const secured = withSecurityHeaders(response);
  assert.equal(secured, response);
  assertSecured(secured);
  assert.equal(secured.status, 201);
  assert.equal(secured.headers.get('Content-Type'), 'text/plain');
  assert.equal(await secured.text(), 'hello');
});

test('an immutable redirect is copied with its status and Location', () => {
  const redirect = Response.redirect('https://coaching.example/dashboard', 302);
  assert.throws(() => redirect.headers.set('X-Test', '1'), TypeError);
  const secured = withSecurityHeaders(redirect);
  assertSecured(secured);
  assert.equal(secured.status, 302);
  assert.equal(secured.headers.get('Location'), 'https://coaching.example/dashboard');
});

test('headers a route already set are kept', () => {
  const secured = withSecurityHeaders(new Response(null, { headers: { 'Content-Security-Policy': "frame-ancestors 'self'", 'Referrer-Policy': 'no-referrer' } }));
  assert.equal(secured.headers.get('Content-Security-Policy'), "frame-ancestors 'self'");
  assert.equal(secured.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(secured.headers.get('X-Frame-Options'), 'DENY');
});

test('a fetched (immutable) streaming response keeps its status, headers and body', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(206, { 'Content-Type': 'video/mp4' });
    response.write('first ');
    setTimeout(() => response.end('second'), 10);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const fetched = await fetch(`http://127.0.0.1:${port}/`);
    assert.throws(() => fetched.headers.set('X-Test', '1'), TypeError);
    const secured = withSecurityHeaders(fetched);
    assertSecured(secured);
    assert.equal(secured.status, 206);
    assert.equal(secured.headers.get('Content-Type'), 'video/mp4');
    assert.equal(await secured.text(), 'first second');
  } finally {
    server.close();
  }
});

const stubs = globalThis as any;
stubs.__securityHeadersEnv = {
  CF_ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com',
  CF_ACCESS_AUDIENCE_TAG: 'aud',
  CF_ACCESS_LIBRARY_AUDIENCE_TAG: 'library-aud',
  CF_ACCESS_MOCK_MODE: false,
  CF_ACCESS_MOCK_SERVICE_SUB: undefined,
};
stubs.__securityHeadersCfEnv = {} as Record<string, unknown>;
stubs.__securityHeadersDev = false;
stubs.__securityHeadersVerify = async () => ({ payload: { sub: 'user', email: 'Client@Example.com' } });

const virtualModules: Record<string, string> = {
  'astro:middleware': 'export const defineMiddleware = (fn) => fn;',
  'cloudflare:workers': 'export const env = globalThis.__securityHeadersCfEnv;',
  'astro:env/server': `const env = globalThis.__securityHeadersEnv;
    export const CF_ACCESS_TEAM_DOMAIN = env.CF_ACCESS_TEAM_DOMAIN;
    export const CF_ACCESS_AUDIENCE_TAG = env.CF_ACCESS_AUDIENCE_TAG;
    export const CF_ACCESS_LIBRARY_AUDIENCE_TAG = env.CF_ACCESS_LIBRARY_AUDIENCE_TAG;
    export let CF_ACCESS_MOCK_MODE = env.CF_ACCESS_MOCK_MODE;
    globalThis.__securityHeadersSetMockMode = (value) => { CF_ACCESS_MOCK_MODE = value; };
    export const CF_ACCESS_MOCK_SERVICE_SUB = env.CF_ACCESS_MOCK_SERVICE_SUB;`,
  jose: `export const createRemoteJWKSet = () => ({});
    export const jwtVerify = (...args) => globalThis.__securityHeadersVerify(...args);`,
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
    // Outside Vite, import.meta.env is undefined.
    const source = readFileSync(new URL(url), 'utf8')
      .replaceAll('import.meta.env?.DEV', 'globalThis.__securityHeadersDev')
      .replaceAll('import.meta.env.DEV', 'globalThis.__securityHeadersDev');
    return { format: 'module-typescript', source, shortCircuit: true };
  },
});

const { onRequest } = await import('../src/middleware');

function run(path: string, init: { headers?: Record<string, string>; host?: string; page?: () => Response } = {}) {
  const url = new URL(path, `https://${init.host ?? 'coaching.example'}`);
  const context = {
    request: new Request(url, { headers: init.headers }),
    url,
    locals: {} as Record<string, unknown>,
    site: new URL('https://coaching.example'),
    redirect: (location: string) => Response.redirect(location, 302),
    // Dev mock mode reads its `twd-mock-email` sign-in from here (#516).
    cookies: { get: (_name: string) => undefined },
  };
  const next = async () => (init.page ?? (() => new Response('page', { headers: { 'Content-Type': 'text/html' } })))();
  return (onRequest as any)(context, next) as Promise<Response>;
}

test('middleware: a public page is secured', async () => {
  const response = await run('/');
  assertSecured(response);
  assert.equal(await response.text(), 'page');
});

test('middleware: an immutable redirect from a public route is secured', async () => {
  const response = await run('/blog', { page: () => Response.redirect('https://coaching.example/blog/', 301) });
  assertSecured(response);
  assert.equal(response.status, 301);
});

test('middleware: a protected API without an assertion answers a secured 401', async () => {
  const original = console.error;
  console.error = () => {};
  const response = await run('/api/feedback').finally(() => { console.error = original; });
  assert.equal(response.status, 401);
  assertSecured(response);
  assert.match((await response.json()).error, /Unauthorized/);
});

test('middleware: the non-canonical host redirect is secured and honors PUBLIC_ORIGIN', async () => {
  const response = await run('/dashboard', { host: 'www.coaching.example' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), 'https://coaching.example/dashboard');
  assertSecured(response);

  stubs.__securityHeadersCfEnv.PUBLIC_ORIGIN = 'https://coach.example.test';
  try {
    const custom = await run('/dashboard', { host: 'www.coach.example.test' });
    assert.equal(custom.status, 302);
    assert.equal(custom.headers.get('Location'), 'https://coach.example.test/dashboard');
    assertSecured(custom);
  } finally {
    delete stubs.__securityHeadersCfEnv.PUBLIC_ORIGIN;
  }
});

test('middleware: a failed verification answers a secured 403', async () => {
  stubs.__securityHeadersVerify = async () => { throw new Error('bad token'); };
  const original = console.error;
  console.error = () => {};
  try {
    const response = await run('/dashboard', { headers: { 'Cf-Access-Jwt-Assertion': 'token' } });
    assert.equal(response.status, 403);
    assertSecured(response);
  } finally {
    console.error = original;
    stubs.__securityHeadersVerify = async () => ({ payload: { sub: 'user', email: 'Client@Example.com' } });
  }
});

test('middleware: a verified page is secured and keeps its own CSP', async () => {
  const response = await run('/dashboard', {
    headers: { 'Cf-Access-Jwt-Assertion': 'token' },
    page: () => new Response('dash', { headers: { 'Content-Security-Policy': "frame-ancestors 'self'" } }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Security-Policy'), "frame-ancestors 'self'");
  assert.equal(response.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(await response.text(), 'dash');
});

test('middleware: the dev mock-mode path is secured', async () => {
  stubs.__securityHeadersDev = true;
  stubs.__securityHeadersSetMockMode(true);
  const original = console.log;
  console.log = () => {};
  try {
    const response = await run('/dashboard');
    assert.equal(response.status, 200);
    assertSecured(response);
  } finally {
    console.log = original;
    stubs.__securityHeadersDev = false;
    stubs.__securityHeadersSetMockMode(false);
  }
});
