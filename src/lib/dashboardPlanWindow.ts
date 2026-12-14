import type { D1Database } from '@cloudflare/workers-types';
import { marked } from 'marked';
import { isGroup, type ProgramDay, type ProgramNode } from './programGroups';
import { loadCurrentAnatomyDemos, resolveCurrentAnatomyDemos } from './currentAnatomyDemo';
import { loadCurrentExerciseMedia, resolveCurrentExerciseMedia } from './currentExerciseMedia';
import { loadExerciseGuideLinks, resolveExerciseGuideLinks } from './exerciseGuideDelivery';
import { loadCompletionMarksForPlan } from './workoutChecks';
import { loadLoggedSetsForPlan } from './loggedSetsStore';
import { loadClientRuns } from './clientRunsStore';
import type { ClientRun } from './clientRuns';
import { resolveClientDashboardTarget } from './clientDashboardData';
import { logEvent } from './logEvent';
import { setsForDays, type LoggedSetRecord } from './loggedSets';
import { addDays, isDateKey, MAX_WINDOW_DAYS, type PlanWindow } from './planWeeks';

// The server side of the dashboard's plan weeks (issue #503): what one window
// holds and how it is loaded. Which weeks to load is `planWeeks.ts`.

/** The plan's days from `from` to `to`, then its first day after `to` (for "next workout"). */
export function planWindow(trainingPlan: readonly ProgramDay[], from: string, to: string): ProgramDay[] {
  const days = trainingPlan.filter((day) => isDateKey(day?.date) && day.date >= from && day.date <= to);
  const next = trainingPlan
    .filter((day) => isDateKey(day?.date) && day.date > to)
    .reduce<ProgramDay | null>((earliest, day) => (!earliest || day.date < earliest.date ? day : earliest), null);
  return next ? [...days, next] : days;
}

