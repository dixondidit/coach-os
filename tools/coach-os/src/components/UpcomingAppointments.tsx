import { appointmentClock, type Appointment } from '../../../../src/lib/appointmentTime';
import { useAppointments } from '../../../../src/lib/useAppointments';
import { coachTimeZone } from '../lib/dateKeys';

export default function UpcomingAppointments({ names }: { names: Record<string, string> }) {
  const schedule = useAppointments<Appointment>('/api/appointments');
  return <AppointmentList names={names} schedule={schedule} />;
}

export function AppointmentList({ email, names = {}, schedule }: {
  email?: string; names?: Record<string, string>; schedule: ReturnType<typeof useAppointments<Appointment>>;
}) {
  const query = email ? `?email=${encodeURIComponent(email)}` : '';
  const { appointments, error, reload } = schedule;
  const zone = coachTimeZone();
  const clock = appointmentClock(zone);
  const format = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const next = appointments?.slice(0, email ? 2 : 4);

  return <section aria-label="Upcoming sessions" className={email ? 'cockpit-card' : 'today-panel'}>
    <div className={email ? 'cockpit-section' : 'px-5 py-4 text-sm'}>
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <h2>Upcoming sessions</h2>
        <a href={`/schedule${query}`} className="text-xs font-semibold text-coach-accent hover:underline">Schedule →</a>
      </div>
      {error ? <p className="text-coach-muted">{error} <button type="button" onClick={reload} className="underline">Retry</button></p>
        : !next?.length ? <p className="text-coach-muted">{next ? 'No upcoming sessions.' : 'Loading…'}</p>
        : <>
          <p className="text-xs text-coach-muted">{zone}</p>
          <ol className="mt-2 divide-y divide-coach-border">
            {next.map(row => <li key={row.id}>
              <a href={`/schedule?${new URLSearchParams({ date: clock.local(row.startsAt).date, email: row.clientEmail })}`}
                className="block py-1.5 hover:text-coach-accent hover:underline">
                {!email && <strong className="block break-words">{names[row.clientEmail] ?? row.clientEmail}</strong>}
                {!!row.waiting && <strong className="block text-coach-accent">Client waiting</strong>}
                <time dateTime={new Date(row.startsAt * 1000).toISOString()}>{format.formatRange(row.startsAt * 1000, row.endsAt * 1000)}</time>
              </a>
            </li>)}
          </ol>
        </>}
    </div>
  </section>;
}
