/**
 * Pure helpers behind `npm run client:draft-workout`: pick the context an agent
 * needs to compose one workout, validate and normalize the workout it composed,
 * and plan how to save it as a Coach OS draft without disturbing anything
 * The coach already has in flight. No I/O here; the script gathers inputs and
 * performs the writes.
 */
import { programDaySchema, rampRoundsPublicationError, sidedPassRoundsPublicationError } from '../../../../src/lib/planPublication';
import { prescriptionLeaves, type Group, type Prescription, type ProgramDay, type ProgramNode, type RoundDetail } from '../../../../src/lib/programGroups';
import { addDaysToKey, coachTimeZone, isDateKey, weekStartOf, weekdayOf } from './dateKeys';
import { sessionToDay, type StoredSession } from './programGroups';

export type LibraryEntry = { name: string; aliases: readonly string[]; stableId: string };

// Date keys live in dateKeys.ts, shared with Build (#351); re-exported for the script.
export { addDaysToKey, isDateKey, weekStartOf } from './dateKeys';

/** Today in the zone when it is a Monday, otherwise the next Monday there. YYYY-MM-DD. */
export function defaultTargetDate(now: Date, timeZone = coachTimeZone()): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const today = `${pick('year')}-${pick('month')}-${pick('day')}`;
  const untilMonday = (8 - weekdayOf(today)) % 7;
  return addDaysToKey(today, untilMonday);
}

// ---------------------------------------------------------------- context --

export type ContextNode =
  | (Omit<Group, 'children' | 'markers' | 'notesHtml'> & { children: ContextNode[]; markers?: string[] })
  | (Omit<Prescription, 'exerciseMedia' | 'anatomyDemo' | 'demo' | 'occurrenceId' | 'draft' | 'markers'> & { markers?: string[] });
export type ContextDay = { date: string; title: string; notes?: string; nodes: ContextNode[] };
export type RecentDay = { date: string; title: string; exerciseNames: string[] };

function markerLabels(markers: unknown): string[] | undefined {
  if (!Array.isArray(markers) || markers.length === 0) return undefined;
  const labels = markers.map((marker) => (marker && typeof marker === 'object' && typeof (marker as { label?: unknown }).label === 'string' ? (marker as { label: string }).label : null)).filter((label): label is string => Boolean(label));
  return labels.length ? labels : undefined;
}

function slimNode(node: ProgramNode): ContextNode {
  if (node.kind === 'group') {
    const { children, markers, notesHtml: _notesHtml, ...rest } = node as Group;
    const labels = markerLabels(markers);
    return { ...rest, ...(labels ? { markers: labels } : {}), children: (children ?? []).map(slimNode) };
  }
  const { exerciseMedia: _media, anatomyDemo: _anatomy, demo: _demo, occurrenceId: _occurrence, draft: _draft, markers, ...rest } = node as Prescription;
  const labels = markerLabels(markers);
  return { ...rest, ...(labels ? { markers: labels } : {}) };
}

/** A published day without the fields that cost tokens and carry no programming. */
export function slimDay(day: ProgramDay): ContextDay {
  return { date: day.date, title: day.title, ...(day.notes?.trim() ? { notes: day.notes } : {}), nodes: (day.nodes ?? []).map(slimNode) };
}

function exerciseNamesOf(day: ProgramDay): string[] {
  try { return prescriptionLeaves(day).map((leaf) => leaf.prescription.name); } catch { return []; }
}

/**
 * What the agent should read before composing a workout for `targetDate`: the
 * last few published days on the same weekday (full detail, newest first) and
 * a one-line-per-day view of everything near the date, before and after, so
 * it can avoid repeating or colliding with neighbouring sessions.
 */
export function recentDaysForContext(
  plan: readonly ProgramDay[],
  targetDate: string,
  options: { sameWeekdayCount?: number; recentDays?: number } = {},
): { sameWeekday: ContextDay[]; recent: RecentDay[] } {
  const sameWeekdayCount = options.sameWeekdayCount ?? 6;
  const recentDays = options.recentDays ?? 14;
  const days = plan.filter((day) => day && isDateKey(day.date));
  const weekday = weekdayOf(targetDate);
  const sameWeekday = days
    .filter((day) => day.date < targetDate && weekdayOf(day.date) === weekday)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, sameWeekdayCount)
    .map(slimDay);
  const from = addDaysToKey(targetDate, -recentDays);
  const to = addDaysToKey(targetDate, recentDays);
  const recent = days
    .filter((day) => day.date >= from && day.date <= to && day.date !== targetDate)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((day) => ({ date: day.date, title: day.title, exerciseNames: exerciseNamesOf(day) }));
  return { sameWeekday, recent };
}

// ---------------------------------------------------------------- prepare --

