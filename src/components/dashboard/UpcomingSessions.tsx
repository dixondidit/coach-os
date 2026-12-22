import { CalendarDays } from 'lucide-react';
import type { AppointmentWindow } from '../../lib/appointmentTime';
import { useAppointments } from '../../lib/useAppointments';

export default function UpcomingSessions({ compact = false, impersonating }: { compact?: boolean; impersonating?: boolean }) {
  const impersonate = impersonating && typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('impersonate');
  const query = impersonate ? `?impersonate=${encodeURIComponent(impersonate)}` : '';
  const { appointments, error, reload } = useAppointments<AppointmentWindow>(`/api/communication/appointments${query}`);
  if (compact && !appointments?.length) return null;

  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const format = new Intl.DateTimeFormat(undefined, {
    timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  const when = (row: AppointmentWindow) => (
    <time dateTime={new Date(row.startsAt * 1000).toISOString()}>
      {format.formatRange(row.startsAt * 1000, row.endsAt * 1000)}
    </time>
  );

  if (compact && appointments?.[0]) {
    return <a href={`/dashboard/sessions${query}`} className="mx-4 my-3 flex items-center gap-3 rounded-xl border border-dash-line bg-white px-4 py-3 text-sm text-dash-ink">
      <CalendarDays size={20} className="shrink-0 text-dash-accent" aria-hidden="true" />
      <div className="flex-1">
        <span className="block text-xs font-semibold text-dash-muted">Next session · {timeZone}</span>
        <strong>{when(appointments[0])}</strong>
      </div>
      <span aria-hidden="true">→</span>
    </a>;
  }

  return <section aria-label="Upcoming sessions" className="mb-5">
    <div className="rounded-xl border border-dash-line bg-white px-4 py-3">
      <h2 className="text-base font-bold text-dash-ink">Upcoming sessions</h2>
      {appointments && <p className="mb-2 text-sm text-dash-muted">{appointments.length ? `Your local time · ${timeZone}` : 'No upcoming sessions.'}</p>}
      {error && <p role="alert" className="text-sm">{error} <button type="button" onClick={reload} className="font-semibold text-dash-accent underline">Try again</button></p>}
      <ol className="divide-y divide-dash-line-soft">
        {appointments?.map(row => <li key={row.id} className="flex flex-wrap items-baseline justify-between gap-1 py-2 text-sm font-semibold text-dash-ink">
          {when(row)} <span className="font-normal text-dash-muted">{(row.endsAt - row.startsAt) / 60} min</span>
        </li>)}
      </ol>
    </div>
  </section>;
}
