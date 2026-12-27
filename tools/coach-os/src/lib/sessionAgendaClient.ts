/**
 * The caller's side of `/api/session-agenda` (issue #462): what `client:agenda`
 * and follow-up automation use to read a client's Session Agendas and push
 * coach-approved bullets. The store and its rules are `sessionAgendaStore.ts`;
 * the contract is `docs/coach-os/session-agendas.md`.
 *
 * Nothing here decides what is approved. `pushAgenda` writes exactly the items
 * it is handed, so callers invoke it only after the coach has confirmed them.
 *
 * `fetch`, the id generators and the pending-id store are passed in, so tests
 * run the whole flow against the real route handlers with no network.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { shortHash } from './clientFilesPaths';
import { addDaysToKey } from './dateKeys';
import { validateAgendaItems, type SessionAgenda, type SessionAgendaItem } from './sessionAgendaStore';
import { validateClientEmail, validateDate } from './sessionReview';

/** `status` is the server's HTTP status, or null when no answer came back. */
export class AgendaError extends Error {
  constructor(message: string, readonly status: number | null = null) { super(message); }
}

/** `target` is the Coach OS server to call; `origin` is what writes send in `Origin`. */
export type AgendaConnection = { target: string; origin: string };

/**
 * Where to reach `/api/session-agenda`: explicit `override` (`--url`),
 * `COACH_OS_SESSION_AGENDA_URL`, `vmOrigin`, or `COACH_OS_PUBLIC_ORIGIN`. Writes
 * must carry the server's `COACH_OS_PUBLIC_ORIGIN` (or match the target origin
 * in local dev).
 */
export function agendaConnection(env: NodeJS.ProcessEnv, vmOrigin?: string, override?: string): AgendaConnection {
  const raw = override || env.COACH_OS_SESSION_AGENDA_URL || vmOrigin || env.COACH_OS_PUBLIC_ORIGIN || '';
  if (!raw) throw new AgendaError('COACH_OS_SESSION_AGENDA_URL, COACH_OS_PUBLIC_ORIGIN, or --url is required');
  const target = new URL(raw).origin;
  return { target, origin: env.COACH_OS_PUBLIC_ORIGIN || target };
}

export type AgendaDeps = { fetch: typeof fetch; connection: AgendaConnection };

async function agendaRequest<T>(deps: AgendaDeps, query: Record<string, string>, body?: Record<string, unknown>): Promise<T> {
  const url = new URL('/api/session-agenda', deps.connection.target);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  const response = await deps.fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json', Origin: deps.connection.origin } : { Accept: 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  }).catch((error: unknown) => {
    // No answer: the request may or may not have arrived.
    throw new AgendaError(`Could not reach Coach OS at ${deps.connection.target}: ${error instanceof Error ? error.message : String(error)}`);
  });
  const payload = await response.json().catch(() => null) as (T & { error?: unknown }) | null;
  if (!response.ok || !payload) {
    throw new AgendaError(`/api/session-agenda at ${deps.connection.target}: ${typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`}`, response.status);
  }
  return payload;
}

/** Every active agenda, soonest first, then the 20 most recently scheduled closed or cancelled ones. */
export async function listAgendas(deps: AgendaDeps, email: string): Promise<SessionAgenda[]> {
  return (await agendaRequest<{ agendas: SessionAgenda[] }>(deps, { email: validateClientEmail(email) })).agendas;
}

/** The pending-id store's key for one client and date. It holds a hash, never the email. */
export function pendingAgendaKey(email: string, date: string): string {
  return `${shortHash(email)}:${date}`;
}

/**
 * The `agendaId` of a create that has been sent but not yet answered, by
 * `pendingAgendaKey`. A push saves the id here before its first create request
 * and clears it once the server has answered, so a retry after a lost response
 * sends the same id and the server replays the create instead of making a twin.
 */
export type PendingAgendaIds = { get(key: string): string | undefined; set(key: string, agendaId: string): void; clear(key: string): void };

/** `PendingAgendaIds` in one private JSON file (mode 0600), created on the first save. */
export function filePendingAgendaIds(path: string): PendingAgendaIds {
  const read = (): Record<string, string> => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, string> : {};
  const write = (ids: Record<string, string>) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(ids, null, 2)}\n`, { mode: 0o600 });
  };
  return {
    get: (key) => read()[key],
    set: (key, agendaId) => write({ ...read(), [key]: agendaId }),
    clear: (key) => {
      const { [key]: cleared, ...rest } = read();
      if (cleared !== undefined) write(rest);
    },
  };
}

