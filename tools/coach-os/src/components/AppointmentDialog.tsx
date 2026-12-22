import { useState } from 'react';
import { appointmentClock, type Appointment } from '../../../../src/lib/appointmentTime';
import { addDaysToKey, isDateKey } from '../lib/dateKeys';
import type { SessionClientListing } from '../lib/sessionClientRegistry';
import { formatShortDate } from '../lib/todayDashboard';
import CoachDialog from './CoachDialog';

export type Editor = { action: 'create'; day: string } | { action: 'move' | 'cancel'; row: Appointment };
type Props = {
  editor: Editor;
  timeZone: string;
  clients: SessionClientListing[];
  preferredClient?: string;
  onClose: () => void;
  onSaved: (date: string, message: string) => void;
};

const field = 'mt-1 block w-full min-w-0 rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-base font-normal focus:outline-coach-focus sm:text-sm';

export default function AppointmentDialog({ editor, timeZone, clients, preferredClient, onClose, onSaved }: Props) {
  const row = editor.action === 'create' ? undefined : editor.row;
  const original = row && appointmentClock(row.timeZone).local(row.startsAt);
  const [email, setEmail] = useState(row?.clientEmail ?? preferredClient ?? '');
  const [date, setDate] = useState(editor.action === 'create' ? editor.day : original!.date);
  const [time, setTime] = useState(original?.time ?? '09:00');
  const [zone, setZone] = useState(row?.timeZone ?? timeZone);
  const [weekly, setWeekly] = useState(false);
  const [count, setCount] = useState('8');
  const [minutes, setMinutes] = useState(row ? String((row.endsAt - row.startsAt) / 60) : '60');
  const [scope, setScope] = useState('single');
  const [requestId] = useState(() => crypto.randomUUID());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [zones] = useState(() => Array.from(new Set([timeZone, zone, 'UTC', ...Intl.supportedValuesOf('timeZone')])));
  const cancelling = editor.action === 'cancel';
  const name = (address: string) => clients.find(c => c.email === address)?.name ?? address;
  const submit = cancelling ? 'Cancel session' : row ? 'Save changes' : 'Book session';
  const coachClock = appointmentClock(timeZone);
  const start = isDateKey(date) && time ? appointmentClock(zone).instant(date, time) : null;
  const coachStart = start === null ? undefined : coachClock.local(start);
  const endDate = weekly && isDateKey(date) && Number(count) >= 2 && Number(count) <= 52
    ? addDaysToKey(date, (Number(count) - 1) * 7) : null;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    const body = {
      action: editor.action, email, requestId,
      ...(row ? { id: row.id, revision: row.revision, scope } : { count: weekly ? Number(count) : 1 }),
      ...(!cancelling && { date, time, timeZone: zone, minutes: Number(minutes) }),
    };
    try {
      const response = await fetch('/api/appointments', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await response.json() as { error?: string; conflict?: { startsAt: number; clientEmail: string } };
      if (!response.ok) {
        if (data.conflict) {
          const busy = coachClock.local(data.conflict.startsAt);
          setError(`Conflict with ${name(data.conflict.clientEmail)} on ${formatShortDate(busy.date)} at ${busy.time} (${timeZone}). Nothing was saved.`);
        } else setError(data.error || 'Could not save this session.');
        return;
      }
      const target = row && cancelling ? coachClock.local(row.startsAt).date : coachStart?.date ?? date;
      onSaved(target, cancelling ? 'Cancellation saved.' : row ? 'Changes saved.' : weekly ? `${count} weekly sessions booked.` : 'Session booked.');
    } catch {
      setError('Could not confirm the booking. Retry to check whether it was saved.');
    } finally { setSaving(false); }
  }

  return <CoachDialog aria-labelledby="appointment-title" onClose={() => { if (!saving) onClose(); }}>
    <form onSubmit={save} className="space-y-5 p-5 sm:p-6">
      <div>
        <h2 id="appointment-title" className="text-xl font-bold">{cancelling ? 'Cancel session' : row ? 'Move session' : 'New session'}</h2>
        {row && original && <p className="mt-1 text-sm text-coach-muted">
          {name(email)} · {formatShortDate(original.date)} at {original.time} ({row.timeZone})
        </p>}
      </div>
      <fieldset disabled={saving} className="grid min-w-0 grid-cols-2 gap-4 text-sm font-semibold">
        {!row && <label className="col-span-2">Client
          <select required className={field} value={email} onChange={event => setEmail(event.target.value)}>
            <option value="">Choose a client</option>
            {clients.map(client => <option key={client.email} value={client.email}>{client.name} ({client.email})</option>)}
          </select>
        </label>}
        {row?.seriesId && <div className="col-span-2">
          <label>Apply to
            <select className={field} value={scope} onChange={event => setScope(event.target.value)}>
              <option value="single">Only this session</option>
              <option value="future">This and following sessions</option>
            </select>
          </label>
          {scope === 'future' && <p className="mt-1 font-normal text-coach-muted">Later sessions moved or cancelled individually stay as they are.</p>}
        </div>}
        {cancelling ? <p className="col-span-2 font-normal">This removes {scope === 'future' ? 'these sessions' : 'this session'} from the client’s upcoming schedule.</p>
          : <>
            <label className="min-w-0">Date
              <input className={field} required type="date" value={date} onChange={event => setDate(event.target.value)} />
            </label>
            <label className="min-w-0">Start time
              <input className={field} required type="time" value={time} onChange={event => setTime(event.target.value)} />
            </label>
            <label className="col-span-2">Time zone
              <select className={field} value={zone} onChange={event => setZone(event.target.value)}>
                {zones.map(value => <option key={value}>{value}</option>)}
              </select>
            </label>
            {zone !== timeZone && coachStart && <p className="col-span-2 -mt-2 font-normal text-coach-muted">
              {formatShortDate(coachStart.date)} at {coachStart.time} in {timeZone}
            </p>}
            <label>Duration (min)
              <input className={field} required type="number" min="1" max="1440" value={minutes} onChange={event => setMinutes(event.target.value)} />
            </label>
            {!row && <label>Repeat
              <select className={field} value={weekly ? 'weekly' : 'once'} onChange={event => setWeekly(event.target.value === 'weekly')}>
                <option value="once">Once</option>
                <option value="weekly">Weekly</option>
              </select>
            </label>}
            {weekly && <>
              <label>Sessions (2 to 52)
                <input className={field} required type="number" min="2" max="52" value={count} onChange={event => setCount(event.target.value)} />
              </label>
              {endDate && <p className="self-end py-2 font-normal text-coach-muted">Through {formatShortDate(endDate)}, {endDate.slice(0, 4)}</p>}
            </>}
          </>}
      </fieldset>
      {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p>}
      <footer className="flex justify-end gap-2">
        <button type="button" className="ledger-button" disabled={saving} onClick={onClose}>Back</button>
        <button type="submit" className="ledger-button" data-primary={cancelling ? undefined : true} data-danger={cancelling || undefined} disabled={saving}>
          {saving ? 'Saving…' : submit}
        </button>
      </footer>
    </form>
  </CoachDialog>;
}
