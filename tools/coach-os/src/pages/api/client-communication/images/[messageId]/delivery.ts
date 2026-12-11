export const prerender = false;

import type { APIRoute } from 'astro';
import { proxyCommunicationAttachment } from '../../../../../lib/communicationProxy';

/** Signed links to a reply's images for the Coach OS thread. */
export const GET: APIRoute = ({ request, params }) => proxyCommunicationAttachment(request, { kind: 'images', messageId: params.messageId, action: 'delivery' });
