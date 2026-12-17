import { libraryServiceHeaders } from './libraryApi';

const views = new Set(['workout', 'week-ledger', 'progress', 'feedback/progress-exercise', 'library', 'resources', 'communication', 'session-recaps', 'activity']);
export const dashboardReadHeaders = { 'Cache-Control': 'private, no-store', 'Content-Type': 'application/json' };

export function parseClientDashboardPath(path: string | undefined) {
  if (!path) return null;
  const [address, ...parts] = path.split('/');
  let email: string;
  try { email = decodeURIComponent(address).trim().toLowerCase(); } catch { return null; }
  if (email.length > 254 || !/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(email)) return null;
  const resource = parts.join('/');
  if (!views.has(resource)
    && !/^media\/(delivery|playback|thumbnail)\/[^/]+$/.test(resource)
    // A message video, played as the client would see it (issue #278), and a coach reply's images (issue #287).
    && !/^communication\/videos\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/playback$/i.test(resource)
    && !/^communication\/images\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/delivery$/i.test(resource)) return null;
  return { email, resource };
}

/**
 * Reads one published client dashboard resource from the Worker. `timeoutMs`
 * is how long to wait for the Worker before answering 502; pass a few seconds
 * when the caller has a local fallback and must not stall.
 */
export async function clientDashboardProxy(path: string | undefined, requestUrl: URL, { timeoutMs = 30_000 }: { timeoutMs?: number } = {}) {
  const parsed = parseClientDashboardPath(path);
  if (!parsed) return Response.json({ error: 'Invalid client dashboard request.' }, { status: 400, headers: dashboardReadHeaders });
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured) return Response.json({ error: 'Configure the Coach OS service connection to load published client dashboards.' }, { status: 503, headers: dashboardReadHeaders });
  try {
    const target = new URL('/api/admin/client-dashboard', configured);
    target.searchParams.set('email', parsed.email);
    target.searchParams.set('resource', parsed.resource);
    for (const key of ['conversationId', 'cursor', 'filter', 'posterTimeSeconds', 'timeSeconds', 'variant', 'autoplay', 'from', 'to', 'exercise', 'summary']) {
      const value = requestUrl.searchParams.get(key);
      if (value !== null) target.searchParams.set(key, value);
    }
    const response = await fetch(target, { headers: libraryServiceHeaders(), signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (response.status === 404) {
      if (response.headers.get('Content-Type')?.toLowerCase().includes('application/json')) {
        const payload = await response.json().catch(() => ({})) as { error?: unknown };
        const safeErrors = new Set(['Client not found', 'Media not found', 'Conversation not found', 'Session recap not found', 'Video not found', 'Exercise not found']);
        const error = typeof payload.error === 'string' && safeErrors.has(payload.error)
          ? payload.error
          : 'The requested client dashboard item was not found.';
        return Response.json({ error }, { status: 404, headers: dashboardReadHeaders });
      }
      return Response.json({ error: 'The published client dashboard could not be loaded. Check that the dashboard service is up to date.' }, { status: 502, headers: dashboardReadHeaders });
    }
    if (!response.headers.get('Content-Type')?.toLowerCase().includes('application/json')) {
      return Response.json({ error: 'The dashboard service returned an unexpected response. Check the Coach OS service connection.' }, { status: 502, headers: dashboardReadHeaders });
    }
    if (!response.ok) {
      // A message video's own states read as the client sees them.
      const payload = response.status === 409 || response.status === 410 ? await response.json().catch(() => ({})) as { error?: unknown } : {};
      if (payload.error === 'This video has expired' || payload.error === 'This video is still processing') {
        return Response.json({ error: payload.error }, { status: response.status, headers: dashboardReadHeaders });
      }
      return Response.json({ error: 'The published client dashboard could not be loaded. Try again in a moment.' }, { status: response.status, headers: dashboardReadHeaders });
    }
    return new Response(response.body, { status: response.status, headers: dashboardReadHeaders });
  } catch {
    return Response.json({ error: 'The published client dashboard is unavailable. Try again in a moment.' }, { status: 502, headers: dashboardReadHeaders });
  }
}
