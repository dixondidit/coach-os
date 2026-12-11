export const prerender = false;

import type { APIRoute } from 'astro';
import { proxyCommunicationAttachment } from '../../../../lib/communicationProxy';

/** Start a coach reply with images; the Worker reserves the Cloudflare Images uploads (issue #287). */
export const POST: APIRoute = ({ request }) => proxyCommunicationAttachment(request, { kind: 'images' });
