import type { MiddlewareHandler } from 'astro';

// Limit compression to workspace reads. Other Studio routes include media,
// partial downloads and long-lived streams.
const workspaceReads = new Set([
  '/api/client-workspace', '/api/client-communication', '/api/sessions',
  '/api/client-progress', '/api/client-completion', '/api/day-ledger',
]);

function acceptsGzip(header: string | null) {
  const weights = new Map<string, number>();
  for (const token of header?.split(',') ?? []) {
    const [name = '', parameter] = token.trim().toLowerCase().split(/\s*;\s*/);
    const weight = parameter === undefined ? 1 : Number(/^q\s*=\s*([\d.]+)$/.exec(parameter)?.[1]);
    weights.set(name, weight >= 0 && weight <= 1 ? weight : 0);
  }
  const gzip = weights.get('gzip') ?? weights.get('*') ?? 0;
  return gzip > 0 && gzip >= (weights.get('identity') ?? 0);
}

export const onRequest = (async ({ request, url }, next) => {
  const response = await next();
  const { body, headers } = response;
  if (request.method !== 'GET' || !workspaceReads.has(url.pathname) || response.status !== 200 || !body
    || !/^application\/json(?:;|$)/i.test(headers.get('Content-Type') ?? '')
    || headers.has('Content-Encoding') || headers.has('Content-Range')
    || /\bno-transform\b/i.test(headers.get('Cache-Control') ?? '')) return response;

  if (!headers.get('Vary')?.split(',').some(v => ['*', 'accept-encoding'].includes(v.trim().toLowerCase()))) {
    headers.append('Vary', 'Accept-Encoding');
  }
  if (!acceptsGzip(request.headers.get('Accept-Encoding'))) return response;

  headers.delete('Content-Length');
  headers.delete('ETag');
  headers.set('Content-Encoding', 'gzip');
  return new Response(body.pipeThrough(new CompressionStream('gzip')), { headers });
}) satisfies MiddlewareHandler;