export type PrepareResult =
  | { ok: true; day: ProgramDay; resolved: Array<{ name: string; stableId: string }>; newExercises: string[]; warnings: string[] }
  | { ok: false; errors: string[] };

type Issue = { code?: string; path: ReadonlyArray<PropertyKey>; message: string; errors?: Issue[][] };

/**
 * Zod reports a failed node union as one opaque "Invalid input". Descend into
 * the branch the author was evidently writing (the one whose `kind` matched,
 * else the shortest) so the agent sees which field to fix.
 */
function flattenIssues(issues: readonly Issue[], prefix: ReadonlyArray<PropertyKey> = []): string[] {
  return issues.flatMap((issue) => {
    const path = [...prefix, ...issue.path];
    if (issue.code === 'invalid_union' && issue.errors?.length) {
      const wrongKind = (branch: Issue[]) => branch.some((item) => item.path.length === 1 && item.path[0] === 'kind');
      const branches = [...issue.errors].sort((a, b) => Number(wrongKind(a)) - Number(wrongKind(b)) || a.length - b.length);
      return flattenIssues(branches[0]!, path);
    }
    return [`${path.join('.') || '(day)'}: ${issue.message}`];
  });
}

const fold = (value: string) => value.trim().toLowerCase();

/**
 * Name resolution against the library, shared by drafting and history:
 * canonical name first, then alias, case-insensitive. A name or alias that
 * matches more than one library exercise is ambiguous and resolves to nothing.
 */
function createLibraryResolver(library: readonly LibraryEntry[]) {
  const knownIds = new Set(library.map((entry) => entry.stableId));
  const names = new Map<string, LibraryEntry>();
  const byName = new Map<string, Set<string>>();
  const byAlias = new Map<string, Set<string>>();
  const add = (index: Map<string, Set<string>>, key: string, id: string) => { if (key) (index.get(key) ?? index.set(key, new Set()).get(key)!).add(id); };
  for (const entry of library) {
    names.set(entry.stableId, entry);
    add(byName, fold(entry.name), entry.stableId);
    for (const alias of entry.aliases) add(byAlias, fold(alias), entry.stableId);
  }
  const resolveByName = (name: string, warn: (message: string) => void = () => {}): string | null => {
    const key = fold(name);
    for (const [index, kind] of [[byName, 'name'], [byAlias, 'alias']] as const) {
      const hits = index.get(key);
      if (hits?.size === 1) return [...hits][0]!;
      if (hits && hits.size > 1) { warn(`"${name}" matches more than one library exercise by ${kind}; left as a new exercise.`); return null; }
    }
    return null;
  };
  return { knownIds, resolveByName, canonicalNameOf: (stableId: string) => names.get(stableId)?.name };
}

/**
 * Validate and normalize one agent-composed day. The model owns programming
 * only (title, structure, names, prescriptions, notes); identity and media are
 * assigned here or later by publication, so anything it supplied for them is
 * dropped.
 */
const MODEL_OWNED_FIELDS = ['exerciseMedia', 'demo', 'markers', 'draft', 'occurrenceId', 'notesHtml'] as const;

/** Drop identity and media fields before validation, so a malformed one cannot reject an otherwise good day. */
function withoutSuppliedFields(raw: unknown): { value: unknown; markersSeen: boolean } {
  let markersSeen = false;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === 'markers' && Array.isArray(value) && value.length > 0) markersSeen = true;
      if (!(MODEL_OWNED_FIELDS as readonly string[]).includes(key)) copy[key] = key === 'nodes' || key === 'children' ? walk(value) : value;
    }
    return copy;
  };
  return { value: walk(raw), markersSeen };
}

