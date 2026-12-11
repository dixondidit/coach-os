import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { describeAsOf, formatShortDate, workspaceHref } from '../lib/todayDashboard';
import DayLedgerView, { DayDot, dayLabel, LedgerStatus, useDayLedger } from './DayLedgerView';
import { DayRunsCard } from './ClientRunForm';

export type ProgramPeekProps = { email: string; name: string; date: string; onClose: () => void };

/**
 * Program Peek (issue #461): one client's published day in a drawer over
 * Today, read from the local mirror so it opens fast and works with
 * production down. The strip switches days within the week; Open Cockpit and
 * Edit in Build carry the selected date. Loaded on first use by
 * `ProgramPeekHost`. Escape, the close button or a click outside closes it.
 */
export default function ProgramPeek({ email, name, date: openedOn, onClose }: ProgramPeekProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [date, setDate] = useState(openedOn);
  // The strip only reaches this week's days, so the week it opened on is the one read.
  const { payload, error, loading, retry } = useDayLedger(email, openedOn, false);

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  const day = payload?.days[date] ?? null;
  const dayRuns = payload?.runs?.[date] ?? [];
  const cell = payload?.week.find((candidate) => candidate.date === date);
  return (
    <dialog
      ref={dialog}
      className="program-peek"
      aria-labelledby="program-peek-heading"
      onClose={onClose}
      // The dialog element itself is only hit by a click on its backdrop.
      onClick={(event) => { if (event.target === dialog.current) dialog.current?.close(); }}
    >
      <header className="peek-head">
        <div className="peek-who">
          <h2 id="program-peek-heading">{name}</h2>
          <button type="button" className="peek-close" aria-label="Close" onClick={() => dialog.current?.close()}><X size={16} aria-hidden="true" /></button>
        </div>
        <p className="peek-day">{day?.heading ?? formatShortDate(date)}</p>
        {payload && (
          <ol className="today-week" aria-label="This week">
            {payload.week.map((weekDay) => (
              <li key={weekDay.date}>
                <button
                  type="button"
                  className="cockpit-day"
                  aria-pressed={weekDay.date === date}
                  aria-label={dayLabel(weekDay)}
                  title={dayLabel(weekDay)}
                  onClick={() => setDate(weekDay.date)}
                >
                  <DayDot day={weekDay} />
                </button>
              </li>
            ))}
          </ol>
        )}
        {day && <LedgerStatus day={day} />}
        {payload && <p className="peek-fresh">Local mirror · {describeAsOf(payload.asOf)}</p>}
      </header>
      <div className="peek-body">
        {error && <div className="ledger-empty" role="alert"><p>{error}</p><button type="button" className="ledger-button" data-small onClick={retry}>Try again</button></div>}
        {!error && !day && !dayRuns.length && loading && <p className="ledger-empty" role="status">Loading…</p>}
        {!error && dayRuns.length > 0 && <DayRunsCard runs={dayRuns} />}
        {!error && !day && !dayRuns.length && !loading && <p className="ledger-empty">{cell?.draft ? 'This day is a draft that is not published yet.' : 'Rest day. Nothing is published for this date.'}</p>}
        {!error && day && <DayLedgerView day={day} />}
      </div>
      <footer className="peek-foot">
        <a className="ledger-button" data-primary href={workspaceHref(email, undefined, date)}>Open Cockpit →</a>
        <a className="ledger-button" href={workspaceHref(email, 'build', date)}>Edit in Build</a>
      </footer>
    </dialog>
  );
}
