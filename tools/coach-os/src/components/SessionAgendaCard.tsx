import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { coachDay } from '../lib/dateKeys';
import { agendaReference, startBlankAgenda, type AgendaSaveState, type LiveAgenda } from '../lib/liveAgenda';
import { formatShortDate } from '../lib/todayDashboard';
import AgendaMessageLinks from './AgendaMessageLinks';
import type { OpenLedgerVideo } from './DayLedgerView';
import { ExerciseAgendaContext } from './ExerciseAgenda';
import type { LedgerDay } from '../lib/dayLedger';
import { useSessionAgendas } from './useSessionAgendas';

/**
 * The Cockpit's live-session card (issue #463), first in the rail: the
 * client's approved Session Agenda as tickable bullets, and one live note that
 * saves itself. Date pills switch between the client's active agendas. A
 * bullet's `#2 →` ticks it and drops `#2 ✓ ` into the note. Reschedule and
 * Close session work with no recording; a closed agenda stays on screen with
 * Reopen until another is picked.
 *
 * Start a note for today shows whenever no active agenda is on today's
 * Chicago date, even while another day's agenda is on screen, so an
 * unplanned visit still gets its own note.
 *
 * A bullet from Messages (issue #82) links to its message and plays its video
 * here, so a live call beside it carries on.
 *
 * `date` is the day the Cockpit opened on; the card opens on that day's
 * agenda, else the next one. `active` is true while the Cockpit is the mode on
 * screen. `onDirtyChange` hears true only while an edit is unsaved or failed;
 * `onStored` is called each time a write is stored.
 */
type Props = { children?: ReactNode; email: string; date?: string; workoutDate?: string; workouts?: Record<string, LedgerDay>; active: boolean; onDirtyChange?: (dirty: boolean) => void; onStored?: () => void; onOpenMessage?: OpenLedgerVideo };

/** The store's limit on a live note. */
export const NOTE_LIMIT = 20_000;

/** Whether the note is stored, with the way out when it is not. `savedAt` is the time of the last save seen here. */
export function AgendaSaveLine({ live, savedAt }: { live: LiveAgenda; savedAt?: string }) {
  const { save, error } = live.view();
  return (
    <p className="agenda-save" data-state={save}>
      {/* Only the words are announced; the buttons sit outside the live region. */}
      <span role="status">
        {save === 'saved' && (savedAt ? `Saved ${savedAt}` : 'Saved')}
        {(save === 'saving' || save === 'unsaved') && 'Saving…'}
        {save === 'retry' && `Not saved. ${error}`}
        {save === 'conflict' && 'Changed elsewhere.'}
      </span>
      {save === 'retry' && <> <button type="button" className="agenda-link" onClick={() => void live.retry()}>Retry now</button></>}
      {save === 'conflict' && <> <button type="button" className="agenda-link" onClick={() => live.resolve('mine')}>Keep mine</button> · <button type="button" className="agenda-link" onClick={() => live.resolve('theirs')}>Use the other</button></>}
    </p>
  );
}

const clock = () => new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

