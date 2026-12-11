export const prerender = false;

import type { APIRoute } from 'astro';
import { proxyCommunicationAttachment } from '../../../../../lib/communicationProxy';

/** The browser finished sending a reply's images; the Worker confirms them and tells the client. */
export const POST: APIRoute = ({ request, params }) => proxyCommunicationAttachment(request, { kind: 'images', messageId: params.messageId, action: 'uploaded' });
