import { useEffect, useRef, useState } from 'react';
import { CLIENT_FILE_SECTIONS } from '../lib/clientFilesSchema';
import { workshopSnippet } from '../lib/sessionCloseoutSnippet';
import { fetchAgendasOn } from '../lib/liveAgenda';
import type { Closeout } from '../lib/sessionCloseout';
import type { SessionAgenda } from '../lib/sessionAgendaStore';
import type { SessionPromise } from '../lib/sessionPromiseStore';
import { formatShortDate } from '../lib/todayDashboard';

/** One closeout: a recording session, or a closed agenda with no recording. */
export type CloseoutTarget = { sessionId: string; date: string } | { agendaId: string };

type Props = {
  email: string;
  clientName: string;
  target: CloseoutTarget;
  /** False while another mode covers Session Review; coming back reads the closeout again. */
  active: boolean;
  /** Changes when something the closeout reads from was saved (the session's revision, a Cockpit agenda write): read it again, keeping what is typed. */
  refresh?: string;
  /** How many promises still wait on a decision, for the tab's count. */
  onWaiting?: (count: number) => void;
  /** An agenda was linked from here, so Session history's agenda-only list is out of date. */
  onLinked?: () => void;
};

// Below 520px (a phone) every action is at least 44px tall to tap.
const buttonClass = 'rounded-lg border border-coach-border bg-coach-card px-2.5 py-1 text-xs font-semibold text-coach-ink shadow-sm transition hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:cursor-not-allowed disabled:opacity-45 max-[520px]:min-h-11 max-[520px]:min-w-11';
const primaryClass = 'rounded-lg bg-coach-accent px-2.5 py-1 text-xs font-semibold text-white shadow-sm transition hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:cursor-not-allowed disabled:opacity-45 max-[520px]:min-h-11 max-[520px]:min-w-11';
const linkClass = 'text-xs font-semibold text-coach-accent underline hover:text-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-45 max-[520px]:inline-flex max-[520px]:min-h-11 max-[520px]:min-w-11 max-[520px]:items-center max-[520px]:justify-center';
const fieldClass = 'block w-full rounded-lg border border-coach-border bg-coach-card px-2.5 py-1.5 text-sm text-coach-ink outline-none focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20';

const statusPill: Record<SessionPromise['status'], [string, string]> = {
  proposed: ['To decide', 'bg-emerald-50 text-emerald-800'],
  queued: ['Queued', 'bg-coach-accent-soft text-coach-accent'],
  declined: ['Declined', 'bg-coach-surface text-coach-muted'],
};

const sourceLabel: Record<SessionPromise['source'], string> = {
  notes: 'notes', recap: 'recap', dictation: 'dictation', live_note: 'your live note', manual: 'added by you', agent: 'added by the nightly job',
};

async function readError(response: Response) {
  const payload = await response.json().catch(() => null) as { error?: unknown } | null;
  return typeof payload?.error === 'string' ? payload.error : `Request failed (HTTP ${response.status})`;
}

