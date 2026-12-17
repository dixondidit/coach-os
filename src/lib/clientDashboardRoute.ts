import { coachInbox, unreadCoachMessageCount } from './clientCommunication';
import type { D1Database } from '@cloudflare/workers-types';
import { logEvent } from './logEvent';
import { communicationErrorResponse, communicationGet } from './communicationRoute';
import { ClientMediaNotFound, ClientMediaUnavailable, signClientVisibleImage, signClientVisibleStream, signClientVisibleStreamThumbnail } from './clientMediaDelivery';
import { loadClientActivity, loadClientLibrary, loadClientResources, loadClientWorkout, resolveClientDashboardTarget } from './clientDashboardData';
import { loadCurrentAnatomyDemos, resolveCurrentAnatomyDemos } from './currentAnatomyDemo';
import { loadCurrentExerciseMedia, resolveCurrentExerciseMedia } from './currentExerciseMedia';
import { isLibraryServiceIdentity, type AccessIdentity } from './libraryServiceAuth';
import { latestCoachNote, sessionPublicationClientGet } from './sessionPublicationRoute';
import type { CloudflareStreamManagementAdapter } from './cloudflareStreamManagement';
import { clientVideoErrorResponse, loadAttachedVideosForRange, signClientVideoPlayback } from './clientMessageVideos';
import type { AttachedWorkoutVideo } from './clientVideoViews';
import { coachAttachmentErrorResponse, signCoachImagesDelivery } from './coachReplyAttachments';
import { loadCompletionMarks, loadCompletionMarksForPlan } from './workoutChecks';
import { loadLoggedSets, loadLoggedSetsForPlan } from './loggedSetsStore';
import { loadClientRuns } from './clientRunsStore';
import type { ClientRun } from './clientRuns';
import { addDays, isDateKey } from './planWeeks';
import type { LoggedSetRecord } from './loggedSets';
import type { ProgramDay } from './programGroups';
import { roundsWrittenOut } from './clientRoundsWrittenOut';
import { autoRestTimer } from './clientAutoRestTimer';
import { isExerciseKey, loadClientExerciseProgress, loadClientProgress } from './clientProgressData';

const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, {
  ...init,
  headers: { ...init.headers, 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow' },
});

// The only route that serves these handlers, for log fields.
const ROUTE = '/api/admin/client-dashboard';

export type ClientDashboardRouteOptions = {
  db: D1Database;
  identity?: AccessIdentity;
  serviceSub?: string;
  url: URL;
  signingKey?: string;
  mediaEnabled?: boolean;
  /** The zone whose image transformation produces a row's still. */
  stillTransformOrigin?: string;
  streamAdapter?: CloudflareStreamManagementAdapter;
  defaultTimeZone?: string;
  now?: Date;
};

/**
 * Whether each optional lookup behind `resource=workout` answered (issue #458).
 * A failed lookup still sends its empty fallback (`{}`, `[]`, `false`), so a
 * reader must check this before treating an empty value as "nothing recorded".
 */
export type ClientWorkoutAvailability = Record<'checks' | 'loggedSets' | 'roundsWrittenOut' | 'autoRestTimer' | 'runs', 'ok' | 'unavailable'>;

/** The widest `from`..`to` one `resource=week-ledger` read may ask for: a month, though the Cockpit asks for a week. */
export const WEEK_LEDGER_MAX_DAYS = 31;

/** Runs one optional workout lookup. A failure is logged and answers the fallback, marked unavailable. */
async function lookup<T>(name: string, fallback: T, load: () => Promise<T>): Promise<{ value: T; availability: 'ok' | 'unavailable' }> {
  try { return { value: await load(), availability: 'ok' }; }
  catch (error) {
    logEvent('client-dashboard.lookup-failed', { route: ROUTE, lookup: name }, error);
    return { value: fallback, availability: 'unavailable' };
  }
}

