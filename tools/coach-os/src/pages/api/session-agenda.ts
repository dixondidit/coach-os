export const prerender = false;

import type { APIRoute } from 'astro';
import { sessionClientDisplayName } from '../../lib/sessionClientRegistry';
import { resolveFollowUpsDir } from '../../lib/clientFilesPaths';
import { laterDeps, reopenUnticked, resolveTicked } from '../../lib/messageLater';
import { mergeLinkedCloseout } from '../../lib/sessionCloseout';
import { SessionConflictError, SessionNotFoundError, SessionValidationError, validateClientEmail } from '../../lib/sessionReview';
import { assertSessionWriteOrigin, getSessionStore, readSessionJson, sessionErrorResponse, sessionResponse } from '../../lib/sessionRoute';

/**
 * Session Agendas and live notes (issue #460), for the Cockpit and prep workflows.
 * Every call names the client by `email`, and an agenda
 * under another client's email is not found.
 *
 *   GET ?email=              active agendas, then recently closed ones
 *   GET ?email=&date=        the active agenda on that date, or null
 *   GET ?email=&on=          every agenda on that date, whatever its status
 *   GET ?email=&sessionId=   the agenda linked to that recording session, or null
 *   GET ?email=&id=          one agenda
 */
export const GET: APIRoute = ({ request }) => {
  try {
    const params = new URL(request.url).searchParams;
    const email = validateClientEmail(params.get('email'));
    const agendas = getSessionStore().agendas;
    // A parameter that is present but empty is refused, not read as a list request.
    const id = params.get('id');
    if (id !== null) {
      const agenda = agendas.get(email, id);
      if (!agenda) throw new SessionNotFoundError('Agenda not found');
      return sessionResponse({ agenda });
    }
    const sessionId = params.get('sessionId');
    if (sessionId !== null) return sessionResponse({ agenda: agendas.forSession(email, sessionId) });
    const date = params.get('date');
    if (date !== null) return sessionResponse({ agenda: agendas.activeOn(email, date) });
    const on = params.get('on');
    if (on !== null) return sessionResponse({ agendas: agendas.onDate(email, on) });
    return sessionResponse({ agendas: agendas.list(email) });
  } catch (error) { return sessionErrorResponse(error); }
};

/**
 * Writes need the Coach OS origin in `Origin` (`COACH_OS_PUBLIC_ORIGIN`, or the
 * request's own origin in local dev), which the Mac skills send explicitly.
 *
 *   { action: 'create', email, agendaId, scheduledDate, items, exercises?, liveNote? }
 *     201 with the new agenda, or 200 with the stored one when `agendaId`
 *     already exists; a replay changes nothing.
 *   { action: 'update', email, agendaId, revision, items?, exercises?, liveNote?, scheduledDate?, status? }
 *   { action: 'link', email, agendaId, revision, sessionId }   (`null` unlinks)
 *     409 when `revision` is stale.
 */
export const POST: APIRoute = async ({ request }) => {
  try {
    assertSessionWriteOrigin(request);
    const body = await readSessionJson(request);
    const email = validateClientEmail(body.email);
    const agendas = getSessionStore().agendas;
    const agendaId = body.agendaId as string;
    const revision = body.revision as number;
    switch (body.action) {
      case 'create': {
        const result = agendas.create(email, { agendaId, scheduledDate: body.scheduledDate, items: body.items, exercises: body.exercises, liveNote: body.liveNote });
        return sessionResponse(result, result.created ? 201 : 200);
      }
      case 'update': {
        const before = agendas.get(email, agendaId);
        // A write from a stale copy is refused below. The ticks it leaves out are not the coach unticking them.
        try { if (before?.revision === revision) await reopenUnticked(laterDeps(), email, before, body.items); } catch (error) {
          console.error(`message not reopened: ${error instanceof Error ? error.message : String(error)}`);
          return sessionResponse({ error: 'Could not reopen the message, so nothing was saved. Coach OS will try again.' }, 502);
        }
        const agenda = agendas.update(email, agendaId, revision, { items: body.items, exercises: body.exercises, liveNote: body.liveNote, scheduledDate: body.scheduledDate, status: body.status });
        await resolveTicked(laterDeps(), email, before, agenda);
        return sessionResponse({ agenda });
      }
      case 'link': {
        if (body.sessionId === undefined) throw new SessionValidationError('sessionId is required; null unlinks');
        // Closeout's picker links only an agenda on the session's own saved day.
        if (body.sameDay === true && typeof body.sessionId === 'string') {
          const session = getSessionStore().get(email, body.sessionId);
          const target = agendas.get(email, agendaId);
          if (session && target && session.date !== target.scheduledDate) throw new SessionConflictError('The session is no longer on this agenda\'s day; reload and pick again');
        }
        const agenda = agendas.linkSession(email, agendaId, revision, body.sessionId as string | null);
        // One closeout now: a promise both sides found is kept once (issue #465).
        // The link is saved already; a merge that fails here runs again on the closeout's next read.
        if (agenda.linkedSessionId) {
          try {
            mergeLinkedCloseout({ sessions: getSessionStore(), triageDir: resolveFollowUpsDir(process.env, process.cwd()), clientName: sessionClientDisplayName },
              email, { agendaId: agenda.agendaId, sessionId: agenda.linkedSessionId });
          } catch (error) {
            console.error(`closeout merge after link failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        return sessionResponse({ agenda });
      }
      default:
        throw new SessionValidationError('Unknown agenda action');
    }
  } catch (error) { return sessionErrorResponse(error); }
};