/** One bullet the coach approved: its text, or an object that may name the stored item it edits by `id`. */
export type ApprovedItem = string | { id?: string; text: string; tag?: string };

/**
 * The approved bullets, in the coach's order, as the agenda's whole item list. A
 * bullet that names a stored item's `id`, or repeats a stored item's text,
 * keeps that item's id, its tick and the message it came from. Every other bullet is new and unticked.
 * Stored items the approved list leaves out are dropped.
 */
export function mergeApprovedItems(approved: ApprovedItem[], stored: SessionAgendaItem[], newItemId: () => string): SessionAgendaItem[] {
  const unclaimed = [...stored];
  const claim = (match: (item: SessionAgendaItem) => boolean) => {
    const index = unclaimed.findIndex(match);
    return index === -1 ? undefined : unclaimed.splice(index, 1)[0];
  };
  const bullets = approved.map((entry) => (typeof entry === 'string' ? { text: entry } : entry));
  // Named ids claim their items first, so a new bullet that repeats an edited item's old text can't take its id.
  const byId = bullets.map((bullet) => (bullet.id === undefined ? undefined : claim((item) => item.id === bullet.id)));
  return validateAgendaItems(bullets.map((bullet, index) => {
    if (bullet.id !== undefined && !byId[index]) throw new AgendaError(`No stored agenda item has id "${bullet.id}"; leave id out for a new bullet`);
    const kept = byId[index] ?? claim((item) => item.text === String(bullet.text ?? '').trim());
    return { id: kept?.id ?? newItemId(), text: bullet.text, tag: bullet.tag ?? kept?.tag ?? '', checked: kept?.checked ?? false, ...(kept?.message ? { message: kept.message } : {}) };
  }));
}

export type PushInput = { email: string; date: string; items: ApprovedItem[]; agendaId?: string; dryRun?: boolean };
export type PushDeps = AgendaDeps & { pending: PendingAgendaIds; newAgendaId?: () => string; newItemId?: () => string };
export type PushResult =
  /** `replayed`: an earlier attempt had already created the agenda. It is returned as stored and nothing was written. */
  | { action: 'created' | 'updated' | 'unchanged' | 'replayed'; agendaId: string; agenda: SessionAgenda }
  /** A dry run: the request a real push would send. `agendaId` is null when a create would generate a new one, and the saved id when a retry would reuse it. */
  | { action: 'create' | 'update' | 'replay'; dryRun: true; agendaId: string | null; request: Record<string, unknown>; stored: SessionAgenda | null };

const sameItems = (a: SessionAgendaItem[], b: SessionAgendaItem[]) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Writes the coach's approved bullets as the client's agenda for `date`.
 *
 * The client's active agenda on that date is updated in place under its own
 * `agendaId`, keeping its live note and the ticks on bullets that stay. With
 * `agendaId`, that agenda is updated instead, and moved to `date` if it sits on
 * another day. Otherwise a new agenda is created: its UUID is generated and
 * saved in `pending` before the create request.
 *
 * A saved id means an earlier create for this client and date got no answer.
 * That create is sent again under the same id before anything else, and if it
 * had arrived the first time the stored agenda comes back as `replayed`,
 * untouched, even when it has since been edited, moved or closed.
 */
