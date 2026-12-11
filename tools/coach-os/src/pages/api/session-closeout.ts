export const prerender = false;

import type { APIRoute } from 'astro';
import { resolveFollowUpsDir } from '../../lib/clientFilesPaths';
import { TriageError, type PreparedWork } from '../../lib/followUpTriage';
import { declinePromise, queueFileNote, queuePromise, readCloseout, withoutEvidence, type CloseoutDeps } from '../../lib/sessionCloseout';
import { sessionClientDisplayName } from '../../lib/sessionClientRegistry';
import { nameWords, type PromiseSource } from '../../lib/sessionPromises';
import { SessionValidationError, validateClientEmail } from '../../lib/sessionReview';
import { assertSessionWriteOrigin, getSessionStore, readSessionJson, sessionErrorResponse, sessionResponse } from '../../lib/sessionRoute';

/**
 * The post-session closeout (issue #465): the promises of one session or
 * agenda, for Session Review's Closeout panel and the nightly follow-ups job.
 * Name the closeout by `agendaId` or `sessionId`; a linked pair is one
 * closeout whichever side is named. Private: nothing here reaches production.
 *
 *   GET ?email=&agendaId=|sessionId=   { closeout }: anchors, agenda, session, promises, triage summary
 */
// `detect` and `propose` from the nightly job (`forJob: true`, `source: 'agent'`) answer without evidence.
const deps = (): CloseoutDeps => ({
  sessions: getSessionStore(),
  triageDir: resolveFollowUpsDir(process.env, process.cwd()),
  clientName: sessionClientDisplayName,
});

function errorResponse(error: unknown) {
  if (error instanceof TriageError) return sessionResponse({ error: error.message }, error.status);
  return sessionErrorResponse(error);
}

export const GET: APIRoute = ({ request }) => {
  try {
    const params = new URL(request.url).searchParams;
    const email = validateClientEmail(params.get('email'));
    return sessionResponse({ closeout: readCloseout(deps(), email, { agendaId: params.get('agendaId'), sessionId: params.get('sessionId') }, false) });
  } catch (error) { return errorResponse(error); }
};

/**
 * Writes need the Coach OS origin in `Origin`, which the Mac job sends.
 *
 *   { action: 'detect', email, agendaId|sessionId, forJob? }    reads the text for promises; new ones are proposed
 *     (forJob: only the anchors and the promises, without evidence)
 *   { action: 'propose', email, agendaId|sessionId, text, evidence?, source? }
 *     one promise by hand ('manual', the default) or from the job ('agent');
 *     201 when stored, 200 with the stored record, whatever its status, when the closeout already holds it;
 *     supplied evidence on a recording is cleared when the recording is deleted, unless its notes hold it
 *   { action: 'edit', email, promiseId, revision, text }
 *   { action: 'decline' | 'restore', email, promiseId, revision }
 *   { action: 'note', email, agendaId|sessionId, text, section }
 *     a client-file line onto the private note queue as already noted; the nightly job writes it into the file
 *   { action: 'queue', email, promiseId, title?, prepared?, deadline? }
 *     onto the follow-ups page as `promise:<id>#1`: queued, exists, held (the open cap) or declined
 */
export const POST: APIRoute = async ({ request }) => {
  try {
    assertSessionWriteOrigin(request);
    const body = await readSessionJson(request);
    const email = validateClientEmail(body.email);
    const context = deps();
    const promises = context.sessions.promises;
    const promiseId = body.promiseId as string;
    const revision = body.revision as number;
    switch (body.action) {
      case 'detect': {
        const closeout = readCloseout(context, email, { agendaId: body.agendaId, sessionId: body.sessionId }, true);
        // The nightly job gets ids and decisions, never the private passages.
        if (body.forJob === true) return sessionResponse({ closeout: { anchors: closeout.anchors, promises: closeout.promises.map(withoutEvidence) } });
        return sessionResponse({ closeout });
      }
      case 'propose': {
        const source = (body.source ?? 'manual') as PromiseSource;
        if (source !== 'manual' && source !== 'agent') throw new SessionValidationError('source must be manual or agent');
        const anchors = promises.anchors(email, { agendaId: body.agendaId, sessionId: body.sessionId });
        const proposed = promises.propose(email, anchors, { text: body.text as string, evidence: typeof body.evidence === 'string' ? body.evidence : '', source }, nameWords(context.clientName(email)));
        const answer = source === 'agent' ? { ...proposed, promise: withoutEvidence(proposed.promise) } : proposed;
        return sessionResponse(answer, proposed.created ? 201 : 200);
      }
      case 'edit':
        return sessionResponse({ promise: promises.edit(email, promiseId, revision, body.text) });
      case 'decline':
        return sessionResponse({ promise: declinePromise(context, email, promiseId, revision) });
      case 'restore':
        return sessionResponse({ promise: promises.restore(email, promiseId, revision) });
      case 'queue': {
        const { result, promise } = queuePromise(context, email, promiseId, {
          ...(typeof body.title === 'string' ? { title: body.title } : {}),
          ...(body.prepared ? { prepared: body.prepared as PreparedWork } : {}),
          ...(typeof body.deadline === 'string' ? { deadline: body.deadline } : {}),
        });
        return sessionResponse({ result, promise });
      }
      case 'note': {
        const result = queueFileNote(context, email, { agendaId: body.agendaId, sessionId: body.sessionId }, { text: body.text, section: body.section });
        return sessionResponse(result, result.action === 'noted' ? 201 : 200);
      }
      default:
        throw new SessionValidationError('Unknown closeout action');
    }
  } catch (error) { return errorResponse(error); }
};
