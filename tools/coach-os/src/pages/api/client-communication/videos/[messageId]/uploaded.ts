export const prerender = false;

import type { APIRoute } from 'astro';
import { proxyCommunicationAttachment } from '../../../../../lib/communicationProxy';

/** The browser finished the tus upload of a reply's video; the Worker marks it processing and tells the client. */
export const POST: APIRoute = ({ request, params }) => proxyCommunicationAttachment(request, { kind: 'videos', messageId: params.messageId, action: 'uploaded' });
