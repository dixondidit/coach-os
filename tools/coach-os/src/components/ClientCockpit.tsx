import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ClientRun } from '../../../../src/lib/clientRuns';
import type { AgendaSeed } from '../../../../src/lib/liveAgendaLine';
import type { ClientFileContext } from '../lib/clientFileContext';
import { addDaysToKey, weekStartOf } from '../lib/dateKeys';
import { dayAnatomyDemos, demoNames } from '../lib/dayLedger';
import { runPlans, type RunPlan } from '../lib/liveRunSheet';
import type { DayLedgerPayload } from '../lib/dayLedgerLoader';
import { describeAsOf, formatMonthDay, formatShortDate } from '../lib/todayDashboard';
import DayLedgerView, { DayDot, dayLabel, LedgerStatus, useDayLedger, type OpenLedgerVideo, type ShowOnCall } from './DayLedgerView';
import { DayRunsCard, RunFormDialog } from './ClientRunForm';
import { RecentRhythmCard } from './ClientProgress';
import LiveSessionPane from './LiveSessionPane';
import SessionAgendaCard from './SessionAgendaCard';
import { AppointmentList } from './UpcomingAppointments';
import type { Appointment } from '../../../../src/lib/appointmentTime';
import { useAppointments } from '../../../../src/lib/useAppointments';
import WorkoutCompletionCard from './WorkoutCompletionCard';

/**
 * Client Cockpit: the read-first home of a client workspace (issue #461),
 * mounted on bare `/builder/<email>`. The program leads: a week strip, and the
 * picked day's ledger read live from production with the local mirror as a
 * labelled fallback. A rail leads with the Session Agenda and its live note
 * (issue #463), with the live video controls between them. Then come the last session link, the client file, the last four weeks of
 * recorded work (#464) and recent completion. In a half-width window the
 * agenda stays beside the program and the rest drops under it.
 *
 * It never loads Communication, so opening it leaves unread client messages
 * unread, and it loads nothing of Build until Edit in Build is pressed.
 */
export type ClientCockpitProps = {
  email: string;
  clientName: string;
  lastSession?: { id: string; date: string };
  onSession: (id: string) => void;
  programmedThrough?: string;
  /** The day to open on, from `?date=`; today when absent. */
  initialDate?: string;
  /** True while the Cockpit is the mode on screen. Coming back to it reads the week again, so a day just published in Build shows. */
  active: boolean;
  /** Told each day the coach picks, so the mode strip's Build can open on it. */
  onPickDate: (date: string) => void;
  focusDay?: { date: string };
  /** Hears true while a Session Agenda edit is unsaved or its save failed, and false once it is stored. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Called each time a Session Agenda write is stored. */
  onAgendaStored?: () => void;
  /** Opens Build, on `date` when given. */
  onOpenBuild: (date?: string) => void;
  /** Opens the Progress mode, from the Recent rhythm card. */
  onOpenProgress: () => void;
  /** Opens a client video, or the message an agenda bullet came from, in Messages. */
  onOpenVideo?: OpenLedgerVideo;
  /** Opens the Run screen for today's session (#126). */
  onRun?: () => void;
  /** Hears the live pane's "show on the client's screen" sender while a call is joined, for the Run screen. */
  onShowOnCallChange?: (show: ShowOnCall | null) => void;
};

/** Where the day on screen came from, and how the client reads supersets. */
function Freshness({ payload, readAt }: { payload: DayLedgerPayload; readAt: string }) {
  const rounds = payload.roundsWrittenOut === true ? 'client reads rounds written out'
    : payload.roundsWrittenOut === null ? `rounds written out: ${payload.availability.roundsWrittenOut === 'unknown' ? 'unknown' : 'unavailable'}`
    : null;
  return (
    <p className="cockpit-fresh">
      {payload.source === 'live'
        ? <><span className="ledger-chip" data-tone="live">live from production</span><span>read {readAt}</span></>
        : <><span className="ledger-chip" data-tone="warn">local mirror</span><span>{describeAsOf(payload.asOf)}{payload.liveNote ? `. ${payload.liveNote}` : ''}</span></>}
      {rounds && <span>· {rounds}</span>}
    </p>
  );
}

