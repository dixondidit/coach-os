export const prerender = false;

import type { APIRoute } from 'astro';
import { loadDemoStill } from '../../../lib/demoStill';

/**
 * The library demo still of a conversation's Exercise, same-origin for frame
 * markup's compare still (issue #293). The panel passes what the conversation
 * is about; the still is the one that client's workout shows.
 */
export const GET: APIRoute = async ({ url }) => {
  const email = url.searchParams.get('email')?.trim().toLowerCase() || '';
  if (email.length > 254 || !/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(email)) {
    return Response.json({ error: 'Invalid client email' }, { status: 400, headers: { 'Cache-Control': 'private, no-store' } });
  }
  const read = (key: string) => url.searchParams.get(key)?.trim().slice(0, 200) || null;
  return loadDemoStill(email, { workoutDate: read('workoutDate'), occurrenceId: read('occurrenceId'), exerciseName: read('exercise') });
};
