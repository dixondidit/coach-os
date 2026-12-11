export const prerender = false;

import type { APIRoute } from 'astro';
import { proxyCommunicationAttachment } from '../../../../lib/communicationProxy';

/** Start a coach reply with a video; the Worker reserves the Stream tus upload (issue #287). */
export const POST: APIRoute = ({ request }) => proxyCommunicationAttachment(request, { kind: 'videos' });
