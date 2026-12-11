export const prerender = false;

import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { logEvent } from '../../../../lib/logEvent';
import { CF_ACCESS_LIBRARY_SERVICE_SUB } from 'astro:env/server';
import { PublicationConflict, publishLibraryChanges, type LibraryPublicationOperation } from '../../../../lib/libraryPublication';
import { isLibraryServiceIdentity } from '../../../../lib/libraryServiceAuth';
import { libraryPublicationRequestSchema } from '../../../../lib/libraryPublicationSchema';

export const POST: APIRoute = async ({ request, locals }) => {
  if (!isLibraryServiceIdentity(locals.user, CF_ACCESS_LIBRARY_SERVICE_SUB)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = libraryPublicationRequestSchema.safeParse(await jsonBody(request));
  if (!parsed.success) return Response.json({ error: 'Invalid publication operation' }, { status: 400 });

  try {
    const operations = 'operations' in parsed.data ? parsed.data.operations : [parsed.data];
    const actorIdentity = String(locals.user?.common_name || locals.user?.sub || 'library-service');
    const result = await publishLibraryChanges(env.DB, actorIdentity, operations as LibraryPublicationOperation[]);
    return Response.json({ status: 'published', ...result });
  } catch (error) {
    if (error instanceof PublicationConflict) {
      return Response.json({ error: error.message, code: 'publication_conflict' }, { status: 409 });
    }
    logEvent('library.publish-failed', { route: '/api/admin/library/publish', status: 500 }, error);
    return Response.json({ error: 'Publication failed; no changes were applied' }, { status: 500 });
  }
};

async function jsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}
