export const prerender = false;

import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db';
import { exerciseWorkState } from '../../db/schema';
import { readJsonBody } from '../../lib/apiRequest';

const updateSchema = z.object({
  exerciseStableId: z.string().trim().min(1).max(200),
  status: z.enum(['clear', 'needs-refilming']),
}).strict();

export const GET: APIRoute = async () => Response.json({
  states: await db.select().from(exerciseWorkState),
});

export const PUT: APIRoute = async ({ request }) => {
  let body: unknown;
  try { body = await readJsonBody(request); }
  catch { return Response.json({ error: 'Request body must be valid JSON' }, { status: 400 }); }
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) return Response.json({ error: 'Invalid exercise work state' }, { status: 400 });
  const updatedAt = Date.now();
  try {
    await db.insert(exerciseWorkState).values({ ...parsed.data, updatedAt }).onConflictDoUpdate({ target: exerciseWorkState.exerciseStableId, set: { status: parsed.data.status, updatedAt } });
    const [state] = await db.select().from(exerciseWorkState).where(eq(exerciseWorkState.exerciseStableId, parsed.data.exerciseStableId)).limit(1);
    return Response.json({ state });
  } catch (error) {
    console.error('Unable to save exercise work state', error);
    return Response.json({ error: 'Unable to save exercise work state' }, { status: 500 });
  }
};
