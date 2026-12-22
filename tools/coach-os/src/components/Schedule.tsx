import { useState } from 'react';
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { appointmentClock, type Appointment } from '../../../../src/lib/appointmentTime';
import { useAppointments } from '../../../../src/lib/useAppointments';
import { addDaysToKey, weekStartOf } from '../lib/dateKeys';
import type { SessionClientListing } from '../lib/sessionClientRegistry';
import { formatMonthDay, formatShortDate, workspaceHref } from '../lib/todayDashboard';
import AppointmentDialog, { type Editor } from './AppointmentDialog';

type Props = {
  clients: SessionClientListing[];
  timeZone: string;
  today: string;
  initialDate: string;
  preferredClient?: string;
};

export default function Schedule({ clients, timeZone, today, initialDate, preferredClient }: Props) {
  const [date, setDate] = useState(initialDate);
  const [editor, setEditor] = useState<Editor>();
  const [notice, setNotice] = useState('');
  const week = weekStartOf(date);
  const days = Array.from({ length: 7 }, (_, i) => addDaysToKey(week, i));
  const { appointments, error, reload } = useAppointments<Appointment>(`/api/appointments?week=${week}`);
  const names = Object.fromEntries(clients.map(client => [client.email, client.name]));
  const clock = appointmentClock(timeZone);
  const time = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' });
  const navigate = (key: string) => {
    setNotice('');
    setDate(key);
    const url = new URL(window.location.href);
    url.searchParams.set('date', key);
    window.history.replaceState(null, '', url);
  };
  const book = (day: string) => setEditor({ action: 'create', day });

  return <div className="today-workspace">
    <header className="today-header flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1>Schedule</h1>
        <p className="today-lede">All times in {timeZone}</p>
      </div>
      <button className="ledger-button gap-1" data-primary disabled={!clients.length}
        onClick={() => book(date < today ? today : date)}><Plus size={16} aria-hidden="true" /> New session</button>
    </header>

    <div className="today-panel overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-coach-border px-4 py-3 text-sm">
        <button className="ledger-button" aria-label="Previous week" onClick={() => navigate(addDaysToKey(week, -7))}><ChevronLeft size={16} /></button>
        <strong>{formatMonthDay(week)} to {formatMonthDay(days[6]!)}, {days[6]!.slice(0, 4)}</strong>
        <button className="ledger-button" aria-label="Next week" onClick={() => navigate(addDaysToKey(week, 7))}><ChevronRight size={16} /></button>
        <button className="ledger-button" onClick={() => navigate(today)}>Today</button>
        <input type="date" aria-label="Go to date" className="ledger-button sm:ml-auto" value={date} onChange={event => {
          if (event.target.value) navigate(event.target.value);
        }} />
      </div>
      {!clients.length && <p className="p-4 text-sm">Add a client on Today to start booking sessions.</p>}
      {notice && <p role="status" className="bg-coach-accent-soft px-4 py-2 text-sm font-semibold text-coach-accent">{notice}</p>}
      {error ? <p role="alert" className="p-4 text-sm">{error} <button className="ledger-button" onClick={reload}>Try again</button></p>
        : !appointments ? <p role="status" className="p-4 text-sm">Loading schedule…</p>
        : <div className="divide-y divide-coach-border">
          {days.map(day => {
            const sessions = appointments.filter(row => clock.local(row.startsAt).date === day);
            return <section key={day} aria-label={formatShortDate(day)}
              className="grid gap-2 px-4 py-3 sm:grid-cols-[9rem_1fr] sm:gap-5 sm:px-5 sm:py-4">
              <div className="flex items-baseline justify-between gap-2 sm:block">
                <h3 className={`text-sm font-bold ${day === today ? 'text-coach-accent' : ''}`}>
                  {formatShortDate(day)}
                  {day === today && <span className="ml-2 rounded bg-coach-accent-soft px-1 py-0.5 text-xs">Today</span>}
                </h3>
                {day >= today && clients.length > 0 && <button className="mt-1 cursor-pointer text-xs font-semibold text-coach-accent hover:underline"
                  aria-label={`Book ${formatShortDate(day)}`} onClick={() => book(day)}>+ Book</button>}
              </div>
              {sessions.length === 0 ? <p className="self-center text-sm text-coach-muted">No sessions</p>
                : <ul className="divide-y divide-coach-border">
                  {sessions.map(row => {
                    const cancelled = row.status === 'cancelled';
                    const started = row.startsAt * 1000 <= Date.now();
                    const duration = (row.endsAt - row.startsAt) / 60;
                    const name = names[row.clientEmail] ?? row.clientEmail;
                    return <li key={row.id} className="flex flex-wrap items-center gap-x-5 gap-y-2 py-3 first:pt-0 last:pb-0">
                      <div className="min-w-40 text-sm">
                        <time className={`block font-semibold tabular-nums ${cancelled ? 'line-through' : ''}`} dateTime={new Date(row.startsAt * 1000).toISOString()}>
                          {time.formatRange(row.startsAt * 1000, row.endsAt * 1000)}
                        </time>
                        <span className="text-xs text-coach-muted">{duration} min{row.timeZone !== timeZone && ` · Booked in ${row.timeZone}`}</span>
                      </div>
                      <div className="min-w-0 flex-1 basis-40 text-sm">
                        <a className="font-bold text-coach-accent hover:underline [overflow-wrap:anywhere]" href={workspaceHref(row.clientEmail, undefined, day)}>{name}</a>
                        <p className="text-xs text-coach-muted">
                          {row.seriesId ? `Weekly · ${row.seriesIndex + 1} of ${row.seriesLength}` : 'One-off'}
                          {row.exception && !cancelled ? ' · Moved' : ''}
                        </p>
                      </div>
                      {cancelled ? <strong className="text-sm text-coach-muted">Cancelled</strong>
                        : !started && <div className="flex gap-2">
                          <button className="ledger-button" onClick={() => setEditor({ action: 'move', row })}>Move</button>
                          <button className="ledger-button" onClick={() => setEditor({ action: 'cancel', row })}>Cancel</button>
                        </div>}
                    </li>;
                  })}
                </ul>}
            </section>;
          })}
        </div>}
    </div>
    {editor && <AppointmentDialog editor={editor} timeZone={timeZone} clients={clients} preferredClient={preferredClient}
      onClose={() => setEditor(undefined)} onSaved={(key, message) => {
        setEditor(undefined);
        navigate(key);
        setNotice(message);
        reload();
      }} />}
  </div>;
}
