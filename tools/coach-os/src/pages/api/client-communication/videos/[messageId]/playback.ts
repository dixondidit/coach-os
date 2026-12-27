export const prerender = false;

import type { APIRoute } from 'astro';
import { clientVideoDelivery } from '../../../../../lib/clientVideoDelivery';

/** Coach OS playback of a client's message video while Stream still has it. */
export const GET: APIRoute = ({ params, url }) => clientVideoDelivery('playback', params.messageId, url);
