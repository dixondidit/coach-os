export const prerender = false;

import type { APIRoute } from 'astro';
import { clientVideoDelivery } from '../../../../../lib/clientVideoDelivery';

/** The still a message's video rests on until it plays (issue #83), `timeSeconds` into it. */
export const GET: APIRoute = ({ params, url }) => clientVideoDelivery('poster', params.messageId, url, { timeSeconds: String(Number(url.searchParams.get('timeSeconds')) || 0) });