export async function pushAgenda(deps: PushDeps, input: PushInput): Promise<PushResult> {
  const email = validateClientEmail(input.email);
  const date = validateDate(input.date);
  if (!Array.isArray(input.items) || input.items.length === 0) throw new AgendaError('No approved items to push');
  const newItemId = deps.newItemId ?? (() => randomUUID().slice(0, 8));
  const key = pendingAgendaKey(email, date);

  const update = async (stored: SessionAgenda): Promise<PushResult> => {
    const items = mergeApprovedItems(input.items, stored.items, newItemId);
    const request = { action: 'update', email, agendaId: stored.agendaId, revision: stored.revision, items, ...(stored.scheduledDate === date ? {} : { scheduledDate: date }) };
    if (input.dryRun) return { action: 'update', dryRun: true, agendaId: stored.agendaId, request, stored };
    if (stored.scheduledDate === date && sameItems(items, stored.items)) return { action: 'unchanged', agendaId: stored.agendaId, agenda: stored };
    const { agenda } = await agendaRequest<{ agenda: SessionAgenda }>(deps, {}, request);
    return { action: 'updated', agendaId: agenda.agendaId, agenda };
  };

  if (input.agendaId) {
    const { agenda } = await agendaRequest<{ agenda: SessionAgenda }>(deps, { email, id: input.agendaId });
    if (agenda.status !== 'active') throw new AgendaError(`Agenda ${agenda.agendaId} is ${agenda.status}; push without --agenda-id to start a new one for ${date}`);
    return update(agenda);
  }

  const createRequest = (agendaId: string) => ({ action: 'create', email, agendaId, scheduledDate: date, items: mergeApprovedItems(input.items, [], newItemId) });
  /** Sends a create whose id is already saved in `pending`. The id stays saved unless the server answers. */
  const create = async (request: ReturnType<typeof createRequest>): Promise<PushResult> => {
    const result = await agendaRequest<{ agenda: SessionAgenda; created: boolean }>(deps, {}, request).catch((error: unknown) => {
      // A 4xx is a refusal: nothing is stored under this id. No answer, a server error or an unreadable answer leaves that unknown.
      if (error instanceof AgendaError && error.status !== null && error.status >= 400 && error.status < 500) deps.pending.clear(key);
      throw error;
    });
    deps.pending.clear(key);
    return { action: result.created ? 'created' : 'replayed', agendaId: request.agendaId, agenda: result.agenda };
  };
  const refused = (status: number) => (error: unknown) => {
    if (error instanceof AgendaError && error.status === status) return null;
    throw error;
  };

  const saved = deps.pending.get(key);
  if (saved && input.dryRun) {
    const found = await agendaRequest<{ agenda: SessionAgenda }>(deps, { email, id: saved }).catch(refused(404));
    if (found) return { action: 'replay', dryRun: true, agendaId: saved, request: createRequest(saved), stored: found.agenda };
  } else if (saved) {
    // 409: the earlier create never arrived and the date now holds another agenda, which the lookup below finds.
    const result = await create(createRequest(saved)).catch(refused(409));
    if (result) return result;
  }

  const active = (await agendaRequest<{ agenda: SessionAgenda | null }>(deps, { email, date })).agenda;
  if (active) return update(active);
  if (input.dryRun) return { action: 'create', dryRun: true, agendaId: saved ?? null, request: createRequest(saved ?? '(generated at push)'), stored: null };
  // Building the request validates the bullets, so a refused list saves no id.
  const request = createRequest((deps.newAgendaId ?? randomUUID)());
  deps.pending.set(key, request.agendaId);
  return create(request);
}

export type AgendaOutcome = Pick<SessionAgenda, 'agendaId' | 'scheduledDate' | 'status' | 'revision' | 'linkedSessionId' | 'liveNote'> & {
  ticked: SessionAgendaItem[];
  unticked: SessionAgendaItem[];
};

function outcome(agenda: SessionAgenda): AgendaOutcome {
  const { agendaId, scheduledDate, status, revision, linkedSessionId, liveNote, items } = agenda;
  return { agendaId, scheduledDate, status, revision, linkedSessionId, liveNote, ticked: items.filter((item) => item.checked), unticked: items.filter((item) => !item.checked) };
}

/**
 * What the next brief or workshop needs from a client's agendas. `upcoming` is
 * each active agenda dated `today` or later: what is already approved. `past`
 * is each agenda that was closed, or whose session day has gone by, within the
 * last `days`, newest first: what was ticked, what was left, and the live
 * note. A cancelled agenda's session never happened, so it is in neither.
 */
export function agendaOutcomes(agendas: SessionAgenda[], today: string, days = 28): { upcoming: AgendaOutcome[]; past: AgendaOutcome[] } {
  const isUpcoming = (agenda: SessionAgenda) => agenda.status === 'active' && agenda.scheduledDate >= today;
  const since = addDaysToKey(today, -days);
  return {
    upcoming: agendas.filter(isUpcoming).sort((a, b) => a.scheduledDate.localeCompare(b.scheduledDate)).map(outcome),
    past: agendas.filter((agenda) => agenda.status !== 'cancelled' && !isUpcoming(agenda) && agenda.scheduledDate >= since).sort((a, b) => b.scheduledDate.localeCompare(a.scheduledDate)).map(outcome),
  };
}