export function prepareDraftDay(raw: unknown, options: { date: string; library: readonly LibraryEntry[] }): PrepareResult {
  const supplied = withoutSuppliedFields(raw);
  const parsed = programDaySchema.safeParse(supplied.value);
  if (!parsed.success) {
    return { ok: false, errors: flattenIssues(parsed.error.issues as unknown as Issue[]).slice(0, 10) };
  }
  const input = parsed.data as ProgramDay;
  const errors: string[] = [];
  if (!isDateKey(options.date)) errors.push(`Target date "${options.date}" is not a YYYY-MM-DD date.`);
  if (input.date !== options.date) errors.push(`Day date ${input.date} does not match the target date ${options.date}.`);
  if (!input.title.trim()) errors.push('The day needs a title.');

  const warnings: string[] = [];
  const { knownIds, resolveByName } = createLibraryResolver(options.library);

  const resolved = new Map<string, string>();
  const unresolved = new Map<string, string>();
  const clean = (node: ProgramNode, where: string): ProgramNode => {
    if (node.kind === 'group') {
      const { markers: _markers, children, ...rest } = node as Group;
      if (children.length === 0) errors.push(`${where}: a group has no children.`);
      return { ...rest, children: children.map((child, index) => clean(child, `${where}${node.title ? ` "${node.title}"` : ''} > ${index + 1}`)) };
    }
    const { exerciseMedia: _media, demo: _demo, markers: _markers, draft: _draft, occurrenceId: _occurrence, exerciseStableId: supplied, ...rest } = node as Prescription;
    const name = rest.name.trim();
    if (!name) errors.push(`${where}: a prescription has no name.`);
    if (rest.perRound.length === 0) errors.push(`${where}: "${name}" has no rows in perRound.`);
    else if (rest.uniform && rest.perRound.length > 1) warnings.push(`"${name}" is uniform but has ${rest.perRound.length} rows; only the first is used.`);
    let stableId: string | null = null;
    if (supplied) {
      if (knownIds.has(supplied)) stableId = supplied;
      else warnings.push(`"${name}": stable id ${supplied} is not in the library; removed.`);
    }
    stableId ??= name ? resolveByName(name, (message) => warnings.push(message)) : null;
    if (stableId) resolved.set(name, stableId); else if (name && !unresolved.has(fold(name))) unresolved.set(fold(name), name);
    return { ...rest, name, ...(stableId ? { exerciseStableId: stableId } : {}), occurrenceId: crypto.randomUUID() } as Prescription;
  };
  const trimmedDayNotes = input.notes?.trim();
  const day: ProgramDay = {
    date: input.date,
    title: input.title.trim(),
    ...(trimmedDayNotes ? { notes: trimmedDayNotes } : {}),
    nodes: input.nodes.map((node, index) => clean(node, `Item ${index + 1}`)),
  };
  if (prescriptionLeaves(day).length === 0) errors.push('The day has no exercises.');
  const rampError = rampRoundsPublicationError([day], null);
  if (rampError) errors.push(rampError);
  const sidedError = sidedPassRoundsPublicationError([day], null);
  if (sidedError) errors.push(sidedError);
  if (errors.length) return { ok: false, errors };
  if (supplied.markersSeen) warnings.push('Instruction markers were removed; add them in Build if wanted.');
  return { ok: true, day, resolved: [...resolved].map(([name, stableId]) => ({ name, stableId })), newExercises: [...unresolved.values()], warnings };
}

// ------------------------------------------------------------------- plan --

export type ExistingDraft = { weekStart: string; savedAt?: number | null; weekPlan: string | ProgramDay[]; coachNotes: string | null };
/** `expectedSavedAt` is the revision the plan was built on: the existing draft's saved_at, or null for none (#372). */
export type DraftWriteBody = { weekStart: string; weekPlan: ProgramDay[]; coachNotes?: string | null; expectedSavedAt: number | null };
export type DraftWritePlan = { ok: true; action: 'create' | 'merge'; body: DraftWriteBody } | { ok: false; reason: string };

/**
 * Does a stored draft day hold a workout? Build saves every day of the week it
 * shows, so an untouched day is a placeholder with no exercises; that one is
 * free to fill (#372). A day that cannot be read counts as taken.
 */
export function draftDayHasWorkout(day: unknown): boolean {
  if (!day || typeof day !== 'object') return true;
  try { return prescriptionLeaves(sessionToDay(day as StoredSession)).length > 0; } catch { return true; }
}

/**
 * Decide how `day` joins the client's single draft row without ever replacing
 * work the coach has in flight: a different week, a day already published, or a
 * draft day that already holds exercises all refuse. An empty placeholder day
 * on the date is replaced.
 */
export function planDraftWrite(input: { existingDraft: ExistingDraft | null; publishedPlan: readonly ProgramDay[]; day: ProgramDay; weekStart: string }): DraftWritePlan {
  const { existingDraft, publishedPlan, day, weekStart } = input;
  if (weekStart !== weekStartOf(day.date)) return { ok: false, reason: `weekStart ${weekStart} is not the Monday of ${day.date}.` };
  if (publishedPlan.some((published) => published?.date === day.date)) return { ok: false, reason: `A workout is already published for ${day.date}; this tool does not replace published days.` };
  if (!existingDraft) return { ok: true, action: 'create', body: { weekStart, weekPlan: [day], expectedSavedAt: null } };
  if (existingDraft.weekStart !== weekStart) return { ok: false, reason: `The client has an unpublished draft for the week of ${existingDraft.weekStart}; not overwriting it with the week of ${weekStart}.` };
  let stored: unknown = existingDraft.weekPlan;
  if (typeof stored === 'string') { try { stored = JSON.parse(stored); } catch { stored = null; } }
  if (!Array.isArray(stored)) return { ok: false, reason: 'The existing draft plan could not be read; not overwriting it.' };
  const days = stored as ProgramDay[];
  const sameDate = days.filter((existing) => existing?.date === day.date);
  if (sameDate.some(draftDayHasWorkout)) return { ok: false, reason: `The existing draft already has a workout on ${day.date}.` };
  const weekPlan = [...days.filter((existing) => existing?.date !== day.date), day].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return { ok: true, action: 'merge', body: { weekStart, weekPlan, coachNotes: existingDraft.coachNotes ?? null, expectedSavedAt: existingDraft.savedAt ?? null } };
}

