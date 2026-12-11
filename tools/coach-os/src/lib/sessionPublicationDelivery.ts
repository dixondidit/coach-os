import type { SessionPublicationPayload, SessionPublicationReceipt } from '../../../../src/lib/sessionPublication';
import { SessionStore } from './sessionStore';
import { SessionValidationError } from './sessionReview';
import { libraryServiceHeaders } from './libraryApi';

export type PublicationTransport = (payload: SessionPublicationPayload, lookup: boolean) => Promise<Response>;

export function publicationTransport(): PublicationTransport {
  const configured = process.env.COACH_OS_LIBRARY_API_URL;
  if (!configured || !process.env.COACH_OS_SERVICE_ID || !process.env.COACH_OS_SERVICE_SECRET) {
    const error = new SessionValidationError('Configure the Coach OS publication service URL and Access service credentials before publishing');
    error.status = 503;
    throw error;
  }
  const target = new URL('/api/admin/session-recaps', configured);
  // Local fixtures can use loopback HTTP; production credentials require HTTPS.
  if (target.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) {
    throw new SessionValidationError('Publication service must use HTTPS');
  }
  return (payload, lookup) => {
    const url = new URL(target);
    if (lookup) { url.searchParams.set('email', payload.clientEmail); url.searchParams.set('id', payload.publicationId); }
    return fetch(url, {
      method: lookup ? 'GET' : 'POST', redirect: 'error',
      headers: { ...libraryServiceHeaders(), 'Content-Type': 'application/json' },
      ...(lookup ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(30_000),
    });
  };
}

/** The durable attempt is written before any network I/O. Reconciliation reuses it verbatim. */
export async function deliverSessionPublication(store: SessionStore, email: string, id: string, revision: number,
  action: 'publish' | 'reconcile', transport: PublicationTransport) {
  const payload = action === 'publish' ? store.preparePublication(email, id, revision) : store.reconciliationPayload(email, id);
  if (store.publicationStatus(email, id).state === 'published') return store.publicationStatus(email, id);
  store.markPublication(payload.publicationId, 'publishing');
  try {
    if (action === 'reconcile') {
      const lookup = await transport(payload, true);
      if (!lookup.ok) throw new Error('Could not check the remote receipt. Check service access and reconcile again.');
      const result = await lookup.json() as { receipt?: SessionPublicationReceipt | null };
      if (!Object.prototype.hasOwnProperty.call(result, 'receipt')) throw new Error('Invalid receipt response');
      if (result.receipt) {
        store.confirmPublication(payload, result.receipt);
        return store.publicationStatus(email, id);
      }
      // Absence does not prove an earlier POST failed: send exactly the same
      // publication identity and approved snapshot, allowing the Worker to deduplicate.
    }
    const response = await transport(payload, false);
    if (!response.ok) {
      const definitive = response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status);
      store.markPublication(payload.publicationId, definitive ? 'failed' : 'unknown',
        definitive ? `Publication was rejected (${response.status}). Check service access, client setup, and version conflicts before retrying.`
          : 'Delivery outcome is unknown. Reconcile publication to check its receipt safely.');
    } else {
      const result = await response.json() as { receipt: SessionPublicationReceipt };
      store.confirmPublication(payload, result.receipt);
    }
  } catch {
    store.markPublication(payload.publicationId, 'unknown', 'Delivery outcome is unknown. Reconcile publication to check its receipt safely.');
  }
  return store.publicationStatus(email, id);
}