/** A client-file excerpt as written: bullets as a list, `###` lines as sub-headings, citations untouched. */
function FileLines({ lines }: { lines: string[] }) {
  const blocks: Array<{ kind: 'list'; items: string[] } | { kind: 'heading' | 'text'; text: string }> = [];
  for (const line of lines) {
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const heading = /^#{3,}\s+(.*)$/.exec(line);
    const last = blocks.at(-1);
    if (bullet && last?.kind === 'list') last.items.push(bullet[1]!);
    else if (bullet) blocks.push({ kind: 'list', items: [bullet[1]!] });
    else blocks.push(heading ? { kind: 'heading', text: heading[1]! } : { kind: 'text', text: line.trim() });
  }
  return <>{blocks.map((block, index) => block.kind === 'list'
    ? <ul key={index}>{block.items.map((item, at) => <li key={at}>{item}</li>)}</ul>
    : block.kind === 'heading' ? <h3 key={index}>{block.text}</h3> : <p key={index}>{block.text}</p>)}</>;
}

/**
 * Read-only excerpts of the client's living file, which stays on the Coach OS
 * machine: the current block when it is filled in, open threads, an explicit
 * Guardrails section if the file has one, and Body closed under its own name.
 * A missing file says so and leaves the rest of the Cockpit working.
 */
