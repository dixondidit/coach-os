export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { logEvent } from '../../../../lib/logEvent';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { instructionVocabularyPublicationRequestSchema } from '../../../../lib/instructionVocabulary';
import {
  InstructionVocabularyConflict,
  publishInstructionVocabulary,
} from '../../../../lib/instructionVocabularyPublication';
import { isLibraryServiceIdentity } from '../../../../lib/libraryServiceAuth';

export const POST: APIRoute = async ({ request, locals }) => {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = instructionVocabularyPublicationRequestSchema.safeParse(await jsonBody(request));
  if (!parsed.success) return Response.json({ error: 'Invalid Instruction Vocabulary Publication Batch' }, { status: 400 });

  try {
    const actorIdentity = String(locals.user?.common_name || locals.user?.sub || 'instruction-vocabulary-service');
    const result = await publishInstructionVocabulary(env.DB, actorIdentity, parsed.data.operations);
    return Response.json({ status: 'published', ...result });
  } catch (error) {
    if (error instanceof InstructionVocabularyConflict) {
      return Response.json({ error: error.message, code: 'publication_conflict' }, { status: 409 });
    }
    logEvent('instruction-vocabulary.publish-failed', { route: '/api/admin/instruction-vocabulary/publish', status: 500 }, error);
    return Response.json({ error: 'Instruction Vocabulary publication failed; no changes were applied' }, { status: 500 });
  }
};

async function jsonBody(request: Request): Promise<unknown> {
  try { return await request.json(); } catch { return undefined; }
}
