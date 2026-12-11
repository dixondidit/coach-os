export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { isLibraryServiceIdentity } from '../../../../lib/libraryServiceAuth';
import { readInstructionVocabularySnapshot } from '../../../../lib/instructionVocabularySnapshot';

export const GET: APIRoute = async ({ locals }) => {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return Response.json(await readInstructionVocabularySnapshot(env.DB));
};
