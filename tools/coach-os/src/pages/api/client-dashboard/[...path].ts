import type { APIRoute } from 'astro';
import { clientDashboardProxy, dashboardReadHeaders } from '../../../lib/clientDashboardProxy';

export const GET: APIRoute = ({ params, url }) => clientDashboardProxy(params.path, url);
export const ALL: APIRoute = () => Response.json({ error: 'Client dashboard preview is read-only.' }, { status: 405, headers: { ...dashboardReadHeaders, Allow: 'GET' } });
