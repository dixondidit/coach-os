/**
 * Today — the Coach OS landing page.
 *
 * Pure derivations for the page: what each day of a client's week holds (a
 * published workout, how much of it the client recorded, an unpublished
 * draft), how far ahead each client is programmed, what the local draft and
 * session review state means, and what is waiting on the coach. Nothing here
 * touches a database or the network, so it is testable with plain values and
 * the page stays fast on an empty install.
 */
import { coachDay, coachTimeZone } from './dateKeys';

/**
 * What a day's dot says: nothing published, published with nothing recorded,
 * partly recorded, or every set recorded. Never a judgment on a past day.
 */
export type DayState = 'rest' | 'prescribed' | 'some' | 'recorded';

export const DAY_STATE_LABEL: Record<DayState, string> = {
  rest: 'rest',
  prescribed: 'workout',
  some: 'some sets recorded',
  recorded: 'recorded',
};

/** What a week strip needs to know about one date; `dayLedger.ts` derives it. */
export type DayFacts = {
  state: DayState;
  title: string;
  /** Recorded work sits on an exercise the published day no longer has. */
  planChanged: boolean;
};

export type DayCell = {
  /** YYYY-MM-DD in the server's local calendar. */
  date: string;
  weekday: string;
  dayNumber: number;
  /** A published workout sits on this day, whatever was recorded on it. */
  prescribed: boolean;
  /** Rest, a published workout, or how much of it the client recorded. Never a judgment on a past day. */
  state: DayState;
  /** The published day's title, empty when it has none. */
  title: string;
  /** Recorded work sits on an exercise the published day no longer has. */
  planChanged: boolean;
  /** A local draft has a workout here that is not published. */
  draft: boolean;
  /** Outside runs logged on this date (#570), if any. */
  runCount?: number;
  /** Short run wording for the dot label ("4.2 mi run" or "2 runs, 8.4 mi"). */
  runLabel?: string;
  isToday: boolean;
  isPast: boolean;
};

export type ProgrammeState =
  | { kind: 'ahead'; through: string }
  | { kind: 'ends-today' }
  | { kind: 'stale'; last: string | null };

export type DraftState = {
  weekStart: string;
  savedAt: number | null;
  sessionCount: number;
  /** The dates the draft has a workout with something in it. */
  dates: string[];
};

export type SessionSignals = { tasks?: { id: string; label: string; failed: boolean }[]; toReview: number; processing: number; failed: number };

/** Today at this hash opens the Add Client dialog (ClientEditButton); the new-intake queue item links here. */
export const ADD_CLIENT_HASH = '#add-client';

export type TodayClient = {
  email: string;
  name: string;
  status: 'active' | 'paused';
  lastVisitAt?: number | null;
  week: DayCell[];
  programme: ProgrammeState;
  draft: DraftState | null;
  sessions: SessionSignals;
};

export type TodayIntake = { id: number; name: string; email: string; createdAt: number | null; goal: string | null };

export type QueueKind = 'plan-ending' | 'feedback-unread' | 'video-review' | 'session-failed' | 'session-review' | 'follow-ups' | 'reply-draft' | 'draft-unpublished' | 'plan-stale' | 'intake-new';

/** A reply the coach or an agent has started and not sent (issue #79). */
export type UnsentReply = { clientEmail: string; key: string; conversationId: string | null; title: string; writtenBy: 'coach' | 'agent'; updatedAt: number };

/** One line in "Waiting on you": who it concerns, what to do, where to do it. */
export type QueueItem = { kind: QueueKind; who: string; what: string; href: string };

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export function localDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export function parseDateKey(key: string): Date {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(year!, (month ?? 1) - 1, day ?? 1);
}

export function addDays(key: string, days: number): string {
  const date = parseDateKey(key);
  date.setDate(date.getDate() + days);
  return localDateKey(date);
}

