export const prerender = false;

import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db';
import { libraryDraftExercises, libraryPublicationRecovery } from '../../db/schema';
import { readJsonBody } from '../../lib/apiRequest';
import { anatomyDemoSchema, serializeAnatomyDemo } from '../../../../../src/lib/anatomyDemo';
import { exerciseMediaCompositionSchema } from '../../../../../src/lib/exerciseMediaComposition';

const updateSchema = z.discriminatedUnion('field', [
  z.object({ stableId: z.string().startsWith('draft-'), field: z.literal('canonicalName'), value: z.string() }).strict(),
  z.object({ stableId: z.string().startsWith('draft-'), field: z.literal('primaryDemo'), value: z.string().url().nullable(), mediaAssetStableId: z.string().min(1).nullable().optional(), thumbnailTimeSeconds: z.number().nonnegative().nullable().optional() }).strict(),
  z.object({ stableId: z.string().startsWith('draft-'), field: z.literal('exerciseMedia'), value: exerciseMediaCompositionSchema }).strict(),
  z.object({ stableId: z.string().startsWith('draft-'), field: z.literal('anatomyDemo'), value: anatomyDemoSchema.nullable() }).strict(),
  z.object({ stableId: z.string().startsWith('draft-'), field: z.literal('tags'), value: z.array(z.string().min(1)) }).strict(),
  z.object({ stableId: z.string().startsWith('draft-'), field: z.literal('modalities'), value: z.array(z.string().min(1)) }).strict(),
]);
const deleteSchema = z.object({ stableId: z.string().startsWith('draft-') }).strict();

export const POST: APIRoute = async () => {
  const stableId = `draft-${crypto.randomUUID()}`;
  await db.insert(libraryDraftExercises).values({ stableId, canonicalName: '', primaryDemoUrl: null, primaryDemoMediaAssetStableId: null, primaryDemoThumbnailTimeSeconds: null, anatomyDemoJson: null });
  return Response.json({ stableId, canonicalName: '', primaryDemoUrl: null, primaryDemoMediaAssetStableId: null, primaryDemoThumbnailTimeSeconds: null, anatomyDemo: null }, { status: 201 });
};

export const PUT: APIRoute = async ({ request }) => {
  try {
    const parsed = updateSchema.safeParse(await readJsonBody(request));
    if (!parsed.success) return invalidDraftResponse();
    const recovery = db.select().from(libraryPublicationRecovery).get();
    if (recovery && JSON.parse(recovery.operationsJson).some((operation: { stableId: string }) => operation.stableId === parsed.data.stableId)) return Response.json({ error: 'This exercise is awaiting publication recovery.' }, { status: 409 });
    const updatedAt = Math.floor(Date.now() / 1_000);
    const update = parsed.data.field === 'canonicalName' ? { canonicalName: parsed.data.value, updatedAt }
      : parsed.data.field === 'primaryDemo' ? { primaryDemoUrl: parsed.data.value, primaryDemoMediaAssetStableId: parsed.data.mediaAssetStableId ?? null, primaryDemoThumbnailTimeSeconds: parsed.data.thumbnailTimeSeconds ?? null, updatedAt }
      : parsed.data.field === 'exerciseMedia' ? {
          mediaJson: JSON.stringify(parsed.data.value),
          primaryDemoUrl: parsed.data.value[0]?.url || null,
          primaryDemoMediaAssetStableId: parsed.data.value[0]?.mediaAssetStableId || null,
          primaryDemoThumbnailTimeSeconds: parsed.data.value[0]?.thumbnail?.timeSeconds ?? null,
          updatedAt,
        }
      : parsed.data.field === 'anatomyDemo' ? { anatomyDemoJson: serializeAnatomyDemo(parsed.data.value), updatedAt }
      : parsed.data.field === 'tags' ? { tagStableIds: JSON.stringify(parsed.data.value), updatedAt }
      : { modalityStableIds: JSON.stringify(parsed.data.value), updatedAt };
    const result = await db.update(libraryDraftExercises).set(update).where(eq(libraryDraftExercises.stableId, parsed.data.stableId));
    if (result.changes === 0) return Response.json({ error: 'Draft not found' }, { status: 404 });
    return Response.json({ status: 'saved' });

  } catch (error) {
    // A thrown error still answers 500; the log is what CI keeps.
    console.error('library-drafts PUT failed:', error);
    throw error;
  }
};

export const DELETE: APIRoute = async ({ request }) => {
  const parsed = deleteSchema.safeParse(await readJsonBody(request));
  if (!parsed.success) return invalidDraftResponse();
  const recovery = db.select().from(libraryPublicationRecovery).get();
  if (recovery && JSON.parse(recovery.operationsJson).some((operation: { stableId: string }) => operation.stableId === parsed.data.stableId)) return Response.json({ error: 'This exercise is awaiting publication recovery.' }, { status: 409 });
  await db.delete(libraryDraftExercises).where(eq(libraryDraftExercises.stableId, parsed.data.stableId));
  return Response.json({ status: 'discarded' });
};

function invalidDraftResponse() {
  return Response.json({ error: 'Invalid Exercise draft operation' }, { status: 400 });
}