/** `planWindow` for each window, each day once. */
export function planWindows(trainingPlan: readonly ProgramDay[], windows: readonly PlanWindow[]): ProgramDay[] {
  const days = new Map<string, ProgramDay>();
  for (const { from, to } of windows) for (const day of planWindow(trainingPlan, from, to)) if (!days.has(day.date)) days.set(day.date, day);
  return [...days.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

export type DashboardDays = {
  plan: ProgramDay[];
  checks: Record<string, string[]>;
  loggedSets: LoggedSetRecord[];
  runs: ClientRun[];
  /** A Completion Mark or Logged Set lookup failed, so `checks` or `loggedSets` is empty rather than true. */
  progressFailed: boolean;
};

/**
 * Everything the workout view draws for these days: group notes as HTML, the
 * Exercises' current media and Guide Links, the client's Completion Marks and
 * Logged Sets for those days (with each Exercise's "last time" before them),
 * and any Logged Runs in the requested windows. Each lookup that fails is
 * logged and leaves its default, so the workout still renders; `progressFailed`
 * says whether marks or sets did.
 */
export async function loadDashboardDays(
  db: D1Database,
  email: string,
  days: readonly ProgramDay[],
  runWindows?: readonly PlanWindow[],
): Promise<DashboardDays> {
  // Parse group notes as Markdown, at whatever depth they were authored.
  // Deliberately server-side: it is why `marked` is not in the dashboard's client bundle.
  const withNotesHtml = async (node: ProgramNode): Promise<ProgramNode> => {
    if (!isGroup(node)) return node;
    return {
      ...node,
      ...(node.notes ? { notesHtml: await marked.parse(node.notes, { breaks: true }) } : {}),
      children: await Promise.all(node.children.map(withNotesHtml)),
    };
  };
  let plan: ProgramDay[] = await Promise.all(days.map(async (day) => ({
    ...day,
    ...(day.notes?.trim() ? { notesHtml: await marked.parse(day.notes, { breaks: true }) } : {}),
    nodes: await Promise.all((day.nodes || []).map(withNotesHtml)),
  })));

  let progressFailed = false;
  const settle = async <T,>(label: string, fallback: T, load: () => Promise<T>, progress = false) => {
    try { return await load(); }
    catch (error) { console.error(`${label} lookup failed:`, error); progressFailed ||= progress; return fallback; }
  };

  const runBounds = runRangeOf(plan, runWindows);
  const loadRuns = () => (runBounds
    ? settle('Logged Runs', [] as ClientRun[], () => loadClientRuns(db, email, runBounds))
    : Promise.resolve([] as ClientRun[]));

  if (!plan.length) {
    return { plan, checks: {}, loggedSets: [], runs: await loadRuns(), progressFailed: false };
  }

  // Marks are read for the whole date span; only the days shown need them.
  const dates = new Set(plan.map((day) => day.date));
  const authored = plan;
  const [currentMedia, currentAnatomy, guideLinks, checks, loggedSets, runs] = await Promise.all([
    // The saved Prescription snapshot is the readable offline/outage fallback.
    settle('Current exercise media', null, () => loadCurrentExerciseMedia(db, authored)),
    settle('Current anatomy demo', null, () => loadCurrentAnatomyDemos(db, authored)),
    // Guide Links are a live read, never snapshotted (ADR 0041).
    settle('Exercise Guide Link', null, () => loadExerciseGuideLinks(db, authored)),
    // Completion Marks (issue #312): without them the workout still renders, just unticked.
    settle('Completion Marks', {}, async () => Object.fromEntries(Object.entries(await loadCompletionMarksForPlan(db, email, authored)).filter(([date]) => dates.has(date))), true),
    // Logged Sets (issue #330): what the client entered, and each Exercise's "last time" from up to a year back.
    settle('Logged Sets', [] as LoggedSetRecord[], async () => setsForDays(await loadLoggedSetsForPlan(db, email, authored), authored), true),
    loadRuns(),
  ]);
  if (currentMedia) plan = resolveCurrentExerciseMedia(plan, currentMedia);
  if (currentAnatomy) plan = resolveCurrentAnatomyDemos(plan, currentAnatomy);
  if (guideLinks) plan = resolveExerciseGuideLinks(plan, guideLinks);
  return { plan, checks, loggedSets, runs, progressFailed };
}

function runRangeOf(plan: readonly ProgramDay[], windows?: readonly PlanWindow[]): { from: string; to: string } | null {
  const starts: string[] = [];
  const ends: string[] = [];
  for (const window of windows ?? []) {
    if (isDateKey(window.from)) starts.push(window.from);
    if (isDateKey(window.to)) ends.push(window.to);
  }
  for (const day of plan) {
    if (isDateKey(day?.date)) {
      starts.push(day.date);
      ends.push(day.date);
    }
  }
  if (!starts.length || !ends.length) return null;
  starts.sort();
  ends.sort();
  return { from: starts[0], to: ends[ends.length - 1] };
}

const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, { ...init, headers: { ...init.headers, 'Cache-Control': 'private, no-store' } });

/**
 * GET /api/feedback/plan-days?from=YYYY-MM-DD&to=YYYY-MM-DD: the signed-in
 * client's `DashboardDays` for that range (at most `MAX_WINDOW_DAYS` days),
 * with the first workout after it, or a 503 when their marks or sets could not
 * be read. Under `/api/feedback` so the existing Access
 * application covers it. A read, so a dev `?impersonate=` session may use it.
 */
export async function planDaysGet(
  { db, locals, url }: { db: D1Database; locals: { user?: { email?: string } }; url: URL },
): Promise<Response> {
  const email = locals.user?.email?.trim().toLowerCase();
  if (!email) return json({ error: 'Unauthorized' }, { status: 401 });
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (!isDateKey(from) || !isDateKey(to) || from > to || addDays(from, MAX_WINDOW_DAYS - 1) < to) {
    return json({ error: 'Invalid date range' }, { status: 400 });
  }
  try {
    const target = await resolveClientDashboardTarget(db, email);
    if (target.archived || !target.clientData) return json({ error: 'Not found' }, { status: 404 });
    const { plan, checks, loggedSets, runs, progressFailed } = await loadDashboardDays(db, email, planWindow(target.clientData.trainingPlan ?? [], from, to), [{ from, to }]);
    // A week loads once, so it must not load without the client's saved progress: let the dashboard retry.
    if (progressFailed) return json({ error: 'Progress could not be loaded' }, { status: 503 });
    return json({ plan, checks, loggedSets, runs });
  } catch (error) {
    logEvent('plan-days.load-failed', { route: '/api/feedback/plan-days', status: 503 }, error);
    return json({ error: 'Plan could not be loaded' }, { status: 503 });
  }
}
