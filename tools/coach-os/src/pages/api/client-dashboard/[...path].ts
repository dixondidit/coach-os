import type { APIRoute } from 'astro';
import { clientDashboardProxy, dashboardReadHeaders, parseClientDashboardPath } from '../../../lib/clientDashboardProxy';
import { inboxWithoutLater, laterDeps } from '../../../lib/messageLater';

export const GET: APIRoute = async ({ params, url }) => {
  const response = await clientDashboardProxy(params.path, url);
  if (!response.ok || url.searchParams.get('summary') !== 'inbox') return response;
  const { email } = parseClientDashboardPath(params.path)!;
  const payload = await response.json() as { threads?: Parameters<typeof inboxWithoutLater>[2] };
  return Response.json({ ...payload, ...(payload.threads ? { threads: inboxWithoutLater(laterDeps(), email, payload.threads) } : {}) }, { headers: dashboardReadHeaders });
};
export const ALL: APIRoute = () => Response.json({ error: 'Client dashboard preview is read-only.' }, { status: 405, headers: { ...dashboardReadHeaders, Allow: 'GET' } });