/** The Monday on or before the given day; the Plan Builder edits Monday-to-Sunday weeks. */
export function weekStartOf(key: string): string {
  const offset = (parseDateKey(key).getDay() + 6) % 7;
  return addDays(key, -offset);
}

const REST: DayFacts = { state: 'rest', title: '', planChanged: false };

/**
 * The Monday-to-Sunday week holding `inWeek` (today's week by default).
 * `facts` says what each date's published day holds; a date without an entry
 * is a rest day. `draftDates` are a local draft's workout dates: one that has
 * no published workout is marked `draft`.
 */
export type DayRunSummary = { count: number; label: string };

export function buildWeek(
  todayKey: string,
  facts: ReadonlyMap<string, DayFacts> = new Map(),
  draftDates: ReadonlySet<string> = new Set(),
  inWeek = todayKey,
  runsByDate: ReadonlyMap<string, DayRunSummary> = new Map(),
): DayCell[] {
  const start = weekStartOf(inWeek);
  return WEEKDAYS.map((weekday, index) => {
    const date = addDays(start, index);
    const { state, title, planChanged } = facts.get(date) ?? REST;
    const run = runsByDate.get(date);
    return {
      date,
      weekday,
      dayNumber: parseDateKey(date).getDate(),
      prescribed: state !== 'rest',
      state,
      title,
      planChanged,
      draft: state === 'rest' && draftDates.has(date),
      ...(run && run.count > 0 ? { runCount: run.count, runLabel: run.label } : {}),
      isToday: date === todayKey,
      isPast: date < todayKey,
    };
  });
}

/**
 * How far ahead a client is programmed, judged from the last prescribed date.
 * Stale means nothing is scheduled from today onward: the next thing to do is build.
 */
export function describeProgramme(todayKey: string, lastPrescribed: string | null): ProgrammeState {
  if (!lastPrescribed || lastPrescribed < todayKey) return { kind: 'stale', last: lastPrescribed };
  if (lastPrescribed === todayKey) return { kind: 'ends-today' };
  return { kind: 'ahead', through: lastPrescribed };
}

const shortDate = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
const monthDay = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });

function formatDateKey(key: string, formatter: Intl.DateTimeFormat): string {
  const date = parseDateKey(key);
  // Preserve toLocaleDateString's fallback on malformed dates from the mirror.
  return Number.isNaN(date.getTime()) ? 'Invalid Date' : formatter.format(date);
}

export function formatShortDate(key: string): string {
  return formatDateKey(key, shortDate);
}

export function formatMonthDay(key: string): string {
  return formatDateKey(key, monthDay);
}

/** A dot's words, for its label and hover text: "Day A: Strength, some sets recorded", "workout", "rest", "draft, not published". */
export function describeDay(day: Pick<DayCell, 'state' | 'title' | 'planChanged' | 'draft' | 'runCount' | 'runLabel'>): string {
  const base = day.draft
    ? 'draft, not published'
    : [...(day.state === 'prescribed' ? [day.title || DAY_STATE_LABEL.prescribed] : [day.title, DAY_STATE_LABEL[day.state]]), day.planChanged ? 'plan changed after start' : ''].filter(Boolean).join(', ');
  if (day.runCount && day.runCount > 0) {
    const runWords = day.runLabel || (day.runCount === 1 ? '1 run' : `${day.runCount} runs`);
    return day.state === 'rest' && !day.draft ? runWords : `${base} · ${runWords}`;
  }
  return base;
}

/**
 * When the mirror was last replaced, as "Mon, Nov 23, 9:14 PM" in the coach's
 * configured time zone, so the server and the browser print the same words.
 */
export function formatSyncTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.valueOf())) return iso;
  return date.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: coachTimeZone() });
}

/** "as of Mon, Nov 23, 9:14 PM", or the honest alternative when no successful sync is on record. */
export function describeAsOf(lastSucceededAt: string | null | undefined): string {
  return lastSucceededAt ? `as of ${formatSyncTime(lastSucceededAt)}` : 'last successful sync unknown';
}

