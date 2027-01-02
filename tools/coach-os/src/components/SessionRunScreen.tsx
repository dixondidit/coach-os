import { useEffect, useId, useMemo, useRef, useState } from 'react';
import AnatomyRigPlayer from '../../../../src/components/anatomy/AnatomyRigPlayer';
import { cleanAgendaText } from '../../../../src/lib/liveAgendaLine';
import { coachDay } from '../lib/dateKeys';
import { dayAnatomyDemos, type DemoMedia } from '../lib/dayLedger';
import { startBlankAgenda } from '../lib/liveAgenda';
import { isFinished, runPlans, setNoteLine } from '../lib/liveRunSheet';
import {
  REPS, currentPlan, loadBounds, loadRun, loadUnit, logSet, newAgendaId, newRun, planLine, runSheetFor, saveRun, sessionClock, setLabel, skipExercise,
  startingValues, stepValue, typedValue, unlogSet, upNext, type RunRecord, type SetValues, type StepBounds,
} from '../lib/sessionRun';
import { formatShortDate } from '../lib/todayDashboard';
import { useDayLedger, type ShowOnCall } from './DayLedgerView';
import { AgendaSaveLine, NOTE_LIMIT } from './SessionAgendaCard';
import { useSessionAgendas } from './useSessionAgendas';

/**
 * The Run screen (issue #126, piece 2), on `/builder/<email>?view=run`: one
 * column for the phone in the coach's hand, and the same column centred in a
 * wide window. Now is the current exercise and set with two steppers and Log
 * set; under it come what is next, today's agenda bullets, and the note, which
 * stays docked at the bottom and saves itself.
 *
 * It reads and writes only what the Cockpit already does: today's published
 * workout through the Day Ledger, and today's Session Agenda. Start session
 * uses today's agenda, or starts a blank one as "Start a note for today" does.
 * Log set writes the set as a line of the live note; End closes the agenda.
 * The published plan and the client's own Logged Sets are never written.
 *
 * `showOnCall` is the live pane's sender, present only while a call is joined
 * with the client in it. Without one, a 3D demo plays on this screen instead.
 */
type Props = {
  email: string;
  clientName: string;
  /** True while Run is the mode on screen. */
  active: boolean;
  showOnCall: ShowOnCall | null;
  /** Back to the Cockpit. */
  onExit: () => void;
  /** Opens Build on a day, to plan a workout for it. */
  onOpenBuild: (date?: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onStored?: () => void;
};

const ZERO: SetValues = { reps: 0, load: 0 };

/** The session clock. It ticks in its own component, says nothing to a screen reader until asked, and never takes focus. */
function SessionClock({ since, until }: { since: number; until: number | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (until !== null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [since, until]);
  return <span className="srun-clock" role="timer" aria-live="off" aria-label={until === null ? 'Session time' : 'Session length'}>{sessionClock((until ?? now) - since)}</span>;
}

/** Minus, the value, plus. The value can also be typed; it is held to the stepper's bounds either way. */
function Stepper({ label, unit, value, bounds, onChange }: { label: string; unit?: string; value: number; bounds: StepBounds; onChange: (value: number) => void }) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const what = label.toLowerCase();
  return (
    <div className="srun-stepper" role="group" aria-labelledby={id}>
      <span id={id} className="srun-stepper-label">{label}{unit && <small> {unit}</small>}</span>
      <button type="button" aria-label={`Decrease ${what}`} disabled={value <= bounds.min} onClick={() => onChange(stepValue(value, -1, bounds))}>−</button>
      <input
        type="text"
        inputMode={bounds.whole ? 'numeric' : 'decimal'}
        autoComplete="off"
        aria-label={unit ? `${label} in ${unit}` : label}
        value={draft ?? String(value)}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => { setDraft(event.target.value); onChange(typedValue(event.target.value, bounds)); }}
        onBlur={() => setDraft(null)}
      />
      <button type="button" aria-label={`Increase ${what}`} disabled={value >= bounds.max} onClick={() => onChange(stepValue(value, 1, bounds))}>+</button>
    </div>
  );
}

