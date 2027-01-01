import { useEffect, useRef, useState } from 'react';
import { laterDay } from '../../../../src/lib/messageLater';
import { appointmentClock, type Appointment } from '../../../../src/lib/appointmentTime';
import CommunicationPanel, { type LaterTask } from '../../../../src/components/dashboard/CommunicationPanel';
import CoachDialog from './CoachDialog';
import { addDaysToKey, coachDay, coachTimeZone } from '../lib/dateKeys';

type Props = {
  clientName: string;
  email: string;
  onOpenBuild: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenWorkout?: (date: string, context: string, label?: string) => void;
  focusMessage?: { conversationId: string; messageId?: string; revision: number } | null;
  /** Whether Messages is the mode on screen, and how many agenda writes the page has stored. */
  active: boolean;
  agendaSaves: number;
};

/**
 * The client's Messages mode (`?view=messages`): the shared Communication
 * panel. ClientSpace mounts it only once Messages is opened, because the panel
 * fetches the thread and marks client messages read. It stays mounted behind the
 * other modes, so it reads again on return after an agenda was written.
 */
export default function ClientMessages({ clientName, email, onOpenBuild, onDirtyChange, onOpenWorkout, focusMessage, active, agendaSaves }: Props) {
  const [later, setLater] = useState<LaterTask | null>(null);
  const seenSaves = useRef(agendaSaves);
  const [refreshKey, setRefreshKey] = useState(0);
  useEffect(() => {
    if (!active || seenSaves.current === agendaSaves) return;
    seenSaves.current = agendaSaves;
    setRefreshKey(key => key + 1);
  }, [active, agendaSaves]);
  return <div className="mx-auto max-w-6xl px-4 py-6">
    <header className="mb-3 flex items-center justify-between gap-4">
      <div><h1 className="text-2xl font-bold tracking-tight text-gray-900">{clientName}</h1><p className="text-sm text-gray-600">Messages</p></div>
      <button onClick={onOpenBuild} className="rounded-md border border-gray-300 bg-white px-3 py-2 text-sm font-semibold text-gray-800">Open plan →</button>
    </header>
    {later && <LaterDialog task={later} email={email} clientName={clientName} onClose={() => setLater(null)} />}
    <CommunicationPanel onLater={setLater} refreshKey={refreshKey} endpoint={`/api/client-communication?email=${encodeURIComponent(email)}`} coach clientName={clientName} onDirtyChange={onDirtyChange} onOpenWorkout={onOpenWorkout} focusMessage={focusMessage} />
  </div>;
}

type Booked = { id: string; date: string; label: string };

/** The client's next booked sessions, soonest first, in the coach's time zone. */
async function bookedSessions(email: string, signal: AbortSignal): Promise<Booked[]> {
  const response = await fetch(`/api/appointments?${new URLSearchParams({ email })}`, { signal });
  if (!response.ok) throw new Error();
  const { appointments } = await response.json() as { appointments: Appointment[] };
  const timeZone = coachTimeZone();
  const time = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' });
  return appointments.map(({ id, startsAt }) => {
    const { date } = appointmentClock(timeZone).local(startsAt);
    return { id, date, label: `${laterDay(date)}, ${time.format(startsAt * 1000)}` };
  });
}

/** The day and the words for Reply later or Discuss next session (issue #82). */
function LaterDialog({ task, email, clientName, onClose }: { task: LaterTask; email: string; clientName: string; onClose: () => void }) {
  const discuss = task.kind === 'discuss';
  const today = coachDay();
  const [text, setText] = useState(task.text.slice(0, 120));
  const [date, setDate] = useState(discuss ? '' : addDaysToKey(today, 1));
  /** The booked session picked, or '' for another date. */
  const [session, setSession] = useState('');
  const [booked, setBooked] = useState<Booked[] | null>(discuss ? null : []);
  const [scheduleError, setScheduleError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const title = discuss ? 'Discuss next session' : 'Reply later';

  useEffect(() => {
    if (!discuss) return;
    const controller = new AbortController();
    bookedSessions(email, controller.signal).then(
      sessions => { setBooked(sessions); if (sessions[0]) { setSession(sessions[0].id); setDate(sessions[0].date); } },
      () => { if (!controller.signal.aborted) { setBooked([]); setScheduleError(true); } },
    );
    return () => controller.abort();
  }, [discuss, email]);

  const matches = !session && booked ? booked.filter(entry => entry.date === date) : [];
  const needsSession = matches.length > 1;
  const canSave = !busy && !!date && !!text.trim() && !needsSession;

  async function save() {
    if (!canSave) return;
    setBusy(true);
    setError('');
    try {
      const appointmentId = session || (matches.length === 1 ? matches[0].id : undefined);
      await task.save({ text: text.trim(), date, ...(appointmentId ? { appointmentId } : {}) });
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save.');
      setBusy(false);
    }
  }

  const field = 'block w-full rounded border border-coach-border bg-coach-surface p-2';
  return <CoachDialog aria-label={title} onClose={() => { if (!busy) onClose(); }}>
    <form className="grid gap-4 p-5" onSubmit={event => { event.preventDefault(); void save(); }}>
      <h2 className="font-bold">{title} · {clientName}</h2>
      {booked === null ? <p role="status">Loading sessions…</p> : <>
        {booked.length > 0 && <label>Session<select className={field} value={session} onChange={event => {
          setSession(event.target.value);
          setDate(booked.find(entry => entry.id === event.target.value)?.date ?? '');
        }}>
          {booked.map((entry, index) => <option key={entry.id} value={entry.id}>{entry.label}{index ? '' : ' (next)'}</option>)}
          <option value="">Another date…</option>
        </select></label>}
        {discuss && !booked.length && <p>{scheduleError ? 'The schedule could not load.' : 'No session is booked.'} Choose a date.</p>}
        {!session && <label>{discuss ? 'Session date' : 'Due date'}<input type="date" required className={field} min={today} max={discuss ? undefined : addDaysToKey(today, 30)} value={date} onChange={event => setDate(event.target.value)} /></label>}
        {needsSession && <p role="status">More than one session is booked that day. Choose a session above.</p>}
      </>}
      <label>{discuss ? 'Agenda bullet' : 'Follow-up'}<textarea required className={field} maxLength={120} value={text} onChange={event => setText(event.target.value)} /></label>
      <p className="text-xs text-coach-muted">Private. {clientName} is not told.</p>
      {error && <p role="alert">{error}</p>}
      <div className="flex justify-end gap-3">
        <button type="button" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="submit" className="ledger-button" data-primary disabled={!canSave}>{discuss ? 'Add to agenda' : 'Save follow-up'}</button>
      </div>
    </form>
  </CoachDialog>;
}
