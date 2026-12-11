import { libraryServiceHeaders } from './libraryApi';

export async function proxyMediaManagement(request: Request, productionPath: string) {
  const apiUrl = process.env.COACH_OS_LIBRARY_API_URL;
  if (!apiUrl) return privateMediaManagementResponse({ error: 'Media management API is not configured' }, 503);
  const target = new URL(productionPath, apiUrl);
  let response: Response;
  try {
    response = await fetch(target, {
      method: request.method,
      headers: {
        ...libraryServiceHeaders(),
        ...(request.headers.get('Content-Type') ? { 'Content-Type': request.headers.get('Content-Type')! } : {}),
        // Astro 7's CSRF origin check rejects form-like or content-type-less
        // requests whose Origin doesn't match the target; server-to-server
        // calls have no ambient Origin, so state it explicitly.
        'Origin': target.origin,
      },
      body: ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer(),
      redirect: 'error',
    });
  } catch {
    return privateMediaManagementResponse({ error: 'Production Media Catalogue is unavailable' }, 503);
  }
  return new Response(await response.arrayBuffer(), {
    status: response.status,
    headers: {
      'Content-Type': response.headers.get('Content-Type') || 'application/json',
      // Media-management responses can contain short-lived delivery URLs. Keep
      // them out of the browser and any intermediary cache even if the Worker
      // response did not provide its own cache directive.
      'Cache-Control': 'private, no-store',
    },
  });
}

function privateMediaManagementResponse(body: Record<string, string>, status: number) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });
}