export async function clientDashboardGet(options: ClientDashboardRouteOptions): Promise<Response> {
  if (!isLibraryServiceIdentity(options.identity, options.serviceSub)) return json({ error: 'Unauthorized' }, { status: 401 });
  const requestedEmail = options.url.searchParams.get('email')?.trim().toLowerCase();
  if (!requestedEmail || requestedEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(requestedEmail)) return json({ error: 'Invalid client email' }, { status: 400 });
  const resource = options.url.searchParams.get('resource') || '';
  const range = resource === 'week-ledger' ? weekLedgerRange(options.url) : null;
  if (resource === 'week-ledger' && !range) return json({ error: 'Invalid date range' }, { status: 400 });
  const exerciseKey = resource === 'feedback/progress-exercise' ? options.url.searchParams.get('exercise') : null;
  if (resource === 'feedback/progress-exercise' && !isExerciseKey(exerciseKey)) return json({ error: 'Invalid exercise' }, { status: 400 });
  try {
    const target = await resolveClientDashboardTarget(options.db, requestedEmail);
    if (!target.exists) return json({ error: 'Client not found' }, { status: 404 });
    const email = target.email.trim();
    if (resource === 'workout') {
      const workout = await loadClientWorkout(options.db, target, email);
      // The client's saved Completion Marks (issue #312), so the preview shows their ticks.
      const checks = await lookup<Record<string, string[]>>('completion-marks', {}, () => loadCompletionMarksForPlan(options.db, email, workout.plan));
      // And their Logged Sets (issue #330), with the lookback the dashboard uses for "last time".
      const loggedSets = await lookup<LoggedSetRecord[]>('logged-sets', [], () => loadLoggedSetsForPlan(options.db, email, workout.plan));
      // And how they read supersets and circuits (issue #419), so the coach sees what the client sees.
      const writtenOut = await lookup('rounds-written-out', false, () => roundsWrittenOut(options.db, email));
      // And whether finishing a round auto-starts the rest timer (issue #485).
      const autoRest = await lookup('auto-rest-timer', false, () => autoRestTimer(options.db, email));
      // And their Logged Runs (issue #570), shown on the workout calendar.
      const runs = await lookup<ClientRun[]>('logged-runs', [], () => loadClientRuns(options.db, email));
      const availability: ClientWorkoutAvailability = { checks: checks.availability, loggedSets: loggedSets.availability, roundsWrittenOut: writtenOut.availability, autoRestTimer: autoRest.availability, runs: runs.availability };
      const coachNote = workout.available && !target.paused
        ? (await lookup('coach-note', null, () => latestCoachNote(options.db, email))).value
        : null;
      return json({ clientEmail: email, ...workout, paused: target.paused, coachNote, checks: checks.value, loggedSets: loggedSets.value, runs: runs.value, roundsWrittenOut: writtenOut.value, autoRestTimer: autoRest.value, availability });
    }
    if (range) return json({ clientEmail: email, ...(await loadWeekLedger(options.db, email, target.clientData?.trainingPlan ?? [], range)) });
    if (resource === 'library') return json({ clientEmail: email, ...(await loadClientLibrary(options.db, email)) });
    if (resource === 'resources') return json({ clientEmail: email, ...(await loadClientResources(options.db, email)) });
    // What the client's Progress tab shows (issue #466), read without recording a visit. An archived client has none, as on their own page.
    if (resource === 'progress') return json({ clientEmail: email, summary: target.archived ? null : await loadClientProgress(options.db, email, target.clientData?.trainingPlan ?? [], options.now, options.defaultTimeZone) });
    // One exercise's days when the coach opens it in that tab (#524 L9), at the path the client's own fetch takes.
    if (exerciseKey) {
      const exercise = target.archived ? null : await loadClientExerciseProgress(options.db, email, target.clientData?.trainingPlan ?? [], exerciseKey, options.now, options.defaultTimeZone);
      return exercise ? json({ clientEmail: email, exercise }) : json({ error: 'Exercise not found' }, { status: 404 });
    }
    if (resource === 'activity' && options.url.searchParams.get('summary') === 'inbox') {
      return json({ clientEmail: email, threads: await coachInbox(options.db, email) });
    }
    if (resource === 'activity' && options.url.searchParams.get('summary') === '1') {
      const [visit, unread] = await Promise.all([
        options.db.prepare('SELECT max(created_at) AS latest FROM client_activity WHERE lower(client_email) = lower(?)')
          .bind(email).first<{ latest: number | null }>(),
        lookup<number | null>('unread-messages', null, () => unreadCoachMessageCount(options.db, email)),
      ]);
      return json({ clientEmail: email, latestVisitAt: visit?.latest ?? null, visits: [], unread: unread.value });
    }
    if (resource === 'activity') return json({ clientEmail: email, ...(await loadClientActivity(options.db, email)) });
    if (resource === 'communication') {
      try {
        const result = await communicationGet(options.db, email, 'client', options.url, { readOnly: true });
        return json({ clientEmail: email, ...result });
      } catch (error) { return copyResponse(communicationErrorResponse(error)); }
    }
    if (resource === 'session-recaps') {
      const response = await sessionPublicationClientGet({ db: options.db, identity: { email } });
      if (!response.ok) return copyResponse(response);
      return json({ clientEmail: email, ...(await response.json() as object) });
    }
    const video = /^communication\/videos\/([^/]+)\/playback$/.exec(resource);
    if (video) {
      // The preview plays a client's message video as that client would (ADR 0042).
      if (!options.streamAdapter) return json({ error: 'Video playback is not configured' }, { status: 503 });
      try { return json(await signClientVideoPlayback({ db: options.db, stream: options.streamAdapter, email, messageId: decodePart(video[1]) })); }
      catch (error) { return copyResponse(clientVideoErrorResponse(error)); }
    }
    const images = /^communication\/images\/([^/]+)\/delivery$/.exec(resource);
    if (images) {
      // The preview shows the images the coach attached to a reply as that client would (ADR 0043).
      try { return json(await signCoachImagesDelivery({ db: options.db, email, messageId: decodePart(images[1]), signingKey: options.signingKey, stillTransformOrigin: options.stillTransformOrigin })); }
      catch (error) { return copyResponse(coachAttachmentErrorResponse(error)); }
    }
    const media = /^media\/(delivery|playback|thumbnail)\/(.+)$/.exec(resource);
    if (media) return deliverClientMedia(options, email, media[1], decodePart(media[2]));
    return json({ error: 'Unsupported dashboard resource' }, { status: 400 });
  } catch (error) {
    logEvent('client-dashboard.failed', { route: ROUTE, status: 500, resource: options.url.searchParams.get('resource') }, error);
    return json({ error: 'Client dashboard data could not be loaded' }, { status: 500 });
  }
}

