export const prerender = false;

import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { db } from '../../db';
import { libraryPublicationRecovery } from '../../db/schema';
import { libraryChangeOperationSchema } from '../../lib/libraryChange';
import { coachGuides } from '../../lib/coachConfig';
import { fetchLibrarySnapshot, libraryServiceHeaders } from '../../lib/libraryApi';
import { publicationRecoveryActivity, productionOperation, reconcileLibraryPublication } from '../../lib/libraryPublicationRecovery';

export const GET: APIRoute = async () => {
  const receipt = db.select().from(libraryPublicationRecovery).get();
  return Response.json({ pending: Boolean(receipt), active: publicationRecoveryActivity.active, publicationId: receipt?.publicationId ?? null });
};

// A publish attempt with no publication id whose record is still missing this
// long after it started never committed: the Worker writes the record in the
// same D1 batch as the changes, and the attempt timed out after 30 seconds.
const UNCONFIRMED_RECEIPT_GRACE_MS = 10 * 60_000;

/**
 * The Recover button. Confirms an uncertain publication against the Worker's
 * publication records and reconciles the local Library when one matches. A
 * receipt that cannot have committed is discarded instead, so staged changes
 * stay staged and publishing resumes.
 */
export const POST: APIRoute = async () => {
  if (publicationRecoveryActivity.active) return Response.json({ error: 'Publication is still running. Try recovery after it finishes.' }, { status: 409 });
  const receipt = db.select().from(libraryPublicationRecovery).get();
  if (!receipt) return Response.json({ status: 'recovered' });
  const origin = process.env.COACH_OS_LIBRARY_API_URL;
  if (!origin) return Response.json({ error: 'Library API is not configured' }, { status: 503 });
  publicationRecoveryActivity.active = true;
  try {
    coachGuides();
    const operations = libraryChangeOperationSchema.array().parse(JSON.parse(receipt.operationsJson));
    const url = new URL('/api/admin/library/publications', origin);
    if (receipt.publicationId) url.searchParams.set('id', receipt.publicationId);
    const response = await fetch(url, { headers: libraryServiceHeaders(), signal: AbortSignal.timeout(30_000), redirect: 'error' });
    if (!response.ok) throw new Error('Could not verify publication history. Your local work is retained.');
    const payload = await response.json() as { publications: Array<{ id: string; operationsJson: string; createdAt: number }> };
    const expected = canonical(operations.map(productionOperation));
    const record = payload.publications.find((item) =>
      (receipt.publicationId ? item.id === receipt.publicationId : item.createdAt * 1000 >= receipt.createdAt - 2000)
      && canonical(JSON.parse(item.operationsJson)) === expected);
    if (!record && !receipt.publicationId && Date.now() - receipt.createdAt > UNCONFIRMED_RECEIPT_GRACE_MS) {
      db.delete(libraryPublicationRecovery).where(eq(libraryPublicationRecovery.id, receipt.id)).run();
      return Response.json({ status: 'discarded' });
    }
    if (!record) return Response.json({ error: 'No matching publication could be confirmed. Local work is retained and publishing stays paused; review publication history before resolving this uncertain attempt.' }, { status: 409 });
    const snapshot = await fetchLibrarySnapshot(origin);
    const count = reconcileLibraryPublication(snapshot, operations);
    return Response.json({ status: 'recovered', publicationId: record.id, count, version: snapshot.version });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Publication recovery failed. Try again.' }, { status: 502 });
  } finally {
    publicationRecoveryActivity.active = false;
  }
};

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value);
}
