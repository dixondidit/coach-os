/**
 * Reads everything the Today page shows from local data: coach.db, the private
 * session databases and the cached media catalogue. Every read is guarded so
 * the page still answers on an empty install or a missing session directory;
 * the release health check expects `/` to return 200 within 1.5 s there.
 * The week strip comes from the mirrored published plans and the work each
 * client recorded on them (issue #461): one query lifts this week's days out
 * of every plan, so no whole plan is parsed here and no workout is sent to the
 * page. Unread client messages live in production and are fetched by the page
 * after it renders (TodayInbox), never here.
 */
import { asc, count, desc, eq, max } from 'drizzle-orm';
import { join } from 'node:path';
import { db } from '../db';
import {
  clientActivity, clients, exercises, exerciseWorkState, intakeSubmissions, libraryBaselines,
  libraryChangeFields, libraryDraftExercises, libraryPublicationRecovery, localDrafts,
} from '../db/schema';
import { normalizeClientStatus, type Client } from './clientRecord';
import { resolveFollowUpsDir } from './clientFilesPaths';
import { coachDay } from './dateKeys';
import { formatMiles, formatTotalMiles, type ClientRun } from '../../../../src/lib/clientRuns';
import { readWeekRuns } from './clientRunsLoader';
import { readLastPrescribed, readPublishedWeek, readWeekChecks, readWeekLoggedSets, weekFacts } from './dayLedgerLoader';
import { readQueue, settle } from './followUpTriage';
import { matchesMediaCatalogueView, readCachedMediaCatalogue } from './mediaCatalogueCache';
import { SessionProcessingStore } from './sessionProcessing';
import { getSessionStore } from './sessionRoute';
import {
  addDays, buildQueue, buildWeek, deriveSessionSignals, describeProgramme, draftState, selectNewIntakes, weekStartOf,
  type DayCell, type DayRunSummary, type QueueItem, type SessionSignals, type TodayClient, type TodayIntake,
} from './todayDashboard';

export type LibraryAttentionItem = { label: string; count: number; href: string };

export type TodayDashboard = {
  todayKey: string;
  weekStart: string;
  /** The week's day labels, for the board header. */
  week: DayCell[];
  clients: TodayClient[];
  /** False when the mirror's ticks or logged sets could not be read: the dots then show published workouts only. */
  recordedWorkKnown: boolean;
  /** Every client's mirror row, archived ones included, for the Edit Client dialog and the archived list. */
  records: Client[];
  intakes: TodayIntake[];
  queue: QueueItem[];
  library: { exerciseCount: number; attention: LibraryAttentionItem[] };
};

const NO_SESSIONS: SessionSignals = { toReview: 0, processing: 0, failed: 0 };

let processingStore: SessionProcessingStore | undefined;
function getProcessingStore(): SessionProcessingStore {
  if (!processingStore) processingStore = new SessionProcessingStore(process.env.COACH_OS_SESSION_DATA_DIR || join(process.cwd(), '.session-data'));
  return processingStore;
}

