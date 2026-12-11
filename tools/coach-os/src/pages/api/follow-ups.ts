export const prerender = false;

import type { APIRoute } from 'astro';
import { resolveFollowUpsDir } from '../../lib/clientFilesPaths';
import { applyCoachDefaults } from '../../lib/coachDefaults';
import { handleTriageGet, handleTriagePost, type TriageDeps } from '../../lib/followUpTriageRoute';
import { getSessionStore } from '../../lib/sessionRoute';

// Follow-up triage (issue #431): the /follow-ups page's taps and the nightly job's queue writes.
const deps = (): TriageDeps => {
  applyCoachDefaults();
  return {
    dir: resolveFollowUpsDir(process.env, process.cwd()),
    apiUrl: process.env.COACH_OS_LIBRARY_API_URL || null,
    publicOrigin: process.env.COACH_OS_PUBLIC_ORIGIN || null,
    sessions: getSessionStore,
  };
};

export const GET: APIRoute = ({ request }) => handleTriageGet(request, deps());
export const POST: APIRoute = ({ request }) => handleTriagePost(request, deps());
