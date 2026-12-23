import type { APIRoute } from 'astro';
import { loadClientWorkspace, normalizeClientEmail } from '../../lib/clientWorkspaceLoader';
export const GET: APIRoute = async ({ url }) => {
  const headers = { 'Cache-Control': 'no-store' };
  const email = normalizeClientEmail(url.searchParams.get('email') || undefined);
  if (!email) return Response.json({ error: 'A valid client email is required.' }, { status: 400, headers });
  try {
    const workspace = await loadClientWorkspace(email);
    // Existing tabs still expect full workout objects. New tabs already have
    // those days in the plan or, when a draft replaced one, in draftOriginals.
    if (url.searchParams.get('history') !== 'dates') return Response.json(workspace, { headers });
    const { publishedWorkouts, initialData, clientHistory, ...rest } = workspace;
    return Response.json({
      ...rest,
      initialData: initialData && { name: initialData.name, coachNotes: initialData.coachNotes, trainingPlan: initialData.trainingPlan },
      publishedWorkoutDates: publishedWorkouts.map(day => day.date),
      clientHistory: clientHistory.map(({ client_email, prescription_occurrence_id, ...record }) => record),
    }, { headers });
  }
  catch (error) { console.error('Failed to load client workspace:', error); return Response.json({ error: 'Could not load this client workspace.' }, { status: 500, headers }); }
};