async function attempt<T>(label: string, fallback: T, read: () => Promise<T> | T): Promise<T> {
  try {
    return await read();
  } catch (error) {
    // One line, not a stack: an empty install hits every reader and the release health check tails this log.
    console.error(`Today: ${label} unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return fallback;
  }
}

export async function loadTodayDashboard(now = new Date()): Promise<TodayDashboard> {
  // Today in the coach's configured time zone, not necessarily the server host's (#374).
  const todayKey = coachDay(now);
  const weekStart = weekStartOf(todayKey);
  const nowMs = now.getTime();

  const weekEnd = addDays(weekStart, 6);
  const [records, published, lastPrescribed, checks, logged, weekRuns, drafts, intakeRows, visits] = await Promise.all([
    attempt('clients', [], async (): Promise<Client[]> => (await db.select().from(clients).orderBy(asc(clients.displayOrder), asc(clients.name)))
      .map((row) => ({ ...row, status: normalizeClientStatus(row.status) }))),
    attempt('this week', [], () => readPublishedWeek(weekStart, weekEnd)),
    attempt('last prescribed', [], () => readLastPrescribed()),
    attempt('ticks', null, () => readWeekChecks(weekStart, weekEnd)),
    attempt('logged sets', null, () => readWeekLoggedSets(weekStart, weekEnd)),
    attempt('logged runs', [] as ClientRun[], () => readWeekRuns(weekStart, weekEnd)),
    attempt('drafts', [], () => db.select().from(localDrafts)),
    attempt('intakes', [], () => db.select().from(intakeSubmissions).orderBy(desc(intakeSubmissions.createdAt)).limit(20)),
    attempt('dashboard visits', null, () => db.select({ email: clientActivity.clientEmail, at: max(clientActivity.createdAt) })
      .from(clientActivity).groupBy(clientActivity.clientEmail).all()),
  ]);

  const lastVisit = new Map(visits?.map(row => [row.email.toLowerCase(), row.at]));
  const todayClients: TodayClient[] = records.filter((row) => row.status !== 'archived').map((row) => {
    const email = row.email.toLowerCase();
    const days = published.filter((entry) => entry.email === email).map((entry) => entry.day);
    const facts = weekFacts(weekStart, weekEnd, days, (checks ?? []).filter((entry) => entry.clientEmail === email), (logged ?? []).filter((entry) => entry.clientEmail === email));
    const runsByDate = summarizeRunsByDate(weekRuns.filter((entry) => entry.clientEmail === email));
    const last = lastPrescribed.find((entry) => entry.email === email)?.last ?? null;
    const draft = draftState(drafts.find((entry) => entry.clientEmail === row.email));
    let sessions = NO_SESSIONS;
    try {
      sessions = deriveSessionSignals(getSessionStore().listSummaries(row.email), getProcessingStore().list(row.email));
    } catch (error) {
      console.error(`Today: sessions unavailable for ${row.email}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {
      email: row.email,
      name: row.name,
      lastVisitAt: visits ? lastVisit.get(email) ?? null : undefined,
      status: row.status === 'paused' ? 'paused' : 'active',
      week: buildWeek(todayKey, facts, new Set(draft?.dates ?? []), todayKey, runsByDate),
      programme: describeProgramme(todayKey, last),
      draft,
      sessions,
    };
  });

  const intakes = selectNewIntakes(intakeRows, new Set(records.map((client) => client.email.toLowerCase())));

  const [exerciseCount, refilm, staged, draftExercises, recovery, unresolved, media] = await Promise.all([
    attempt('exercise count', 0, async () => (await db.select({ value: count() }).from(exercises))[0]?.value ?? 0),
    attempt('refilming', 0, async () => (await db.select({ value: count() }).from(exerciseWorkState).where(eq(exerciseWorkState.status, 'needs-refilming')))[0]?.value ?? 0),
    attempt('staged changes', 0, async () => (await db.select({ value: count() }).from(libraryChangeFields))[0]?.value ?? 0),
    attempt('draft exercises', 0, async () => (await db.select({ value: count() }).from(libraryDraftExercises))[0]?.value ?? 0),
    attempt('publication recovery', 0, async () => (await db.select({ value: count() }).from(libraryPublicationRecovery))[0]?.value ?? 0),
    attempt('unresolved prescriptions', 0, async () => {
      const [baseline] = await db.select({ snapshotJson: libraryBaselines.snapshotJson }).from(libraryBaselines).orderBy(desc(libraryBaselines.pulledAt)).limit(1);
      if (!baseline) return 0;
      const list = (JSON.parse(baseline.snapshotJson) as { unresolvedPrescriptions?: unknown }).unresolvedPrescriptions;
      return Array.isArray(list) ? list.filter((item) => !(item as { historicalOnly?: boolean })?.historicalOnly).length : 0;
    }),
    attempt('media catalogue', { needsReview: 0, metadataReview: 0 }, async () => {
      const cached = await readCachedMediaCatalogue();
      if (!cached) return { needsReview: 0, metadataReview: 0 };
      return {
        needsReview: cached.assets.filter((asset) => matchesMediaCatalogueView(asset, 'needs-review')).length,
        metadataReview: cached.assets.filter((asset) => matchesMediaCatalogueView(asset, 'metadata-review')).length,
      };
    }),
  ]);

  const attention: LibraryAttentionItem[] = [
    { label: 'publication to recover', count: recovery, href: '/library' },
    { label: 'unresolved prescriptions', count: unresolved, href: '/library?issue=unresolved-prescription' },
    { label: 'need refilming', count: refilm, href: '/library?refilm=1' },
    { label: 'staged library changes', count: staged, href: '/library' },
    { label: 'draft exercises', count: draftExercises, href: '/library' },
    { label: 'media findings to review', count: media.needsReview, href: '/media?view=needs-review' },
    { label: 'clips missing metadata', count: media.metadataReview, href: '/media?view=metadata-review' },
  ].filter((item) => item.count > 0);

  // Open follow-ups to triage (issue #431), counted as the page would show them after silence settles; reading here writes nothing.
  const followUps = await attempt('follow-ups', [], () => settle(readQueue(resolveFollowUpsDir(process.env, process.cwd())), todayKey).queue.items.filter(item => item.state === 'open'));

  const replies = await attempt('unsent replies', [], () => getSessionStore().replyDrafts.list());

  return {
    todayKey,
    weekStart,
    week: buildWeek(todayKey),
    clients: todayClients,
    recordedWorkKnown: checks !== null && logged !== null,
    records,
    intakes,
    queue: buildQueue(todayClients, intakes, nowMs, followUps, todayKey, replies),
    library: { exerciseCount, attention },
  };
}

export function summarizeRunsByDate(runs: readonly ClientRun[]): Map<string, DayRunSummary> {
  const grouped = new Map<string, ClientRun[]>();
  for (const run of runs) {
    const list = grouped.get(run.runDate);
    if (list) list.push(run);
    else grouped.set(run.runDate, [run]);
  }
  const summary = new Map<string, DayRunSummary>();
  for (const [date, list] of grouped) {
    const label = list.length === 1
      ? `${formatMiles(list[0].distanceMeters)} run`
      : `${list.length} runs, ${formatTotalMiles(list)}`;
    summary.set(date, { count: list.length, label });
  }
  return summary;
}