function weekLedgerRange(url: URL) {
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (!isDateKey(from) || !isDateKey(to) || from > to || addDays(from, WEEK_LEDGER_MAX_DAYS - 1) < to) return null;
  return { from, to };
}

/**
 * `resource=week-ledger` (issue #521): the Client Cockpit's live read of one
 * client's `from`..`to` dates. The published days in that range, and the
 * Completion Marks and Logged Sets recorded on those dates whether or not the
 * plan still has a day there, so a workout removed after the client did it
 * still shows its work. Each lookup reports its availability as `workout` does.
 * The plan is the raw stored plan: the ledger needs no media, notes HTML or
 * Guide Links. An archived client has no plan, only their recorded work.
 */
async function loadWeekLedger(db: D1Database, email: string, trainingPlan: ProgramDay[], { from, to }: { from: string; to: string }) {
  const rawPlan = trainingPlan.filter((day) => isDateKey(day?.date) && day.date >= from && day.date <= to);
  const [checks, loggedSets, writtenOut, runs, videos, currentMedia, currentAnatomy] = await Promise.all([
    lookup<Record<string, string[]>>('completion-marks', {}, () => loadCompletionMarks(db, email, from, to)),
    lookup<LoggedSetRecord[]>('logged-sets', [], () => loadLoggedSets(db, email, from, to)),
    lookup('rounds-written-out', false, () => roundsWrittenOut(db, email)),
    lookup<ClientRun[]>('logged-runs', [], () => loadClientRuns(db, email, { from, to })),
    lookup<AttachedWorkoutVideo[]>('videos', [], () => loadAttachedVideosForRange(db, email, from, to)),
    loadCurrentExerciseMedia(db, rawPlan).catch(() => null),
    loadCurrentAnatomyDemos(db, rawPlan).catch(() => null),
  ]);
  let plan = rawPlan;
  if (currentMedia) plan = resolveCurrentExerciseMedia(plan, currentMedia);
  if (currentAnatomy) plan = resolveCurrentAnatomyDemos(plan, currentAnatomy);
  const availability = { checks: checks.availability, loggedSets: loggedSets.availability, roundsWrittenOut: writtenOut.availability, runs: runs.availability, videos: videos.availability };
  return { from, to, plan, checks: checks.value, loggedSets: loggedSets.value, runs: runs.value, videos: videos.value, roundsWrittenOut: writtenOut.value, availability };
}