export default function SessionAgendaCard({ email, date, workoutDate, workouts, active, onDirtyChange, onStored, onOpenMessage, children }: Props) {
  const agendas = useSessionAgendas(email, date, active, onDirtyChange, onStored);
  const { selected, live } = agendas;
  const noteRef = useRef<HTMLTextAreaElement>(null);
  /** The date in the reschedule field while it is open. */
  const [moveTo, setMoveTo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState('');
  const lastSave = useRef<AgendaSaveState>('saved');
  /** The id for an agenda started here, kept across retries so a stored-but-unanswered create is found, not refused. */
  const blankId = useRef<string | null>(null);
  const agendaId = selected?.agenda.agendaId;

  useEffect(() => { setMoveTo(null); setRefused(null); setSavedAt(''); lastSave.current = 'saved'; }, [agendaId]);
  useEffect(() => {
    if (!selected) return;
    if (selected.save === 'saved' && lastSave.current !== 'saved') setSavedAt(clock());
    lastSave.current = selected.save;
  }, [selected?.save]);

  const act = async (work: () => Promise<string | null>) => {
    setBusy(true);
    setRefused(null);
    const reason = await work().catch((cause) => (cause instanceof Error ? cause.message : 'That did not work.'));
    setBusy(false);
    setRefused(reason);
    return reason === null;
  };

  const today = coachDay();
  const startNote = () => void act(async () => { agendas.add(await startBlankAgenda(email, coachDay(), blankId.current ??= crypto.randomUUID())); blankId.current = null; return null; });
  const startButton = (
    <button type="button" className="ledger-button agenda-start" data-small disabled={busy} onClick={startNote}>
      Start a note for today
    </button>
  );

  const focusLiveNote = useCallback(() => {
    const note = noteRef.current;
    if (!note) return false;
    note.focus();
    note.setSelectionRange(note.value.length, note.value.length);
    requestAnimationFrame(() => note.scrollIntoView({ block: 'nearest' }));
    return true;
  }, []);

  // Keep the same provider around the live pane even when an agenda arrives mid-call.
  const pane = (
    <ExerciseAgendaContext.Provider value={{ live, workoutDate, workouts, focusLiveNote: selected && live ? focusLiveNote : undefined, startNote: live || !agendas.loaded || busy ? undefined : startNote, noteError: refused }}>
      {children}
    </ExerciseAgendaContext.Provider>
  );

  if (!selected || !live) {
    return (
      <section className="cockpit-card cockpit-agenda" aria-label="Session agenda">
        <div className="cockpit-section">
          <h2>Session agenda</h2>
          {agendas.loaded
            ? <p className="cockpit-quiet">No approved agenda. Approve one in chat. You can also start a note to plan exercises.</p>
            : !agendas.error ? <p role="status">Loading agenda…</p> : <p className="cockpit-quiet" role="alert">{agendas.error} <button type="button" className="agenda-link" onClick={agendas.reload}>Try again</button></p>}
          {agendas.loaded && startButton}
          {refused && <p className="agenda-refused" role="alert">{refused}</p>}
        </div>
        {pane}
      </section>
    );
  }

  const { agenda } = selected;
  const closed = agenda.status !== 'active';
  const ticked = agenda.items.filter((item) => item.checked).length;
  const todayOpen = agendas.choices.some((choice) => choice.status === 'active' && choice.scheduledDate === today);

  /** Ticks the bullet and puts its reference on a line of its own at the end of the note, with the cursor after it. */
  const reference = (itemId: string, position: number) => {
    const note = agenda.liveNote;
    const next = `${note}${note && !note.endsWith('\n') ? '\n' : ''}${agendaReference(position)}`;
    // A note at the store's limit takes the tick alone; a longer one would be refused whole.
    if (next.length > NOTE_LIMIT) {
      if (!agenda.items.find((item) => item.id === itemId)?.checked) live.toggle(itemId);
      setRefused('The note is full, so the bullet was ticked only.');
      return;
    }
    setRefused(null);
    live.setNote(next);
    // The tick saves at once and carries the note with it, in one write.
    if (!agenda.items.find((item) => item.id === itemId)?.checked) live.toggle(itemId);
    requestAnimationFrame(() => {
      noteRef.current?.focus();
      noteRef.current?.setSelectionRange(next.length, next.length);
    });
  };

  return (
    <section className="cockpit-card cockpit-agenda" aria-label="Session agenda">
      <div className="cockpit-section agenda-bullets">
        <div className="agenda-head">
          <h2>Session agenda</h2>
          <span className="agenda-dates" role="group" aria-label="Agenda date">
            {agendas.choices.length > 1
              ? agendas.choices.map((choice) => (
                <button key={choice.agendaId} type="button" className="agenda-date" aria-pressed={choice.agendaId === agenda.agendaId} disabled={busy} onClick={() => agendas.select(choice.agendaId)}>
                  {formatShortDate(choice.scheduledDate)}
                </button>
              ))
              : <span className="agenda-date" data-only>{formatShortDate(agenda.scheduledDate)}</span>}
          </span>
        </div>
        {workoutDate && workoutDate !== agenda.scheduledDate && <p className="cockpit-quiet">
          Agenda for {formatShortDate(agenda.scheduledDate)} · Viewing the {formatShortDate(workoutDate)} workout
        </p>}
        {agenda.items.length > 0 && (
          <ol className="agenda-items" aria-label={`Agenda bullets, ${ticked} of ${agenda.items.length} ticked`}>
            {agenda.items.map((item, index) => (
              <li key={item.id} data-checked={item.checked || undefined}>
                <label>
                  <input type="checkbox" checked={item.checked} onChange={() => live.toggle(item.id)} />
                  <span className="agenda-text"><b>{index + 1}</b> {item.text}{item.tag && <> <small>{item.tag}</small></>}</span>
                </label>
                {item.message && <AgendaMessageLinks email={email} text={item.text} message={item.message} onOpenMessage={onOpenMessage} />}
                <button type="button" className="agenda-ref" aria-label={`Tick bullet ${index + 1} and add it to the note`} title={`Tick and add ${agendaReference(index + 1).trim()} to the note`} onClick={() => reference(item.id, index + 1)}>
                  #{index + 1} →<span> note</span>
                </button>
              </li>
            ))}
          </ol>
        )}
        {!todayOpen && startButton}
      </div>

      {pane}
      <div className="cockpit-section agenda-note">
        <h2><label htmlFor={`live-note-${agenda.agendaId}`}>Live note</label></h2>
        <textarea
          id={`live-note-${agenda.agendaId}`}
          ref={noteRef}
          rows={4}
          maxLength={NOTE_LIMIT}
          value={agenda.liveNote}
          placeholder="Type as the session goes. It saves by itself."
          onChange={(event) => live.setNote(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing && !event.repeat && !(event.metaKey || event.ctrlKey || event.altKey)) {
              event.stopPropagation();
              event.currentTarget.blur();
            }
          }}
          onBlur={() => void live.flush()}
        />
        <div className="agenda-foot">
          <AgendaSaveLine live={live} savedAt={savedAt} />
          {closed ? (
            <p className="agenda-actions">
              {agenda.status === 'closed' ? <>Closed. <a className="agenda-link" href={agenda.linkedSessionId
                ? `?view=sessions&session=${encodeURIComponent(agenda.linkedSessionId)}&tab=closeout`
                : `?view=sessions&agenda=${encodeURIComponent(agenda.agendaId)}`}>Open closeout →</a></> : 'Cancelled.'} <button type="button" className="agenda-link" disabled={busy} onClick={() => void act(() => live.change({ status: 'active' }))}>Reopen</button>
            </p>
          ) : moveTo === null ? (
            <p className="agenda-actions">
              <button type="button" className="agenda-link" disabled={busy} onClick={() => { setRefused(null); setMoveTo(agenda.scheduledDate); }}>Reschedule</button>
              {' · '}
              <button type="button" className="agenda-link" disabled={busy} onClick={() => void act(() => live.change({ status: 'closed' }))}>Close session</button>
            </p>
          ) : (
            <p className="agenda-actions">
              <input type="date" aria-label="New session date" value={moveTo} onChange={(event) => setMoveTo(event.target.value)} />
              <button type="button" className="agenda-link" disabled={busy || !moveTo || moveTo === agenda.scheduledDate} onClick={() => void act(() => live.change({ scheduledDate: moveTo })).then((moved) => { if (moved) setMoveTo(null); })}>Move</button>
              {' · '}
              <button type="button" className="agenda-link" disabled={busy} onClick={() => { setMoveTo(null); setRefused(null); }}>Cancel</button>
            </p>
          )}
        </div>
        {selected.otherNote !== null && (
          <div className="agenda-other">
            <p>The other note:</p>
            <p role="note" aria-label="The other note">{selected.otherNote || '(empty)'}</p>
          </div>
        )}
        {refused && <p className="agenda-refused" role="alert">{refused}</p>}
      </div>
    </section>
  );
}