function clock(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/**
 * The private Coach Closeout (issue #465, mock A): what the agenda covered and
 * the live note, the promises found in the session with Queue, Edit and
 * Decline, client-file lines for the nightly job to write, and a handoff
 * snippet for an agent thread. Every write goes to `/api/session-closeout` on
 * this machine. Nothing here touches the recap, so deciding after publishing
 * never reopens publication.
 *
 * Mount it with a `key` per client and target: everything typed or shown
 * belongs to one closeout, and a new target starts clean.
 */
export default function SessionCloseoutPanel({ email, clientName, target, active, refresh = '', onWaiting, onLinked }: Props) {
  const ids = 'sessionId' in target ? { sessionId: target.sessionId } : { agendaId: target.agendaId };
  const [closeout, setCloseout] = useState<Closeout | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [held, setHeld] = useState<Record<string, string>>({});
  /** The promise being reworded, and the revision it had when editing began, so a newer change is never overwritten unseen. */
  const [editing, setEditing] = useState<{ id: string; text: string; revision: number } | null>(null);
  const [adding, setAdding] = useState('');
  const [note, setNote] = useState<{ text: string; section: string }>({ text: '', section: 'Open threads' });
  const [snippet, setSnippet] = useState<{ text: string; copied: boolean } | null>(null);
  /** Unlinked agendas on the session's saved day; `date` is the day they were read for. */
  const [candidates, setCandidates] = useState<{ date: string; list: SessionAgenda[]; failed: boolean } | null>(null);
  /** Only the newest read may land, and nothing lands after unmount. */
  const readRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  async function call<T = unknown>(body: Record<string, unknown>): Promise<T> {
    const response = await fetch('/api/session-closeout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, ...body }) });
    if (!response.ok) throw new Error(await readError(response));
    return response.json() as Promise<T>;
  }

  /** Reads the closeout again. A good read clears a read error; `keepError` keeps a refused write's message on screen. */
  async function load(keepError = false) {
    const read = ++readRef.current;
    const current = () => mountedRef.current && readRef.current === read;
    try {
      const { closeout: value } = await call<{ closeout: Closeout }>({ action: 'detect', ...ids });
      if (!current()) return;
      setCloseout(value);
      setSnippet(null);
      if (!keepError) setError('');
      // An edit whose promise was decided meanwhile is over; a later Restore starts fresh.
      setEditing((current) => (current && value.promises.some((promise) => promise.promiseId === current.id && promise.status === 'proposed') ? current : null));
      onWaiting?.(value.promises.filter((promise) => promise.status === 'proposed').length);
      // Candidates are read for the day the server holds now, so a corrected date never offers the old day's agendas.
      const day = value.date ?? ('sessionId' in target ? target.date : null);
      if ('sessionId' in target && !value.anchors.agendaId && day) {
        setCandidates((shown) => (shown?.date === day ? shown : null));
        const onDay = await fetchAgendasOn(email, day).then((list) => ({ list, failed: false }), () => ({ list: [], failed: true }));
        if (current()) setCandidates({ date: day, list: onDay.list.filter((agenda) => agenda.status !== 'cancelled' && !agenda.linkedSessionId), failed: onDay.failed });
      } else setCandidates(null);
    } catch (reason) {
      if (!current()) return;
      setError(reason instanceof Error ? reason.message : 'The closeout could not load.');
      // A picker cleared for a retry shows its Retry again rather than waiting forever.
      if ('sessionId' in target) setCandidates((shown) => shown ?? { date: target.date, list: [], failed: true });
    }
  }

  useEffect(() => {
    if (active) void load();
  }, [active, refresh]);

  /** Runs one write, then reads the closeout again, also after a refusal (a stale revision needs the newer one). */
  async function act(run: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    let refused = false;
    try { await run(); } catch (reason) {
      refused = true;
      if (mountedRef.current) setError(reason instanceof Error ? reason.message : 'That did not save.');
    }
    if (mountedRef.current) { await load(refused); setBusy(false); }
  }

  if (!closeout) {
    return error
      ? <div role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error} <button type="button" onClick={() => { setError(''); void load(); }} className="font-bold underline">Retry</button></div>
      : <div role="status" className="mt-4 rounded-xl border border-coach-border bg-coach-card p-6 text-center text-sm text-coach-muted">Reading the session for promises…</div>;
  }

  const { agenda, session, promises, passages, triage, fileNotes, legacyItems } = closeout;
  const openCount = triage.open + triage.snoozed;
  // Candidates belong to one day: hidden as soon as the saved date moves, until they are read for the new one.
  const savedDay = 'sessionId' in target ? target.date : closeout.date;
  const shownCandidates = candidates && candidates.date === closeout.date && candidates.date === savedDay ? candidates : null;
  const queue = (promise: SessionPromise) => act(async () => {
    const { result } = await call<{ result: { action: string } }>({ action: 'queue', promiseId: promise.promiseId });
    setHeld((current) => {
      const { [promise.promiseId]: _old, ...rest } = current;
      return result.action === 'held' ? { ...rest, [promise.promiseId]: `Held: ${triage.cap} follow-ups are open. Decide one on the follow-ups page, then queue this.` } : rest;
    });
  });
  const ticked = (items: SessionAgenda['items']) => (items.length ? ` · ${items.filter((item) => item.checked).length} of ${items.length} ticked` : '');

  return (
    <section aria-label="Closeout" className="mt-4 rounded-xl border border-coach-border bg-coach-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 font-bold text-coach-ink">Closeout<span className="rounded-full bg-violet-100 px-2 py-0.5 text-[11px] font-semibold text-violet-800">Private</span></h2>
          <p className="mt-0.5 text-xs text-coach-muted">
            {closeout.date ? `${formatShortDate(closeout.date)} · ` : ''}Independent of the recap{session ? ` (recap ${session.recapApproved ? 'approved' : 'not approved yet'})` : ', no recording'}. Nothing here reopens publication.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-xs font-semibold text-coach-ink">Follow-ups open {openCount} of {triage.cap}</span>
          <span aria-hidden="true" className="inline-block h-1.5 w-24 overflow-hidden rounded bg-coach-border"><span className={`block h-full ${triage.room === 0 ? 'bg-red-500' : 'bg-amber-500'}`} style={{ width: `${Math.min(100, (openCount / triage.cap) * 100)}%` }} /></span>
          <button type="button" className={buttonClass} onClick={async () => {
            const text = workshopSnippet({ clientName, clientEmail: email, date: closeout.date, sessionTitle: session?.title ?? null, items: agenda?.items ?? [], liveNote: agenda?.liveNote ?? '', promises });
            const copied = await (navigator.clipboard?.writeText(text).then(() => true, () => false) ?? Promise.resolve(false));
            if (mountedRef.current) setSnippet({ text, copied });
          }}>Workshop this session</button>
        </div>
      </div>
      {error && <p role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">{error}</p>}
      {notice && <p role="status" className="mt-3 rounded-lg border border-coach-border bg-coach-surface px-3 py-2 text-xs text-coach-ink">{notice}</p>}
      {snippet && <section aria-label="Workshop snippet" className="mt-3">
        <p role="status" className="text-xs text-coach-muted">{snippet.copied ? 'Copied. Paste it into an agent thread to think the session through.' : 'Copying was not allowed here. Select the text below and copy it.'}</p>
        <pre className="mt-1 select-all whitespace-pre-wrap rounded-lg bg-coach-ink p-3 font-mono text-xs leading-5 text-coach-surface">{snippet.text}</pre>
      </section>}

      <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
        <section aria-label="Agenda and live note" className="self-start rounded-xl border border-coach-border p-3">
          {agenda ? <>
            <h3 className="text-sm font-bold text-coach-ink">Agenda{ticked(agenda.items)}</h3>
            {agenda.items.length > 0 && <ul className="mt-2 space-y-1 text-sm">{agenda.items.map((item) => <li key={item.id} className={item.checked ? 'text-coach-ink' : 'text-coach-muted'}><span aria-hidden="true" className={item.checked ? 'font-bold text-emerald-700' : ''}>{item.checked ? '✓' : '○'}</span> <span className="sr-only">{item.checked ? 'Ticked: ' : 'Not ticked: '}</span>{item.text}</li>)}</ul>}
            <h3 className="mt-3 text-sm font-bold text-coach-ink">Live note</h3>
            {agenda.liveNote.trim() ? <p role="note" aria-label="Live note" className="mt-1 whitespace-pre-wrap rounded-lg border border-coach-border bg-coach-surface p-2 font-mono text-xs leading-5 text-coach-ink">{agenda.liveNote}</p> : <p className="mt-1 text-xs text-coach-muted">No live note was typed.</p>}
          </> : <>
            <h3 className="text-sm font-bold text-coach-ink">No agenda linked</h3>
            {shownCandidates === null && 'sessionId' in target && <p role="status" className="mt-1 text-xs text-coach-muted">Looking for agendas on this day…</p>}
            {shownCandidates?.failed && <p role="alert" className="mt-1 text-xs text-red-800">The agendas on this day could not load. <button type="button" className={linkClass} onClick={() => { setCandidates(null); void load(); }}>Retry</button></p>}
            {shownCandidates && !shownCandidates.failed && shownCandidates.list.length === 0 && <p className="mt-1 text-xs text-coach-muted">No unlinked agenda on this session's day.</p>}
            {shownCandidates && shownCandidates.list.length > 0 && <p className="mt-1 text-xs text-coach-muted">{shownCandidates.list.length === 1 ? 'One agenda on this day has no recording.' : `${shownCandidates.list.length} agendas on this day have no recording. Pick the one this recording belongs to.`} Linking brings its live note and promises into this closeout.</p>}
            {shownCandidates?.list.map((candidate) => <article key={candidate.agendaId} aria-label={`Agenda for ${formatShortDate(candidate.scheduledDate)}`} className="mt-2 rounded-lg border border-coach-border p-2 text-xs">
              <p className="font-semibold text-coach-ink">{formatShortDate(candidate.scheduledDate)} · {candidate.items.length} {candidate.items.length === 1 ? 'bullet' : 'bullets'} · {candidate.status}</p>
              {candidate.items.map((item) => <p key={item.id} className="text-coach-muted"><span aria-hidden="true">{item.checked ? '✓' : '○'}</span><span className="sr-only">{item.checked ? 'Ticked: ' : 'Not ticked: '}</span> {item.text}</p>)}
              {candidate.liveNote.trim() && <p className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap text-coach-muted">Note: {candidate.liveNote.trim()}</p>}
              <button type="button" disabled={busy} className={`${buttonClass} mt-2`} onClick={() => void act(async () => {
                // `sameDay`: the server refuses the link if the session's saved date has moved off this agenda's day.
                const response = await fetch('/api/session-agenda', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'link', email, agendaId: candidate.agendaId, revision: candidate.revision, sessionId: 'sessionId' in target ? target.sessionId : null, sameDay: true }) });
                if (!response.ok) throw new Error(await readError(response));
                onLinked?.();
              })}>Link this agenda</button>
            </article>)}
          </>}
        </section>

        <div className="space-y-4">
          <section aria-label="Promises">
            <h3 className="text-sm font-bold text-coach-ink">Promises</h3>
            {promises.length === 0 && <p className="mt-1 text-xs text-coach-muted">No promises found in this session. Add one if you made it.</p>}
            <ul className="mt-1 divide-y divide-coach-border/60">
              {promises.map((promise) => {
                const [label, pill] = statusPill[promise.status];
                const passage = passages[promise.promiseId];
                const isEditing = promise.status === 'proposed' && editing?.id === promise.promiseId;
                return <li key={promise.promiseId} data-status={promise.status} className="py-2">
                  {isEditing
                    ? <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); if (editing.text.trim()) void act(async () => { await call({ action: 'edit', promiseId: promise.promiseId, revision: editing.revision, text: editing.text }); setEditing(null); }); }}>
                      <input aria-label="Promise text" autoFocus disabled={busy} value={editing.text} onKeyDown={(event) => { if (event.key === 'Escape') setEditing(null); }} onChange={(event) => setEditing({ ...editing, text: event.target.value })} className={`${fieldClass} max-w-md flex-1`} />
                      <button type="submit" disabled={busy || !editing.text.trim() || promise.revision !== editing.revision} className={primaryClass}>Save</button>
                      <button type="button" disabled={busy} className={buttonClass} onClick={() => setEditing(null)}>Cancel</button>
                      {promise.revision !== editing.revision && <p role="alert" className="w-full text-xs text-amber-900">Changed since you started: now “{promise.text}”. <button type="button" disabled={busy} className={linkClass} onClick={() => setEditing({ ...editing, revision: promise.revision })}>Keep mine</button> or Cancel to use it.</p>}
                    </form>
                    : <div className="flex flex-wrap items-start justify-between gap-2">
                      <span className={`text-sm font-semibold ${promise.status === 'declined' ? 'font-medium text-coach-muted line-through' : 'text-coach-ink'}`}>{promise.text}</span>
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${pill}`}>{label}</span>
                    </div>}
                  {promise.status !== 'declined' && <p className="mt-1 border-l-2 border-coach-border pl-2 text-xs text-coach-muted">{promise.evidence ? `“${promise.evidence}” · ` : ''}{sourceLabel[promise.source]}</p>}
                  {passage && promise.status !== 'declined' && <p className="mt-1 border-l-2 border-coach-highlight pl-2 text-xs text-coach-muted"><span className="font-semibold text-coach-ink">{passage.speaker || 'Transcript'} at {clock(passage.start)}:</span> “{passage.text}”</p>}
                  {promise.status === 'proposed' && triage.room === 0 && held[promise.promiseId] && <p role="status" className="mt-1 rounded bg-amber-50 px-2 py-1 text-xs text-amber-900">{held[promise.promiseId]}</p>}
                  {!isEditing && <div className="mt-1.5 flex flex-wrap gap-2">
                    {promise.status === 'proposed' && <>
                      <button type="button" disabled={busy} className={primaryClass} onClick={() => void queue(promise)}>Queue</button>
                      <button type="button" disabled={busy} className={buttonClass} onClick={() => setEditing({ id: promise.promiseId, text: promise.text, revision: promise.revision })}>Edit</button>
                      <button type="button" disabled={busy} className={buttonClass} onClick={() => void act(() => call({ action: 'decline', promiseId: promise.promiseId, revision: promise.revision }))}>Decline</button>
                    </>}
                    {promise.status === 'declined' && <button type="button" disabled={busy} className={linkClass} onClick={() => void act(() => call({ action: 'restore', promiseId: promise.promiseId, revision: promise.revision }))}>Restore</button>}
                  </div>}
                </li>;
              })}
            </ul>
            <form className="mt-2 flex flex-wrap gap-2" onSubmit={(event) => {
              event.preventDefault();
              const text = adding.trim();
              if (text) void act(async () => {
                const { created, promise } = await call<{ created: boolean; promise: SessionPromise }>({ action: 'propose', ...ids, text });
                setAdding('');
                if (!created) setNotice(`Already in this closeout as “${promise.text}” (${statusPill[promise.status][0].toLowerCase()}).`);
              });
            }}>
              <input aria-label="New promise" disabled={busy} value={adding} onChange={(event) => setAdding(event.target.value)} placeholder="Add a promise you made" className={`${fieldClass} max-w-md flex-1`} />
              <button type="submit" disabled={busy || !adding.trim()} className={buttonClass}>Add</button>
            </form>
            {legacyItems.length > 0 && <div className="mt-3 rounded-lg border border-dashed border-coach-border p-2 text-xs text-coach-muted">
              <p className="font-semibold text-coach-ink">Already on the follow-ups page from before</p>
              {legacyItems.map((item) => <p key={item.key}>{item.title} · {item.outcome ?? item.state}</p>)}
              <p className="mt-1 text-coach-muted">Decline a promise above that one of these already covers.</p>
            </div>}
          </section>

          <section aria-label="Client file">
            <h3 className="text-sm font-bold text-coach-ink">Client file</h3>
            <p className="text-xs text-coach-muted">Lines go to the private note queue. The nightly job writes them into the file; Coach OS never edits it.</p>
            <ul className="mt-1 space-y-1">
              {fileNotes.map((line) => <li key={line.key} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-violet-300 px-2 py-1.5 text-sm text-coach-ink">
                <span>{line.text} <span className="text-xs text-coach-muted">→ {line.section}</span></span>
                <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${line.appliedOn ? 'bg-emerald-100 text-emerald-800' : 'bg-coach-accent-soft text-coach-accent'}`}>{line.appliedOn ? `In the file ${formatShortDate(line.appliedOn)}` : 'Queued'}</span>
              </li>)}
            </ul>
            <form className="mt-2 grid gap-2 sm:grid-cols-[minmax(0,1fr)_170px_auto]" onSubmit={(event) => { event.preventDefault(); if (note.text.trim()) void act(async () => {
              const { action } = await call<{ action: string }>({ action: 'note', ...ids, text: note.text, section: note.section });
              setNote((current) => ({ ...current, text: '' }));
              if (action === 'exists') setNotice('That line is already queued for the client file.');
            }); }}>
              <input aria-label="Client file line" disabled={busy} value={note.text} onChange={(event) => setNote({ ...note, text: event.target.value })} placeholder="A line for the client file" className={fieldClass} />
              <select aria-label="Client file section" disabled={busy} value={note.section} onChange={(event) => setNote({ ...note, section: event.target.value })} className={fieldClass}>
                {CLIENT_FILE_SECTIONS.map((section) => <option key={section} value={section}>{section}</option>)}
              </select>
              <button type="submit" disabled={busy || !note.text.trim()} className={buttonClass}>Queue note</button>
            </form>
          </section>
        </div>
      </div>
    </section>
  );
}