async function deliverClientMedia(options: ClientDashboardRouteOptions, email: string, kind: string, stableId: string) {
  if (!/^media-asset:/.test(stableId)) return json({ error: 'Media not found' }, { status: 404 });
  const poster = options.url.searchParams.get('posterTimeSeconds');
  const time = options.url.searchParams.get('timeSeconds');
  const variant = options.url.searchParams.get('variant');
  const autoplay = options.url.searchParams.get('autoplay');
  try {
    let delivery: unknown;
    if (kind === 'delivery') {
      if (variant !== null && variant !== 'full' && variant !== 'still') throw new ClientMediaNotFound();
      delivery = await signClientVisibleImage({ db: options.db, clientEmail: email, mediaAssetStableId: stableId, signingKey: options.signingKey, enabled: options.mediaEnabled, variant: variant === 'still' ? 'still' : 'full', stillTransformOrigin: options.stillTransformOrigin });
    } else if (!options.streamAdapter) {
      throw new ClientMediaUnavailable();
    } else if (kind === 'playback') {
      const posterTimeSeconds = poster === null || poster === '' ? null : Number(poster);
      if (posterTimeSeconds !== null && (!Number.isFinite(posterTimeSeconds) || posterTimeSeconds < 0)) throw new ClientMediaNotFound();
      delivery = await signClientVisibleStream({ db: options.db, clientEmail: email, mediaAssetStableId: stableId, adapter: options.streamAdapter, enabled: options.mediaEnabled, posterTimeSeconds, autoplay: autoplay === '1' || autoplay === 'true' });
    } else {
      const timeSeconds = Number(time);
      if (!Number.isFinite(timeSeconds) || timeSeconds < 0) throw new ClientMediaNotFound();
      delivery = await signClientVisibleStreamThumbnail({ db: options.db, clientEmail: email, mediaAssetStableId: stableId, adapter: options.streamAdapter, enabled: options.mediaEnabled, timeSeconds });
    }
    return json({ delivery });
  } catch (error) {
    if (error instanceof ClientMediaNotFound) return json({ error: 'Media not found' }, { status: 404 });
    if (error instanceof ClientMediaUnavailable) return json({ error: 'Media temporarily unavailable', retryable: true }, { status: 503 });
    logEvent('client-dashboard.media-failed', { route: ROUTE, status: 503, kind, stableId }, error);
    return json({ error: 'Media temporarily unavailable', retryable: true }, { status: 503 });
  }
}

function decodePart(value: string) { try { return decodeURIComponent(value); } catch { return ''; } }
async function copyResponse(response: Response) {
  let body: unknown;
  try { body = await response.json(); } catch { body = { error: 'Dashboard data could not load' }; }
  return json(body, { status: response.status });
}