// ---------------------------------------------------------------- history --

export type HistoryExercise = {
  /** The most recent spelling in the client's plan. */
  name: string;
  /** The library name, when the prescription resolves to a library exercise. */
  canonicalName?: string;
  stableId?: string;
  /** How many prescriptions of it the published days before the cutoff hold. */
  timesPrescribed: number;
  lastDate: string;
  lastPerRound: RoundDetail[];
};

type Identity = { key: string; stableId?: string; canonicalName?: string };

/**
 * Who a prescription is: its stable id when present and in the library, else
 * the library exercise its name or alias resolves to, else the case-folded name.
 */
function identityOf(prescription: Prescription, resolver: ReturnType<typeof createLibraryResolver>): Identity {
  const supplied = prescription.exerciseStableId;
  const stableId = supplied && resolver.knownIds.has(supplied) ? supplied : resolver.resolveByName(prescription.name ?? '');
  if (stableId) return { key: `id:${stableId}`, stableId, canonicalName: resolver.canonicalNameOf(stableId) };
  return { key: `name:${fold(prescription.name ?? '')}` };
}

function leavesOf(day: ProgramDay): Array<{ prescription: Prescription }> {
  try { return prescriptionLeaves(day); } catch { return []; }
}

/**
 * Every distinct exercise the client has been prescribed on published days
 * strictly before `beforeDate`, one entry each, sorted by name. Library
 * membership only enriches an entry; it is never required.
 */
export function historyExercises(plan: readonly ProgramDay[], beforeDate: string, library: readonly LibraryEntry[]): HistoryExercise[] {
  const resolver = createLibraryResolver(library);
  const days = plan.filter((day) => day && isDateKey(day.date) && day.date < beforeDate).sort((a, b) => a.date.localeCompare(b.date));
  const entries = new Map<string, HistoryExercise>();
  for (const day of days) {
    for (const { prescription } of leavesOf(day)) {
      const name = (prescription.name ?? '').trim();
      if (!name) continue;
      const identity = identityOf(prescription, resolver);
      const previous = entries.get(identity.key);
      entries.set(identity.key, {
        name,
        ...(identity.canonicalName ? { canonicalName: identity.canonicalName } : {}),
        ...(identity.stableId ? { stableId: identity.stableId } : {}),
        timesPrescribed: (previous?.timesPrescribed ?? 0) + 1,
        lastDate: day.date,
        lastPerRound: prescription.perRound ?? [],
      });
    }
  }
  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The distinct exercise names in `day` (first spelling, day order) that the
 * client has no history with. Same identity rule as `historyExercises`; a
 * history entry also matches by its spelling or library name.
 */
export function prescriptionsOutsideHistory(day: ProgramDay, history: readonly HistoryExercise[], library: readonly LibraryEntry[]): string[] {
  const resolver = createLibraryResolver(library);
  const known = new Set<string>();
  for (const entry of history) {
    if (entry.stableId) known.add(`id:${entry.stableId}`);
    known.add(`name:${fold(entry.name)}`);
    if (entry.canonicalName) known.add(`name:${fold(entry.canonicalName)}`);
  }
  const missing = new Map<string, string>();
  for (const { prescription } of leavesOf(day)) {
    const name = (prescription.name ?? '').trim();
    if (!name) continue;
    const identity = identityOf(prescription, resolver);
    if (known.has(identity.key) || known.has(`name:${fold(name)}`)) continue;
    if (!missing.has(identity.key)) missing.set(identity.key, name);
  }
  return [...missing.values()];
}

// --------------------------------------------------------------- archives --

/**
 * The newest archived draft date strictly before `targetDate` and on the same
 * weekday, from the file names in a client's archive folder (`YYYY-MM-DD.json`);
 * anything else is ignored. Monday drafts and weekday dailies share the folder,
 * so a Monday compares against the last Monday, not Thursday's daily.
 */
export function latestArchivedDateBefore(filenames: readonly string[], targetDate: string): string | null {
  const weekday = dayOfWeek(targetDate);
  let best: string | null = null;
  for (const filename of filenames) {
    const match = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(filename);
    const date = match?.[1];
    if (!date || !isDateKey(date) || date >= targetDate || dayOfWeek(date) !== weekday) continue;
    if (best === null || date > best) best = date;
  }
  return best;
}

/** 0 (Sunday) to 6 for a valid `YYYY-MM-DD` key. */
function dayOfWeek(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}
