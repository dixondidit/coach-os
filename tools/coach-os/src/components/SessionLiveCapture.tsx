import { useEffect, useState } from 'react';
import { fetchSessionCapture } from '../lib/liveAgenda';
import type { SessionAgenda } from '../lib/sessionAgendaStore';
import { formatShortDate } from '../lib/todayDashboard';

/**
 * What the coach captured in the Cockpit during a session (issue #463), shown
 * read-only in Session Review above the private coach note: the agenda's
 * bullets with the ticked ones marked, and the live note. It finds the agenda
 * linked to the session, else one scheduled on the session's saved date, and
 * renders nothing when there is none or it holds nothing. It reads again each
 * time `active` turns true and each time `agendaSaves` goes up, so a note added
 * in the Cockpit shows on the way back even if its save lands after the switch.
 */
export default function SessionLiveCapture({ email, session, active, agendaSaves }: { email: string; session: { id: string; date: string }; active: boolean; agendaSaves: number }) {
  const shown = `${email}\n${session.id}\n${session.date}`;
  /** The last answer and the session it was for, so another session's capture never shows while this one loads. */
  const [found, setFound] = useState<{ for: string; agenda: SessionAgenda | null; failed: boolean } | null>(null);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    fetchSessionCapture(email, { id: session.id, date: session.date }, controller.signal)
      .then((agenda) => { if (!controller.signal.aborted) setFound({ for: shown, agenda, failed: false }); })
      .catch(() => { if (!controller.signal.aborted) setFound({ for: shown, agenda: null, failed: true }); });
    return () => controller.abort();
  }, [shown, active, agendaSaves]);

  const { agenda, failed } = found?.for === shown ? found : { agenda: null, failed: false };
  if (failed) return <p role="alert" className="rounded-xl border border-violet-200 bg-coach-card px-4 py-3 text-xs text-violet-900">The live capture for this session could not be loaded.</p>;
  if (!agenda || (agenda.items.length === 0 && !agenda.liveNote.trim())) return null;
  const ticked = agenda.items.filter((item) => item.checked).length;

  return (
    <section aria-label="Live capture" className="rounded-xl border-2 border-violet-200 bg-violet-50/50 p-4">
      <h2 className="flex items-center gap-2 font-bold text-violet-950">Live capture<span className="rounded-full bg-violet-100 px-2 py-0.5 text-[11px] font-semibold text-violet-800">Private</span></h2>
      <p className="mt-1 text-xs leading-5 text-violet-800">
        From the Cockpit · agenda for {formatShortDate(agenda.scheduledDate)}{agenda.items.length > 0 && ` · ${ticked} of ${agenda.items.length} ticked`}
      </p>
      <div className="mt-3 rounded-lg border border-violet-200 bg-coach-card px-3 py-2 text-sm">
        {agenda.items.length > 0 && (
          <ol className="space-y-1">
            {agenda.items.map((item, index) => (
              <li key={item.id} data-ticked={item.checked} className={`flex gap-2 ${item.checked ? 'text-coach-ink' : 'text-coach-muted'}`}>
                <span aria-hidden="true" className={item.checked ? 'font-bold text-emerald-700' : ''}>{item.checked ? '✓' : '○'}</span>
                <span><span className="sr-only">{item.checked ? 'Ticked: ' : 'Not ticked: '}</span>{index + 1}. {item.text}</span>
              </li>
            ))}
          </ol>
        )}
        {agenda.liveNote.trim()
          ? <p role="note" aria-label="Live note" className={`whitespace-pre-wrap leading-6 text-coach-ink ${agenda.items.length > 0 ? 'mt-2 border-t border-violet-100 pt-2' : ''}`}>{agenda.liveNote}</p>
          : <p className="mt-2 border-t border-violet-100 pt-2 text-xs text-coach-muted">No live note was typed.</p>}
      </div>
    </section>
  );
}
