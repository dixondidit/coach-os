export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { logEvent } from '../../../../lib/logEvent';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { z } from 'zod';
import { instructionVocabularyReversalRequestSchema } from '../../../../lib/instructionVocabulary';
import {
  InstructionVocabularyConflict,
  prepareInstructionVocabularyReversal,
  readInstructionVocabularyPublications,
} from '../../../../lib/instructionVocabularyPublication';
import { isLibraryServiceIdentity } from '../../../../lib/libraryServiceAuth';

export const GET: APIRoute = async ({ locals, url }) => {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const parsed = z.object({ id: z.string().uuid().optional() }).strict().safeParse(Object.fromEntries(url.searchParams));
  if (!parsed.success) return Response.json({ error: 'Invalid Instruction Vocabulary Publication query' }, { status: 400 });
  return Response.json({ publications: await readInstructionVocabularyPublications(env.DB, parsed.data.id) });
};

export const POST: APIRoute = async ({ request, locals }) => {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const parsed = instructionVocabularyReversalRequestSchema.safeParse(await jsonBody(request));
  if (!parsed.success) return Response.json({ error: 'Invalid Instruction Vocabulary Publication Record' }, { status: 400 });

  try {
    const reversal = await prepareInstructionVocabularyReversal(env.DB, parsed.data.publicationId);
    return Response.json({ status: 'reversal-ready', publicationId: parsed.data.publicationId, ...reversal });
  } catch (error) {
    if (error instanceof InstructionVocabularyConflict) {
      const missing = error.message.endsWith('was not found');
      return Response.json(
        { error: error.message, code: missing ? 'publication_not_found' : 'publication_conflict' },
        { status: missing ? 404 : 409 },
      );
    }
    logEvent('instruction-vocabulary.reversal-failed', { route: '/api/admin/instruction-vocabulary/publications', status: 500 }, error);
    return Response.json({ error: 'Instruction Vocabulary reversal could not be prepared' }, { status: 500 });
  }
};

async function jsonBody(request: Request): Promise<unknown> {
  try { return await request.json(); } catch { return undefined; }
}
