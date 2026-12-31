import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { joinWindowOpen, type AppointmentWindow } from '../../lib/appointmentTime';
import { enterCallFullscreen, exitCallFullscreen } from '../../lib/callFullscreen';
import { primeChime } from '../../lib/liveChime';
import { useAppointments } from '../../lib/useAppointments';

// A tap, never a link or reload, authorizes automatic connection. Keep the
// call SDK out of SSR and out of the dashboard until that tap.
const ScheduledCall = lazy(() => import('./ScheduledCall').catch(() => ({
  default: () => <a className="underline" href="/dashboard">Could not load the call. Reload dashboard</a>,
})));

export default function UpcomingSessions({ compact = false, impersonating }: { compact?: boolean; impersonating?: boolean }) {
  const impersonate = impersonating && typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('impersonate');
  const query = impersonate ? `?impersonate=${encodeURIComponent(impersonate)}` : '';
  const [selected, setSelected] = useState<{ slot: AppointmentWindow; deadline: number }>();
  const dialog = useRef<HTMLDialogElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const { appointments, now, configured, readAt, error, reload } = useAppointments<AppointmentWindow>(selected ? null : `/api/communication/appointments${query}`);
  useEffect(() => {
    if (!selected) return;
    dialog.current?.showModal();
    if (screen.current) enterCallFullscreen(screen.current);
    return exitCallFullscreen;
  }, [selected]);

  if (selected) {
    const exit = () => setSelected(undefined);
    return <dialog ref={dialog} aria-label="Scheduled session" onCancel={exit}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none bg-black p-0 text-center text-white [--dash-surface:white]">
      <div ref={screen} className="h-full">
        <Suspense fallback={<button type="button" onClick={exit} className="mt-10 min-h-12">Loading call… Cancel</button>}>
          <ScheduledCall {...selected} onExit={exit} />
        </Suspense>
      </div>
    </dialog>;
  }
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
  const canJoin = (row: AppointmentWindow) => configured && !impersonating && joinWindowOpen(row, now ?? 0);
  const join = (slot: AppointmentWindow) => <button type="button" className="min-h-12 rounded-xl bg-dash-accent px-6 font-bold text-white"
    onClick={() => {
      primeChime();
      setSelected({ slot, deadline: readAt! + (slot.endsAt - now!) * 1000 });
    }}>Join</button>;
  const notice = <p className="mt-2 text-sm font-normal text-dash-muted">
    Join opens a private preview. Your enabled camera and mic go live when your coach starts this appointment, or now if it’s underway.
  </p>;

  if (compact && appointments?.[0]) {
    const open = appointments.filter(canJoin);
    return <div className="mx-4 my-3 rounded-xl border border-dash-line bg-white px-4 py-3 text-sm text-dash-ink">
      {(open.length ? open : [appointments[0]]).map(row => <div key={row.id} className="flex items-center gap-3 py-1">
        <a href={`/dashboard/sessions${query}`} className="flex flex-1 items-center gap-3">
          <CalendarDays size={20} className="shrink-0 text-dash-accent" aria-hidden="true" />
          <div className="flex-1">
            <span className="block text-xs font-semibold text-dash-muted">Next session · {timeZone}</span>
            <strong>{when(row)}</strong>
          </div>
          {!open.length && <span aria-hidden="true">→</span>}
        </a>
        {canJoin(row) && join(row)}
      </div>)}
      {!!open.length && notice}
    </div>;
  }

  return <section aria-label="Upcoming sessions" className="mb-5">
    <div className="rounded-xl border border-dash-line bg-white px-4 py-3">
      <h2 className="text-base font-bold text-dash-ink">Upcoming sessions</h2>
      {appointments && <p className="mb-2 text-sm text-dash-muted">{appointments.length ? `Your local time · ${timeZone}` : 'No upcoming sessions.'}</p>}
      {error && <p role="alert" className="text-sm">{error} <button type="button" onClick={reload} className="font-semibold text-dash-accent underline">Try again</button></p>}
      <ol className="divide-y divide-dash-line-soft">
        {appointments?.map(row => <li key={row.id} className="flex flex-wrap items-center justify-between gap-1 py-2 text-sm font-semibold text-dash-ink">
          {when(row)} {canJoin(row) ? <>{join(row)}{notice}</> : <span className="font-normal text-dash-muted">{(row.endsAt - row.startsAt) / 60} min</span>}
        </li>)}
      </ol>
    </div>
  </section>;
}
