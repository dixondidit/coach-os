export const prerender = false;

import type { APIRoute } from 'astro';
import { deniesPain, inTheirWords, painIn, type BriefFacts, type BriefSource, type SuggestedExercise } from '../../../../../../../../src/lib/videoBriefs';
import { formatVideoSetLabel } from '../../../../../../../../src/lib/clientVideoViews';
import { clientVideoEmail, isClientVideoMessageId } from '../../../../../lib/clientVideoArchive';
import { LibraryApiError } from '../../../../../lib/libraryApi';
import { archivedSeconds, briefSource, requireInside } from '../../../../../lib/reviewVideos';
import { SessionValidationError } from '../../../../../lib/sessionReview';
import { assertSessionWriteOrigin, getSessionStore, readSessionJson, sessionErrorResponse, sessionResponse } from '../../../../../lib/sessionRoute';
import { parseBrief, type BriefInput } from '../../../../../lib/videoBriefStore';

/**
 * The private review brief of one client video (issue #85). It stays on this
 * machine. GET answers what the coach's page shows beside it, looked up now:
 * `{ exercise, previous }`. With `?for=agent` it answers everything a brief is
 * written from. POST takes:
 *
 *   { action: 'write', streamUid, brief, dryRun? }   an agent's, on the footage it read; replaces its last one
 *   { action: 'dismiss', streamUid, lines }   the coach's, on that footage; a line's name, or `all`
 *
 * An agent's two requests are refused unless this coach has turned briefs on.
 * The Worker is asked once more after a brief is stored, so none is kept for a
 * client erased in the meantime, and pain must be quoted from what the client
 * wrote.
 */
function target({ params, url }: Parameters<APIRoute>[0]) {
  const { messageId } = params;
  const email = clientVideoEmail(url.searchParams.get('email'));
  if (!isClientVideoMessageId(messageId) || !email) throw new SessionValidationError('Invalid video request');
  return { email, messageId };
}

function requireOptIn() {
  if (process.env.COACH_OS_REVIEW_BRIEFS === 'true') return;
  const error = new SessionValidationError('Review briefs are off for this coach. "Review briefs" in tools/coach-os/README.md says what they share and how the coach turns them on.');
  error.status = 403;
  throw error;
}

const failed = (error: unknown) => error instanceof LibraryApiError ? sessionResponse({ error: error.message }, error.status) : sessionErrorResponse(error);

/** Checks a suggestion against the client's own workouts, and names what it is. */
function suggestion(given: BriefInput['exercise'], { exercise, workouts }: BriefSource): SuggestedExercise | null {
  if (!given) return null;
  if (exercise) throw new SessionValidationError(`This video is already about ${exercise.name}. Leave the exercise out`);
  if (given.mode === 'exercise') return given;
  const workout = workouts.find(({ date }) => date === given.workoutDate);
  const planned = workout?.exercises.find(({ occurrenceId }) => occurrenceId === given.occurrenceId);
  if (!workout || !planned) throw new SessionValidationError('Suggest an exercise from `workouts`, by its date and occurrenceId');
  if (given.round === null && given.side !== null) throw new SessionValidationError('A side needs its set');
  if (given.round !== null && !planned.sets.some(({ round, side }) => round === given.round && side === (given.side ?? ''))) {
    throw new SessionValidationError(`${planned.name} has no ${formatVideoSetLabel(given.round, given.side) ?? 'such set'} that day`);
  }
  return { ...given, name: planned.name, workoutTitle: workout.title, side: given.round === null ? null : given.side ?? '' };
}

/** The client's whole sentences behind each quote, with any about pain in the video's own note. What they sent with another video is about that one. */
function pain(quotes: string[], { messageId, thread }: BriefSource): string[] {
  const words = thread.filter(({ sameTurn, sender, hasVideo, messageId: id }) => sameTurn && sender === 'client' && (id === messageId || !hasVideo));
  const quoted = quotes.map(quote => {
    const found = words.flatMap(({ body }) => inTheirWords(body, quote) ?? []);
    const hurts = found.find(sentence => !deniesPain(sentence));
    if (hurts) return hurts;
    throw new SessionValidationError(found.length ? `The client says there is no pain there: "${found[0]}"` : 'Quote pain in the client\'s own words, exactly as they wrote them with this video');
  });
  const noted = painIn(words.find(message => message.messageId === messageId)?.body ?? '');
  return [...new Set([...quoted, ...noted.filter(sentence => !quoted.some(quote => quote.includes(sentence)))])];
}

export const GET: APIRoute = async (context) => {
  try {
    const { email, messageId } = target(context);
    const agent = context.url.searchParams.get('for') === 'agent';
    if (agent) requireOptIn();
    const source = await briefSource(email, messageId);
    if (agent) return sessionResponse({ ...source });
    const { exercise, previous } = source;
    const facts: BriefFacts = { exercise, previous: previous && { ...previous, marks: getSessionStore().videoMarks.get(email, previous.messageId) } };
    return sessionResponse({ ...facts });
  } catch (error) { return failed(error); }
};

export const POST: APIRoute = async (context) => {
  try {
    assertSessionWriteOrigin(context.request);
    const { email, messageId } = target(context);
    const body = await readSessionJson(context.request);
    const { videoBriefs } = getSessionStore();
    switch (body.action) {
      case 'write': {
        requireOptIn();
        const given = parseBrief(body.brief);
        const times = [...given.repsMs, ...given.checks.map(({ timeMs }) => timeMs)];
        const archived = times.length ? await archivedSeconds(email, messageId) : null;
        const source = await briefSource(email, messageId);
        if (body.streamUid !== source.streamUid) throw new SessionValidationError('This video is not the footage the brief was written from. Run facts again');
        requireInside(times, archived ?? source.durationSeconds);
        const dryRun = body.dryRun === true;
        const stored = videoBriefs.write(email, messageId, source.streamUid, {
          question: given.question,
          pain: pain(given.pain, source),
          exercise: suggestion(given.exercise, source),
          repsMs: [...given.repsMs].sort((a, b) => a - b),
          checks: [...given.checks].sort((a, b) => a.timeMs - b.timeMs),
        }, { dryRun });
        // Erasing clears the Worker first and this machine after, so a client erased while this ran is gone from the Worker by now. Unless it says they are there, nothing is kept.
        if (!dryRun) {
          try { await briefSource(email, messageId); }
          catch (error) { videoBriefs.remove(email, messageId); throw error; }
        }
        return sessionResponse(stored);
      }
      case 'dismiss': return sessionResponse({ brief: videoBriefs.dismiss(email, messageId, body.streamUid, body.lines) });
      default: throw new SessionValidationError('Unknown brief action');
    }
  } catch (error) { return failed(error); }
};
