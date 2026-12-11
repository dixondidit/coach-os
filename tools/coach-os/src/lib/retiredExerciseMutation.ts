import type { APIRoute } from 'astro';

export function retiredExerciseMutation(label = 'Direct Exercise mutation'): APIRoute {
  return async () => new Response(JSON.stringify({
    error: `${label} is retired. Stage changes in the Exercise Library and use Review & Publish.`,
  }), { status: 410, headers: { 'content-type': 'application/json' } });
}