export function formatLongDate(key: string): string {
  return parseDateKey(key).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}

export function relativeTime(unixSeconds: number | null, nowMs: number): string {
  if (!unixSeconds) return 'earlier';
  const minutes = Math.round(Math.max(0, nowMs - unixSeconds * 1000) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return 'yesterday';
  if (days < 14) return `${days} days ago`;
  return `${Math.round(days / 7)} weeks ago`;
}

type SummaryLike = { id: string; title?: string; date?: string; revision: number; approvals: { recap: number | null } };
type JobLike = { sessionId: string; state: string; createdAt: number };

const ACTIVE_JOB_STATES = new Set(['queued', 'preparing', 'transcribing', 'drafting']);

/**
 * A session is processing while its newest job is still running, needs
 * attention when that job failed or conflicted, and is otherwise waiting for
 * review until its recap approval matches the current revision. Approval is
 * cleared whenever the session is edited, so an approved-then-edited session
 * comes back to the review pile.
 */
export function deriveSessionSignals(summaries: SummaryLike[], jobs: JobLike[]): SessionSignals {
  const latestJob = new Map<string, JobLike>();
  for (const job of jobs) {
    const seen = latestJob.get(job.sessionId);
    if (!seen || job.createdAt > seen.createdAt) latestJob.set(job.sessionId, job);
  }
  const signals: SessionSignals = { toReview: 0, processing: 0, failed: 0 };
  for (const summary of summaries) {
    const job = latestJob.get(summary.id);
    if (job && ACTIVE_JOB_STATES.has(job.state)) signals.processing += 1;
    else {
      const failed = job?.state === 'failed' || job?.state === 'conflict';
      if (!failed && summary.approvals.recap === summary.revision) continue;
      if (failed) signals.failed += 1;
      else signals.toReview += 1;
      if (summary.date) (signals.tasks ??= []).push({ id: summary.id, label: `${formatMonthDay(summary.date)} · ${summary.title}`, failed });
    }
  }
  return signals;
}

export function draftState(row: { weekStart: string; weekPlan: string; savedAt: number | null } | undefined): DraftState | null {
  if (!row) return null;
  let sessionCount = 0;
  let dates: string[] = [];
  try {
    const plan: unknown = JSON.parse(row.weekPlan);
    if (Array.isArray(plan)) {
      sessionCount = plan.length;
      dates = (plan as Array<{ date?: unknown; nodes?: unknown } | null>)
        .flatMap((session) => (typeof session?.date === 'string' && Array.isArray(session.nodes) && session.nodes.length > 0 ? [session.date] : []));
    }
  } catch {
    sessionCount = 0;
  }
  return { weekStart: row.weekStart, savedAt: row.savedAt, sessionCount, dates };
}

type IntakeRowLike = { id: number; name: string; email: string; status: string | null; createdAt: number | null; data: string | null };

/**
 * Intakes worth surfacing: still marked new and from someone who is not yet a
 * client. Nothing writes another status today, so "already a client" is the
 * inference that keeps an old test submission from living on the page forever.
 */
export function selectNewIntakes(rows: IntakeRowLike[], clientEmails: ReadonlySet<string>, limit = 3): TodayIntake[] {
  return rows
    .filter((row) => (row.status ?? 'new') === 'new' && !clientEmails.has(row.email.trim().toLowerCase()))
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    .slice(0, limit)
    .map((row) => ({ id: row.id, name: row.name, email: row.email, createdAt: row.createdAt, goal: intakeGoal(row.data) }));
}

export function intakeGoal(data: string | null): string | null {
  if (!data) return null;
  try {
    const parsed = JSON.parse(data) as { answers?: Record<string, unknown>; primaryGoal?: unknown };
    const goal = parsed.answers?.primaryGoal ?? parsed.primaryGoal;
    return typeof goal === 'string' && goal.trim() ? goal.trim() : null;
  } catch {
    return null;
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Link into a client workspace. No view opens the Cockpit; `date` travels as
 * `?date=YYYY-MM-DD` (the Cockpit's selected day, or the day Build opens on).
 */
export function workspaceHref(email: string, view?: 'messages' | 'build' | 'sessions' | 'dashboard', date?: string): string {
  const params = new URLSearchParams();
  if (view) params.set('view', view);
  if (date) params.set('date', date);
  const query = params.toString();
  return `/builder/${encodeURIComponent(email)}${query ? `?${query}` : ''}`;
}

/**
 * The queue is ordered by how much it blocks: failed processing, then sessions
 * to review, client follow-ups to triage (issue #431), unsent replies (issue
 * #79), unpublished drafts,
 * clients with nothing scheduled, new intakes. Paused clients are expected to
 * have nothing scheduled, so they never go stale.
 */
export function buildQueue(clients: TodayClient[], intakes: TodayIntake[], nowMs: number,
  followUps: { client: string; key: string; title: string; deadline: string }[] = [], today = coachDay(new Date(nowMs)), replies: UnsentReply[] = []): QueueItem[] {
  const items: QueueItem[] = [];
  for (const failed of [true, false]) {
    for (const client of clients) {
      for (const task of client.sessions.tasks ?? []) {
        if (task.failed !== failed) continue;
        items.push({ kind: failed ? 'session-failed' : 'session-review', who: client.name,
          what: task.label, href: sessionHref(client.email, task.id) + (task.failed ? '' : '&tab=recap') });
      }
    }
  }
  for (const item of followUps) {
    items.push({ kind: 'follow-ups', who: item.client, what: `${item.title} · Due ${formatMonthDay(item.deadline)}`,
      href: `/follow-ups#task-${encodeURIComponent(item.key)}` });
  }
  for (const reply of replies) {
    const client = clients.find(entry => entry.email.toLowerCase() === reply.clientEmail);
    if (!client) continue;
    const what = [reply.writtenBy === 'agent' ? 'Unsent reply by an agent' : 'Unsent reply', reply.title, `saved ${relativeTime(Math.floor(reply.updatedAt / 1000), nowMs)}`].filter(Boolean).join(' · ');
    items.push({ kind: 'reply-draft', who: client.name, what, href: replyHref(client.email, reply) });
  }
  for (const client of clients) {
    if (!client.draft) continue;
    const what = `Unpublished draft for the week of ${formatMonthDay(client.draft.weekStart)}, saved ${relativeTime(client.draft.savedAt, nowMs)}`;
    items.push({ kind: 'draft-unpublished', who: client.name, what, href: workspaceHref(client.email, 'build') });
  }
  for (const client of clients) {
    if (client.status !== 'active') continue;
    const remaining = programmeDays(client.programme, today);
    if (remaining !== null && remaining <= 2 && !client.draft) {
      const date = client.programme.kind === 'ahead' ? client.programme.through : today;
      items.push({ kind: 'plan-ending', who: client.name, what: remaining ? `Plan ends ${formatShortDate(date)} · ${plural(remaining, 'day')} left` : 'Plan ends today',
        href: workspaceHref(client.email, 'build', addDays(weekStartOf(date), 7)) });
    }
    if (client.programme.kind !== 'stale') continue;
    const what = client.programme.last ? `Nothing scheduled since ${formatShortDate(client.programme.last)}` : 'No workouts scheduled yet';
    items.push({ kind: 'plan-stale', who: client.name, what, href: workspaceHref(client.email, 'build') });
  }
  for (const intake of intakes) {
    const when = relativeTime(intake.createdAt, nowMs);
    const what = intake.goal ? `New intake ${when}: ${truncate(intake.goal, 90)}` : `New intake ${when}`;
    items.push({ kind: 'intake-new', who: intake.name, what, href: `/${ADD_CLIENT_HASH}-${intake.id}` });
  }
  return items;
}

/** Where an unsent reply is finished: its conversation, its video, or the Cockpit for frames from a live call. */
function replyHref(email: string, { key, conversationId }: UnsentReply) {
  if (key.startsWith('live:')) return workspaceHref(email);
  const place = new URLSearchParams({ ...(conversationId ? { conversation: conversationId } : {}), ...(key.startsWith('video:') ? { message: key.slice('video:'.length) } : {}) }).toString();
  return workspaceHref(email, 'messages') + (place && `&${place}`);
}

export function programmeDays(plan: ProgrammeState, today: string) {
  if (plan.kind === 'stale') return null;
  if (plan.kind === 'ends-today') return 0;
  return Math.round((Date.parse(plan.through) - Date.parse(today)) / 86400000);
}

function sessionHref(email: string, id: string) {
  return `${workspaceHref(email, 'sessions')}&session=${encodeURIComponent(id)}`;
}

// The live unread link takes priority over this action from the local mirror.
export function nextClientAction(client: TodayClient, weekStart: string) {
  const link = (label: string, view: 'build' | 'sessions', date?: string) => ({ label, href: workspaceHref(client.email, view, date) });
  const task = client.sessions.tasks?.find(item => item.failed) ?? client.sessions.tasks?.[0];
  if (task) return { label: task.failed ? 'Open failure' : 'Review recap', href: sessionHref(client.email, task.id) + (task.failed ? '' : '&tab=recap') };
  if (client.sessions.failed || client.sessions.toReview) return link('Review sessions', 'sessions');
  if (client.draft) return link('Open draft', 'build');
  if (client.status === 'paused') return null;
  const today = client.week.find(day => day.isToday);
  if (today && client.programme.kind === 'ahead' && programmeDays(client.programme, today.date)! <= 2)
    return link('Extend plan', 'build', addDays(weekStartOf(client.programme.through), 7));
  if (client.programme.kind === 'ends-today') return link('Build next week', 'build', addDays(weekStart, 7));
  if (client.programme.kind === 'stale') return link('Plan workouts', 'build');
  return null;
}

export type AtRiskVideo = { messageId: string; who: string; what: string; href: string; daysLeft: number };

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Message videos Stream deletes within 14 days that the archive job has not
 * copied yet (issue #278), soonest first: a client's, or one the coach sent in a
 * reply (issue #287). Reads the `/api/client-videos` payload; anything
 * malformed is dropped rather than shown.
 */
export function describeAtRiskVideos(payload: unknown, names: Readonly<Record<string, string>>, nowMs: number): AtRiskVideo[] {
  const videos = (payload as { videos?: unknown } | null)?.videos;
  if (!Array.isArray(videos)) return [];
  const items: AtRiskVideo[] = [];
  for (const video of videos as Array<Record<string, unknown>>) {
    const email = typeof video?.clientEmail === 'string' ? video.clientEmail : null;
    const deletesAt = Number(video?.scheduledDeletionAt);
    if (!email || typeof video.messageId !== 'string' || !Number.isFinite(deletesAt)) continue;
    const daysLeft = Math.max(0, Math.ceil((deletesAt - nowMs) / DAY_MS));
    const when = daysLeft === 0 ? 'today' : daysLeft === 1 ? 'in 1 day' : `in ${daysLeft} days`;
    const title = typeof video.conversationTitle === 'string' && video.conversationTitle.trim() ? video.conversationTitle.trim() : 'Message';
    const processing = video.status === 'processing' ? ' It is still processing.' : '';
    items.push({
      messageId: video.messageId,
      who: `${video.sender === 'coach' ? `Your video to ${names[email.toLowerCase()] ?? email}` : names[email.toLowerCase()] ?? email} · ${title}`,
      what: `Stream deletes it ${when} and it is not archived yet.${processing}`,
      href: workspaceHref(email, 'messages'),
      daysLeft,
    });
  }
  return items.sort((a, b) => a.daysLeft - b.daysLeft);
}
