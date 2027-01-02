import { useEffect, useState } from 'react';
import type { LedgerDay, LedgerExercise, LedgerNode, LedgerVideo } from '../lib/dayLedger';
import type { DayLedgerPayload } from '../lib/dayLedgerLoader';
import { DAY_STATE_LABEL, describeDay, formatMonthDay, type DayCell } from '../lib/todayDashboard';
import { Directions } from './WorkoutCompletionCard';

/**
 * The read-only Day Ledger (issue #461), drawn the same in Today's Program
 * Peek and the Client Cockpit: one published day's blocks, prescriptions and
 * cues, with what the client recorded in the Did column. A set with nothing
 * recorded is left blank; nothing here calls it missed.
 */

/**
 * Loads one client's week of ledgers from `/api/day-ledger`: the week holding
 * `date`, or today's week without one. Pass the same `date` while the coach
 * moves between days of a week, so switching days asks for nothing. `live`
 * asks production first (the Cockpit); otherwise the mirror answers (the Peek).
 */
export function useDayLedger(email: string, date: string | undefined, live: boolean) {
  const [payload, setPayload] = useState<DayLedgerPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ email });
    if (date) query.set('date', date);
    if (live) query.set('live', '1');
    setLoading(true);
    setError(null);
    fetch(`/api/day-ledger?${query}`, { signal: controller.signal, headers: { Accept: 'application/json' } })
      .then(async (response) => {
        const body = await response.json() as DayLedgerPayload & { error?: string };
        if (!response.ok) throw new Error(body.error || `Could not load this day (${response.status}).`);
        setPayload(body);
        setLoading(false);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : 'Could not load this day.');
        setLoading(false);
      });
    return () => controller.abort();
  }, [email, date, live, attempt]);

  return { payload, error, loading, retry: () => setAttempt((count) => count + 1) };
}

/** One day's dot, as Today draws it. Put it inside the button or link that selects the day. */
export function DayDot({ day }: { day: DayCell }) {
  return (
    <span
      className="today-day"
      data-state={day.state}
      data-today={day.isToday || undefined}
      data-past={day.isPast || undefined}
      data-draft={day.draft || undefined}
      data-plan-changed={day.planChanged || undefined}
      data-run={(day.runCount ?? 0) > 0 || undefined}
    >
      <span className="today-dot" />
    </span>
  );
}

/** "Mon Nov 23: Day A: Strength, some sets recorded", for a day control's label and hover text. */
export const dayLabel = (day: DayCell) => `${day.weekday} ${formatMonthDay(day.date)}: ${describeDay(day)}`;

/** The coach's notes are Markdown; the ledger honours `**bold**`, which is how they mark what matters, and shows the rest as written. */
function Prose({ text }: { text: string }) {
  return <>{text.split(/\*\*(.+?)\*\*/s).map((part, index) => (index % 2 ? <strong key={index}>{part}</strong> : part))}</>;
}

/** Puts an Exercise's demo in the client's call picture (#582, #601), through the live pane's Show row; present only while a live call is joined. */
export type ShowOnCall = (exercise: Pick<LedgerExercise, 'name' | 'demo'>) => Promise<'shown' | 'cancelled'>;

/** Opens a client video attached to a workout exercise/set in Messages. */
export type OpenLedgerVideo = (target: { conversationId: string; messageId: string }) => void;