export default function SessionRunScreen({ email, clientName, active, showOnCall, onExit, onOpenBuild, onDirtyChange, onStored }: Props) {
  const today = coachDay();
  const first = clientName.trim().split(/\s+/)[0] || 'the client';
  const { payload, error, loading, retry } = useDayLedger(email, undefined, true);
  const agendas = useSessionAgendas(email, today, active, onDirtyChange, onStored);

  // Undefined until the browser's copy has been read, so a run in progress never flashes Start.
  const [record, setRecord] = useState<RunRecord | null>();
  useEffect(() => { setRecord(loadRun(window.localStorage, email, today)); }, [email, today]);
  const update = (next: RunRecord) => { setRecord(next); saveRun(window.localStorage, email, today, next); };

  // The run's own agenda is the one on screen, whichever the list would open on.
  const wanted = record?.agendaId ?? null;
  const selectedId = agendas.selected?.agenda.agendaId ?? null;
  const [asked, setAsked] = useState<string | null>(null);
  useEffect(() => {
    if (!wanted || !agendas.loaded || asked === wanted) return;
    if (selectedId !== wanted) agendas.select(wanted);
    setAsked(wanted);
  }, [wanted, agendas.loaded, selectedId, asked]);
  const session = wanted && selectedId === wanted ? agendas.selected : null;
  const live = session ? agendas.live : null;
  const agenda = session?.agenda ?? null;
  const settling = record === undefined || !agendas.loaded || (wanted !== null && selectedId !== wanted && asked !== wanted);
  const phase = settling ? 'loading' : !agenda ? 'ready' : agenda.status === 'active' ? 'running' : 'ended';

  const day = payload?.days[today] ?? null;
  const plans = useMemo(() => runPlans(day?.nodes ?? []), [day]);
  const anatomy = useMemo(() => Object.fromEntries(Object.entries(dayAnatomyDemos(day?.nodes ?? [])).map(([name, spec]) => [cleanAgendaText(name), spec])), [day]);
  const sheet = useMemo(() => runSheetFor(plans, record ?? null), [plans, record]);
  const current = sheet.items[sheet.index] ?? null;
  const allDone = sheet.items.length > 0 && sheet.items.every(isFinished);
  const next = upNext(sheet);
  const setsLogged = sheet.items.reduce((sum, item) => sum + item.done, 0);

  // The steppers start from the set's plan, or from the set before it, until a thumb moves them.
  const setKey = current ? `${current.id}:${current.done}` : '';
  const [held, setHeld] = useState<{ key: string; values: SetValues } | null>(null);
  const values = held?.key === setKey ? held.values : current ? startingValues(current, record?.lines[current.id]?.sets ?? []) : ZERO;
  const unit = current ? loadUnit(currentPlan(current)) : 'lb';
  const change = (patch: Partial<SetValues>) => setHeld({ key: setKey, values: { ...values, ...patch } });

  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** The set just logged, while it can be taken back. */
  const [last, setLast] = useState<{ id: string; line: string; label: string } | null>(null);
  /** The id for a note started here, kept across retries so a stored-but-unanswered create is found, not refused. */
  const blankId = useRef<string | null>(null);

  // Coming back from another mode reads the plan again, and leaving sends the note on its way first.
  const wasActive = useRef(active);
  useEffect(() => {
    if (active && !wasActive.current) retry();
    if (!active && wasActive.current) void agendas.live?.flush();
    wasActive.current = active;
  }, [active]);

  // When the button under a thumb goes away (Start, the last Log set, End), focus moves to the heading that replaced it.
  const headingRef = useRef<HTMLHeadingElement>(null);
  const stage = phase === 'running' && allDone ? 'done' : phase;
  const lastStage = useRef(stage);
  useEffect(() => {
    if (lastStage.current !== 'loading' && lastStage.current !== stage) headingRef.current?.focus();
    lastStage.current = stage;
  }, [stage]);

  const act = async (work: () => Promise<string | null>) => {
    setBusy(true);
    setProblem(null);
    setProblem(await work().catch((cause) => (cause instanceof Error ? cause.message : 'That did not work.')));
    setBusy(false);
  };

  const start = () => void act(async () => {
    let todays = agendas.choices.find((choice) => choice.status === 'active' && choice.scheduledDate === today) ?? null;
    if (todays) agendas.select(todays.agendaId);
    else {
      todays = await startBlankAgenda(email, today, blankId.current ??= newAgendaId());
      blankId.current = null;
      agendas.add(todays);
    }
    setAsked(todays.agendaId);
    setLast(null);
    update(newRun(todays.agendaId, Date.now()));
    return null;
  });

  const log = () => {
    if (!current || !record || !live) return;
    const line = setNoteLine(current, values.reps, values.load, unit);
    const note = live.view().agenda.liveNote;
    const noted = `${note}${note && !note.endsWith('\n') ? '\n' : ''}${line}`;
    const fits = noted.length <= NOTE_LIMIT;
    if (fits) {
      live.setNote(noted);
      void live.flush();
    }
    update(logSet(sheet, record, values));
    setLast({ id: current.id, line: fits ? line : '', label: `${current.name}, set ${current.done + 1} ${fits ? 'is in the note' : 'is counted, but the note is full'}.` });
  };

  const undo = () => {
    if (!last || !record) return;
    const note = live?.view().agenda.liveNote ?? '';
    if (live && last.line && note.endsWith(last.line)) {
      live.setNote(note.slice(0, -last.line.length).replace(/\n$/, ''));
      void live.flush();
    }
    update(unlogSet(sheet, record, last.id));
    setLast(null);
  };

  const skip = () => {
    if (!record) return;
    update(skipExercise(sheet, record));
    setLast(null);
  };

  const end = () => { if (live) void act(() => live.change({ status: 'closed' })); };
  const reopen = () => { if (live) void act(() => live.change({ status: 'active' })); };

  // The demo: on the client's screen through the live call when one is joined, else 3D on this one.
  const spec = current ? anatomy[current.name] : undefined;
  const callDemo: DemoMedia | null = spec
    ? { kind: 'anatomy', motionId: spec.motionId, ...(spec.cameraPreset ? { cameraPreset: spec.cameraPreset } : {}), ...(spec.defaultPhase ? { defaultPhase: spec.defaultPhase } : {}) }
    : current?.demo ?? null;
  const [demoHere, setDemoHere] = useState<string | null>(null);
  const [sent, setSent] = useState<{ id: string; note: string; failed: boolean } | null>(null);
  const [sending, setSending] = useState(false);
  const sendToClient = () => {
    if (!current || !callDemo || !showOnCall) return;
    const { id, name } = current;
    setSending(true);
    setSent(null);
    showOnCall({ name, demo: callDemo })
      .then((result) => { if (result === 'shown') setSent({ id, note: `${name} is on ${first}'s screen. Hide it from the Cockpit.`, failed: false }); })
      .catch((cause) => setSent({ id, note: cause instanceof Error ? cause.message : 'That could not be shown.', failed: true }))
      .finally(() => setSending(false));
  };

  const noteId = useId();
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const noteText = agenda?.liveNote ?? '';
  // Folded, the note shows its latest lines, which is where a logged set lands.
  useEffect(() => { if (!noteOpen && noteRef.current) noteRef.current.scrollTop = noteRef.current.scrollHeight; }, [noteText, noteOpen]);

  const partners = current?.loop ? sheet.items.filter((item) => item.loop === current.loop && item.id !== current.id).map((item) => item.name).join(', ') : '';
  const undoLine = last && (
    <p className="srun-undo"><span role="status">{last.label}</span> <button type="button" className="srun-quiet" onClick={undo}>Undo</button></p>
  );

  return (
    <div className="srun" data-active={active || undefined}>
      <header className="srun-head">
        <button type="button" className="srun-back" aria-label="Back to the Cockpit" onClick={onExit}><span aria-hidden="true">‹</span></button>
        <h1><span>{clientName}</span><small>Run</small></h1>
        {record && agenda && <SessionClock since={record.startedAt} until={agenda.status === 'active' ? null : agenda.closedAt ?? agenda.updatedAt} />}
        {phase === 'running' && <button type="button" className="srun-end" disabled={busy} onClick={end}>End</button>}
      </header>

      <div className="srun-body">
        {error && <div className="srun-card" role="alert"><p>{error}</p><button type="button" className="srun-secondary" onClick={retry}>Try again</button></div>}
        {agendas.error && !agendas.loaded && <div className="srun-card" role="alert"><p>{agendas.error}</p><button type="button" className="srun-secondary" onClick={agendas.reload}>Try again</button></div>}
        {phase === 'loading' && !agendas.error && <p className="srun-card srun-muted" role="status">Loading the session…</p>}

        {phase === 'ready' && (
          <section className="srun-card srun-now" aria-labelledby={`${noteId}-stage`}>
            <p className="srun-eyebrow">Today</p>
            <h2 id={`${noteId}-stage`} ref={headingRef} tabIndex={-1}>{day?.heading ?? formatShortDate(today)}</h2>
            {plans.length > 0
              ? <p className="srun-plan">{plans.length} {plans.length === 1 ? 'exercise' : 'exercises'}, starting with {plans[0]!.name}.</p>
              : loading ? <p className="srun-plan" role="status">Loading today's plan…</p>
              : !error && <p className="srun-plan">No workout is published for today. You can still start the session for the agenda and the note.</p>}
            <div className="srun-controls">
              <button type="button" className="srun-primary" disabled={busy} onClick={start}>{busy ? 'Starting…' : 'Start session'}</button>
              {!plans.length && !loading && <button type="button" className="srun-secondary" onClick={() => onOpenBuild(today)}>Plan today in Build</button>}
            </div>
          </section>
        )}

        {phase === 'ended' && agenda && (
          <section className="srun-card srun-now" aria-labelledby={`${noteId}-stage`}>
            <p className="srun-eyebrow">{agenda.status === 'cancelled' ? 'Session cancelled' : 'Session ended'}</p>
            <h2 id={`${noteId}-stage`} ref={headingRef} tabIndex={-1}>{setsLogged} {setsLogged === 1 ? 'set' : 'sets'} logged with {first}</h2>
            <p className="srun-plan">The note and the agenda are saved. Closeout turns them into follow-ups.</p>
            {showOnCall && <p className="srun-plan">The video call is still running. End it from the Cockpit.</p>}
            <div className="srun-controls">
              {agenda.status === 'closed' && <a className="srun-primary" href={agenda.linkedSessionId
                ? `?view=sessions&session=${encodeURIComponent(agenda.linkedSessionId)}&tab=closeout`
                : `?view=sessions&agenda=${encodeURIComponent(agenda.agendaId)}`}>Open closeout</a>}
              <button type="button" className="srun-secondary" disabled={busy} onClick={reopen}>Reopen session</button>
              <button type="button" className="srun-secondary" onClick={onExit}>Back to the Cockpit</button>
            </div>
          </section>
        )}

        {phase === 'running' && agenda && (
          <>
            {!current ? (
              <section className="srun-card srun-now" aria-labelledby={`${noteId}-stage`}>
                <p className="srun-eyebrow">Now</p>
                <h2 id={`${noteId}-stage`} ref={headingRef} tabIndex={-1}>No plan today</h2>
                <p className="srun-plan">{loading ? 'Loading today\'s plan…' : 'No workout is published for today. The agenda and the note below still work.'}</p>
                <div className="srun-controls">
                  <button type="button" className="srun-secondary" onClick={() => onOpenBuild(today)}>Plan today in Build</button>
                </div>
              </section>
            ) : allDone ? (
              <section className="srun-card srun-now" aria-labelledby={`${noteId}-stage`}>
                <p className="srun-eyebrow">Now</p>
                <h2 id={`${noteId}-stage`} ref={headingRef} tabIndex={-1}>Last set logged</h2>
                <p className="srun-plan">Every exercise in today's plan is done or skipped: {setsLogged} {setsLogged === 1 ? 'set' : 'sets'} in the note.</p>
                <div className="srun-controls">
                  <button type="button" className="srun-primary" disabled={busy} onClick={end}>End session</button>
                  {undoLine}
                </div>
              </section>
            ) : (
              <section className="srun-card srun-now" aria-labelledby={`${noteId}-stage`}>
                <p className="srun-eyebrow"><span>Now</span><span>{setLabel(current)}</span></p>
                <h2 id={`${noteId}-stage`} ref={headingRef} tabIndex={-1}>{current.name}</h2>
                <p className="srun-plan">{planLine(currentPlan(current))}{current.rest && `, rest ${current.rest}`}</p>
                {partners && <p className="srun-plan">In rounds with {partners}</p>}
                {current.cue && <p className="srun-cue">{current.cue}</p>}
                <div className="srun-controls">
                  <Stepper label="Reps" value={values.reps} bounds={REPS} onChange={(reps) => change({ reps })} />
                  <Stepper label="Load" unit={unit} value={values.load} bounds={loadBounds(unit)} onChange={(load) => change({ load })} />
                  <button type="button" className="srun-primary" onClick={log}>Log set</button>
                  {showOnCall && callDemo
                    ? <button type="button" className="srun-secondary" disabled={sending} onClick={sendToClient}>{sending ? 'Sending…' : `Show ${spec ? '3D' : 'demo'} on ${first}'s screen`}</button>
                    : spec && <button type="button" className="srun-secondary" aria-expanded={demoHere === current.id} onClick={() => setDemoHere(demoHere === current.id ? null : current.id)}>{demoHere === current.id ? 'Hide 3D demo' : 'Show 3D demo'}</button>}
                  {sent?.id === current.id && <p className="srun-hint" data-failed={sent.failed || undefined} role={sent.failed ? 'alert' : 'status'}>{sent.note}</p>}
                  {!showOnCall && spec && demoHere === current.id && (
                    <div className="srun-demo">
                      <AnatomyRigPlayer anatomyDemo={spec} title={current.name} compact darkSurface />
                      <p className="srun-hint">This plays on your screen. Putting it on {first}'s screen needs a live call, started from the Cockpit.</p>
                    </div>
                  )}
                  <div className="srun-row">
                    <button type="button" className="srun-quiet" onClick={skip}>{current.done ? 'Stop here, move on' : 'Skip exercise'}</button>
                  </div>
                  {undoLine}
                </div>
              </section>
            )}

            {current && !allDone && (
              <section className="srun-card" aria-label="Next">
                <p className="srun-eyebrow">Next</p>
                {next
                  ? <><h3>{next.name}</h3>{next.prescribed && <p className="srun-plan">{next.prescribed}</p>}</>
                  : <p className="srun-plan">This is the last exercise today.</p>}
              </section>
            )}

            <section className="srun-card" aria-label="Agenda">
              <p className="srun-eyebrow">Agenda</p>
              {agenda.items.length > 0 ? (
                <ul className="srun-agenda">
                  {agenda.items.map((item) => (
                    <li key={item.id}>
                      <label data-checked={item.checked || undefined}>
                        <input type="checkbox" checked={item.checked} onChange={() => live?.toggle(item.id)} />
                        <span>{item.text}{item.tag && <small> {item.tag}</small>}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              ) : <p className="srun-plan">No agenda bullets for today.</p>}
            </section>
          </>
        )}

        {problem && <p className="srun-problem" role="alert">{problem}</p>}
      </div>

      {agenda && live && (
        <div className="srun-note" data-open={noteOpen || undefined}>
          <div className="srun-note-head">
            <label htmlFor={noteId}>Note</label>
            <AgendaSaveLine live={live} />
          </div>
          <textarea
            id={noteId}
            ref={noteRef}
            rows={noteOpen ? 5 : 2}
            maxLength={NOTE_LIMIT}
            value={noteText}
            placeholder="Type as the session goes. It saves by itself."
            onChange={(event) => live.setNote(event.target.value)}
            onFocus={(event) => {
              setNoteOpen(true);
              // Opening the note is to add to it: the cursor goes to the end, wherever the tap landed. A tap inside the open note still places it.
              const field = event.currentTarget;
              requestAnimationFrame(() => {
                field.setSelectionRange(field.value.length, field.value.length);
                field.scrollTop = field.scrollHeight;
              });
            }}
            onBlur={() => { setNoteOpen(false); void live.flush(); }}
          />
          {session?.otherNote != null && <p className="srun-hint" role="note" aria-label="The other note">The other note: {session.otherNote || '(empty)'}</p>}
        </div>
      )}
    </div>
  );
}