function ClientFileCard({ email }: { email: string }) {
  const [file, setFile] = useState<ClientFileContext | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setFile(null);
    fetch(`/api/client-file-context?email=${encodeURIComponent(email)}`, { signal: controller.signal, headers: { Accept: 'application/json' } })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Client file request failed with ${response.status}`);
        setFile(await response.json() as ClientFileContext);
      })
      .catch(() => { if (!controller.signal.aborted) setFile({ available: false, reason: 'client file unreadable' }); });
    return () => controller.abort();
  }, [email]);

  if (!file) return null;
  if (!file.available) {
    return <section className="cockpit-card" aria-label="Client file"><div className="cockpit-section"><h2>Client file</h2><p className="cockpit-quiet">{file.reason === 'no client file' ? 'No client file on this machine.' : 'The client file could not be read.'}</p></div></section>;
  }
  const edited = new Date(file.lastEditedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  return (
    <section className="cockpit-card" aria-label="Client file">
      {file.currentBlock && <div className="cockpit-section"><h2>Current block</h2><FileLines lines={file.currentBlock} /></div>}
      <div className="cockpit-section">
        <h2>Open threads</h2>
        {file.openThreads.length > 0 ? <ul>{file.openThreads.map((thread, index) => <li key={index}>{thread}</li>)}</ul> : <p className="cockpit-quiet">None open.</p>}
      </div>
      {file.guardrails && <div className="cockpit-section"><h2>Guardrails</h2><FileLines lines={file.guardrails} /></div>}
      <div className="cockpit-section">
        <h2>Client file <small>last edited {edited}</small></h2>
        {file.body ? <details><summary>Body</summary><FileLines lines={file.body} /></details> : <p className="cockpit-quiet">Body is empty.</p>}
      </div>
    </section>
  );
}

export default function ClientCockpit({ email, clientName, initialDate, active, lastSession, onSession, programmedThrough, focusDay, onPickDate, onOpenBuild, onOpenProgress, onOpenVideo, onDirtyChange, onAgendaStored, onRun, onShowOnCallChange: onShowOnCallHeard }: ClientCockpitProps) {
  const schedule = useAppointments<Appointment>(active ? `/api/appointments?email=${encodeURIComponent(email)}` : null);
  // No picked day means today, which only the server's answer names.
  const [picked, setPicked] = useState(initialDate);
  // One read per week: moving between its days asks production for nothing more.
  const [asked, setAsked] = useState(initialDate && weekStartOf(initialDate));
  const { payload, error, loading, retry } = useDayLedger(email, asked, true);
  // Set by the live session pane while a call is joined, so each ledger row can show its Exercise on the client's screen.
  const [showOnCall, setShowOnCall] = useState<ShowOnCall | null>(null);
  const onShowOnCallChange = useCallback((show: ShowOnCall | null) => { setShowOnCall(() => show); onShowOnCallHeard?.(show); }, [onShowOnCallHeard]);
  const setDate = (date: string) => {
    setPicked(date);
    onPickDate(date);
    const start = weekStartOf(date);
    if (start !== (asked ?? payload?.week[0]?.date)) setAsked(start);
  };
  const wasActive = useRef(active);
  useEffect(() => {
    // Read again on the way back in. A day picked in the week the page opened on has no week asked for yet; ask for its own, in case today's week has moved on since.
    if (active && !wasActive.current) {
      if (picked && !asked) setAsked(weekStartOf(picked));
      else retry();
    }
    wasActive.current = active;
  }, [active]);
  const [readAt, setReadAt] = useState('');
  useEffect(() => { if (payload) setReadAt(new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })); }, [payload]);
  const [runDialog, setRunDialog] = useState<{ open: boolean; run: ClientRun | null }>({ open: false, run: null });

  const selected = picked ?? payload?.date;
  useEffect(() => { if (focusDay) setDate(focusDay.date); }, [focusDay]);
  // While another week loads, the answer on hand is for the week just left.
  const cell = payload?.week.find((day) => day.date === selected);
  const week = cell ? payload!.week : [];
  const day = (cell && selected && payload?.days[selected]) || null;
  const libraryDay = useMemo(() => (day && selected ? { date: selected, names: demoNames(day.nodes), anatomyDemos: dayAnatomyDemos(day.nodes) } : null), [day, selected]);
  const dayRuns = (cell && selected && payload?.runs?.[selected]) || [];
  // Each loaded day's published exercises, by day; a live call's agenda line starts from today's (#611). Kept once read, so
  // browsing other weeks before a call keeps them, and the pane picks the day the call starts on.
  const [agendaSeed, setAgendaSeed] = useState<AgendaSeed<RunPlan>>({});
  useEffect(() => {
    if (!payload) return;
    const loaded = Object.fromEntries(payload.week.map(({ date }) => [date, runPlans(payload.days[date]?.nodes ?? [])]));
    setAgendaSeed((kept) => ({ ...kept, ...loaded }));
  }, [payload]);
  const shownWeekStart = selected ? weekStartOf(selected) : undefined;
  // Today's session is run from here (#126); on any other day Build stays the one primary action.
  const runnable = Boolean(onRun && selected && selected === payload?.today);
  const dayActions = (
    <div className="cockpit-actions">
      {runnable && <button type="button" className="ledger-button cockpit-run" data-primary onClick={onRun}>Run session</button>}
      <button type="button" className="ledger-button" onClick={() => setRunDialog({ open: true, run: null })}>+ Log run</button>
      <button type="button" className="ledger-button" data-primary={!runnable || undefined} onClick={() => onOpenBuild(selected)}>
        {selected ? `Edit ${formatMonthDay(selected)} in Build` : 'Edit in Build'}
      </button>
    </div>
  );

  return (
    <div className="client-cockpit">
      <h1 className="sr-only">{clientName}</h1>
      <div className="cockpit-grid">
        <section className="cockpit-card" aria-label="Program">
          {payload && selected && shownWeekStart && (
            <div className="cockpit-weeknav">
              <button type="button" className="ledger-button" data-small aria-label="Previous week" onClick={() => setDate(addDaysToKey(selected, -7))}>‹</button>
              <strong>{formatMonthDay(shownWeekStart)} to {formatMonthDay(addDaysToKey(shownWeekStart, 6))}</strong>
              <button type="button" className="ledger-button" data-small aria-label="Next week" onClick={() => setDate(addDaysToKey(selected, 7))}>›</button>
              <button type="button" className="ledger-button" data-small disabled={selected === payload.today} onClick={() => setDate(payload.today)}>Today</button>
            </div>
          )}
          {cell && selected && (
            <>
              <ol className="cockpit-days" aria-label="Week">
                {week.map((weekDay) => (
                  <li key={weekDay.date}>
                    <button type="button" className="cockpit-day" aria-pressed={weekDay.date === selected} aria-label={dayLabel(weekDay)} title={dayLabel(weekDay)} onClick={() => setDate(weekDay.date)}>
                      <span>{weekDay.weekday}</span>
                      <strong>{weekDay.dayNumber}</strong>
                      <DayDot day={weekDay} />
                      <span className="cockpit-day-title">{weekDay.draft ? 'draft' : weekDay.title || ' '}</span>
                    </button>
                  </li>
                ))}
              </ol>
              <div className="cockpit-dayhead">
                <h2>{day?.heading ?? formatShortDate(selected)}</h2>
                {dayActions}
              </div>
              {day && <LedgerStatus day={day} />}
              {dayRuns.length > 0 && <DayRunsCard runs={dayRuns} onEdit={(run) => setRunDialog({ open: true, run })} />}
              {day ? <DayLedgerView day={day} onShowOnCall={showOnCall ?? undefined} onOpenVideo={onOpenVideo} />
                : dayRuns.length > 0 ? (cell?.draft ? <p className="ledger-empty">This day also has an unpublished draft. Open Build to see it.</p> : null)
                : <p className="ledger-empty">{cell?.draft ? 'This day is a draft that is not published yet. Open Build to see it.' : 'Rest day. Nothing is published for this date.'}</p>}
            </>
          )}
          {!cell && loading && <p className="ledger-empty" role="status">Loading the program…</p>}
          {!cell && !loading && <div className="p-3">{dayActions}</div>}
          {error && <div className="ledger-empty" role="alert"><p>{error}</p><button type="button" className="ledger-button" data-small onClick={retry}>Try again</button></div>}
          <footer className="cockpit-foot">
            {programmedThrough && <span>Plan through <strong>{formatShortDate(programmedThrough)}</strong> · last sync</span>}
            {payload && <Freshness payload={payload} readAt={readAt} />}
          </footer>
        </section>

        <div className="cockpit-rail">
          <SessionBrief email={email} active={active} week={week} />
          <div className="cockpit-agenda-slot">
            <SessionAgendaCard email={email} date={initialDate} workoutDate={selected} workouts={payload?.days} active={active} onDirtyChange={onDirtyChange} onStored={onAgendaStored} onOpenMessage={onOpenVideo}>
              <LiveSessionPane schedule={schedule} email={email} clientName={clientName} active={active} onShowOnCallChange={onShowOnCallChange} libraryDay={libraryDay} agendaSeed={agendaSeed} />
            </SessionAgendaCard>
          </div>
          {lastSession && <a className="last-session" href={`?view=sessions&session=${encodeURIComponent(lastSession.id)}`}
            onClick={event => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onSession(lastSession.id);
            }}>
            Last session <strong>{formatMonthDay(lastSession.date)} ↗</strong>
          </a>}
          <div className="cockpit-rail-rest">
            <AppointmentList email={email} schedule={schedule} />
            <ClientFileCard email={email} />
            <RecentRhythmCard email={email} active={active} onOpenProgress={onOpenProgress} />
            <WorkoutCompletionCard email={email} compact onOpenWorkout={(completed) => setDate(completed)} />
          </div>
        </div>
      </div>
      {runDialog.open && (
        <RunFormDialog
          email={email}
          run={runDialog.run}
          defaultDate={selected ?? payload?.today ?? new Date().toISOString().slice(0, 10)}
          onClose={() => setRunDialog({ open: false, run: null })}
          onSaved={() => retry()}
          onDeleted={() => retry()}
        />
      )}
    </div>
  );
}

type Brief = {
  latest: { date: string; text: string } | null;
  tasks: { key: string; title: string; deadline: string }[];
};

function SessionBrief({ email, active, week }: { email: string; active: boolean; week: DayLedgerPayload['week'] }) {
  const [open, setOpen] = useState(false);
  const [brief, setBrief] = useState<Brief | null>();
  const [questions, setQuestions] = useState<{ id: string; title: string }[] | null>();
  useEffect(() => {
    if (!open || !active) return;
    const controller = new AbortController();
    async function read(url: string) {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error();
      return response.json();
    }
    setBrief(undefined);
    setQuestions(undefined);
    read('/api/sessions?' + new URLSearchParams({ email, brief: '1' })).catch(() => null)
      .then(data => { if (!controller.signal.aborted) setBrief(data); });
    read(`/api/client-dashboard/${encodeURIComponent(email)}/activity?summary=inbox`).catch(() => null)
      .then(data => { if (!controller.signal.aborted) setQuestions(data?.threads ?? null); });
    return () => controller.abort();
  }, [active, open, email]);

  return <details className="cockpit-card p-3 text-sm" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold text-coach-accent">Session brief</summary>
    <div className="mt-3 grid gap-2">
      {week.length > 0 && <p>Week of {formatMonthDay(week[0]!.date)} · {week.filter(day => day.state === 'recorded').length} fully recorded · {week.filter(day => day.state === 'some').length} partial</p>}
      {brief === undefined ? 'Loading session…' : brief === null ? 'Session brief unavailable.' : <>
        {brief.latest && <div><strong>Last session · {formatMonthDay(brief.latest.date)}</strong>
          <p className="line-clamp-4 whitespace-pre-line text-coach-muted">{brief.latest.text}</p></div>}
        {brief.tasks.map(task => <a key={task.key} className="text-coach-accent" href={`/follow-ups#task-${encodeURIComponent(task.key)}`}>
          Due {formatMonthDay(task.deadline)} · {task.title} ↗</a>)}
        {!brief.tasks.length && <p>No open follow-ups.</p>}
      </>}
      {questions === null ? 'Inbox unavailable.' : questions?.map(thread =>
        <a key={thread.id} className="text-coach-accent" href={`?view=messages&conversation=${encodeURIComponent(thread.id)}`}>Review · {thread.title} ↗</a>)}
    </div>
  </details>;
}