function formatVideoLength(seconds: number | null) {
  if (seconds == null || !Number.isFinite(seconds)) return '';
  const whole = Math.round(seconds);
  return ` ${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function VideoBadges({ exerciseName, videos, onOpenVideo }: { exerciseName: string; videos: LedgerVideo[]; onOpenVideo?: OpenLedgerVideo }) {
  return (
    <span className="ledger-video-badges">
      {videos.map((video, index) => {
        const base = video.setLabel ? `Video · ${video.setLabel}` : videos.length > 1 ? `Video ${index + 1}` : 'Video';
        const text = `▶ ${base}${formatVideoLength(video.durationSeconds)}`;
        const aria = `Open client video for ${exerciseName}${video.setLabel ? ` (${video.setLabel})` : ''} in Messages`;
        if (!onOpenVideo) return <span key={video.messageId} className="ledger-video-badge" data-static>{text}</span>;
        return (
          <button
            key={video.messageId}
            type="button"
            className="ledger-video-badge"
            aria-label={aria}
            title={aria}
            onClick={() => onOpenVideo({ conversationId: video.conversationId, messageId: video.messageId })}
          >
            {text}
          </button>
        );
      })}
    </span>
  );
}

/** "Show on call" for one ledger row: says Shown for a moment, or why it was not; a show a later pick or Hide replaced goes back to idle. */
function ShowOnCallButton({ exercise, onShow }: { exercise: LedgerExercise; onShow: ShowOnCall }) {
  const [state, setState] = useState<'idle' | 'sending' | 'shown' | 'failed'>('idle');
  useEffect(() => {
    if (state !== 'shown' && state !== 'failed') return;
    const timer = window.setTimeout(() => setState('idle'), 2500);
    return () => window.clearTimeout(timer);
  }, [state]);
  const show = () => {
    setState('sending');
    onShow(exercise).then((result) => setState(result === 'shown' ? 'shown' : 'idle'), () => setState('failed'));
  };
  return (
    <button type="button" className="ledger-button ledger-show" data-small disabled={state === 'sending'} onClick={show} aria-label={`Show ${exercise.name} on call`}>
      {state === 'shown' ? 'Shown' : state === 'failed' ? 'Not sent, retry' : 'Show on call'}
    </button>
  );
}

function Exercise({ exercise, removed = false, onShowOnCall, onOpenVideo }: { exercise: Pick<LedgerExercise, 'name' | 'prescribed' | 'did'> & Partial<LedgerExercise>; removed?: boolean; onShowOnCall?: ShowOnCall; onOpenVideo?: OpenLedgerVideo }) {
  const logged = exercise.sets?.some((set) => set.done) ?? removed;
  const plan = [exercise.prescribed, exercise.rest ? `rest ${exercise.rest}` : ''].filter(Boolean).join(' · ');
  return (
    <div className="ledger-row">
      <span className="ledger-name">
        {exercise.name}
        {removed && <span className="ledger-tag">removed</span>}
        {exercise.anatomyDemo?.motionId && <span className="ledger-tag">3D</span>}
        {exercise.markers?.map((marker) => <span key={marker} className="ledger-marker">{marker}</span>)}
        {exercise.videos && exercise.videos.length > 0 && <VideoBadges exerciseName={exercise.name} videos={exercise.videos} onOpenVideo={onOpenVideo} />}
        {onShowOnCall && !removed && exercise.kind === 'exercise' && exercise.demo && <ShowOnCallButton exercise={exercise as LedgerExercise} onShow={onShowOnCall} />}
      </span>
      {/* The column headings are hidden from screen readers, so each value carries its own column name. */}
      <span className="ledger-plan">{plan && <span className="sr-only">Plan: </span>}{plan}</span>
      <span className="ledger-did" data-kind={logged ? 'values' : 'ticks'}>
        {exercise.did && <span className="sr-only">Did: </span>}
        {/* The comma sits outside each set, so a long list wraps between sets and never inside one. */}
        {exercise.did.split(', ').flatMap((set, index) => [index > 0 ? ', ' : '', <span key={index}>{set}</span>])}
        {exercise.direction && <Directions direction={exercise.direction} />}
      </span>
      {exercise.cue && <p className="ledger-cue"><Prose text={exercise.cue} /></p>}
    </div>
  );
}

function Node({ node, top, onShowOnCall, onOpenVideo }: { node: LedgerNode; top: boolean; onShowOnCall?: ShowOnCall; onOpenVideo?: OpenLedgerVideo }) {
  if (node.kind === 'exercise') return top ? <section className="ledger-section"><Exercise exercise={node} onShowOnCall={onShowOnCall} onOpenVideo={onOpenVideo} /></section> : <Exercise exercise={node} onShowOnCall={onShowOnCall} onOpenVideo={onOpenVideo} />;
  const label = [node.label, node.rest ? `rest ${node.rest}` : ''].filter(Boolean).join(' · ');
  const body = (
    <>
      {(node.title || label || node.markers.length > 0) && (
        <p className="ledger-head">
          {node.title && <strong>{node.title}</strong>}
          {label && <span>{label}</span>}
          {node.markers.map((marker) => <span key={marker} className="ledger-marker">{marker}</span>)}
        </p>
      )}
      {node.notes && <p className="ledger-notes"><Prose text={node.notes} /></p>}
      {node.children.map((child) => <Node key={child.key} node={child} top={false} onShowOnCall={onShowOnCall} onOpenVideo={onOpenVideo} />)}
    </>
  );
  return top ? <section className="ledger-section">{body}</section> : <div className="ledger-sub">{body}</div>;
}

/** The line under a day's heading: how much was recorded, each lookup labelled on its own, and the plan-changed warning. */
export function LedgerStatus({ day }: { day: LedgerDay }) {
  // An upcoming day has nothing to report, but an unavailable lookup is still worth saying.
  const facts = [day.logged, day.ticks].filter((text) => !(day.upcoming && text.startsWith('no ')));
  const chip = day.upcoming ? 'upcoming' : day.state === 'some' || day.state === 'recorded' ? DAY_STATE_LABEL[day.state] : null;
  return (
    <>
      <p className="ledger-status">
        {chip && <span className="ledger-chip" data-tone={day.upcoming ? 'plain' : undefined}>{chip}</span>}
        {facts.map((text, index) => <span key={text}>{index > 0 ? '· ' : ''}{text}</span>)}
      </p>
      {day.planChanged && <p className="ledger-alert">Plan changed after start{day.orphans ? `: ${day.orphans}` : ''}</p>}
    </>
  );
}

export default function DayLedgerView({ day, onShowOnCall, onOpenVideo }: { day: LedgerDay; onShowOnCall?: ShowOnCall; onOpenVideo?: OpenLedgerVideo }) {
  return (
    <div className="ledger">
      {day.nodes.length > 0 && <p className="ledger-columns" aria-hidden="true"><span>Exercise</span><span>Plan</span><span>Did</span></p>}
      {day.nodes.map((node) => <Node key={node.key} node={node} top onShowOnCall={onShowOnCall} onOpenVideo={onOpenVideo} />)}
      {day.nodes.length === 0 && <p className="ledger-empty">This workout is no longer published. What was recorded on it is below.</p>}
      {day.removed.length > 0 && (
        <section className="ledger-section">
          {day.removed.map((exercise) => <Exercise key={exercise.name} exercise={{ name: exercise.name, prescribed: '', did: exercise.done }} removed />)}
        </section>
      )}
    </div>
  );
}
