import { useEffect, useRef, useState, type ReactNode } from 'react';
import { formatVideoSetLabel } from '../../lib/clientVideoViews';
import { briefLine, type BriefExercise, type BriefFacts, type PreviousVideo, type SuggestedExercise, type VideoBrief } from '../../lib/videoBriefs';
import { markTime, playbackStart } from '../../lib/videoMarks';
import { shortIsoDate } from '../../utils/date';
import { MessageVideoFrame } from './MessageVideo';

const day = (at: number) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const workoutDay = (date: string) => shortIsoDate(date, new Date().getFullYear());

function suggested(exercise: SuggestedExercise) {
  if (exercise.mode === 'exercise') return exercise.name;
  return [exercise.name, exercise.workoutTitle, workoutDay(exercise.workoutDate), formatVideoSetLabel(exercise.round, exercise.side)].filter(Boolean).join(' · ');
}

/** What was prescribed and logged, a line for each set. */
function Work({ exercise }: { exercise: BriefExercise }) {
  const setLabel = formatVideoSetLabel(exercise.round, exercise.side);
  return <>
    <strong>{[exercise.name, exercise.sets.length > 1 && setLabel, exercise.workoutDate && workoutDay(exercise.workoutDate)].filter(Boolean).join(' · ')}</strong>
    {exercise.sets.length
      ? <ul>{exercise.sets.map(set => <li key={`${set.round} ${set.side}`}>{formatVideoSetLabel(set.round, set.side)}: planned {set.planned}, {set.done ? `logged ${set.done}` : set.ticked ? 'ticked, no numbers logged' : 'nothing logged'}</li>)}</ul>
      : <span className="comm-muted">{exercise.workoutDate ? 'Its sets are no longer in the plan.' : 'Not from a workout, so nothing was prescribed.'}</span>}
  </>;
}

/**
 * Coach OS only (issue #85): what an agent gathered about this video, for the
 * coach alone. The times move the video, and nothing here enters a reply. What
 * was prescribed, logged and said before is looked up as it opens, and again
 * when the coach changes the exercise of a video in the thread (`about`).
 */
export default function ReviewBrief({ brief, open, about, busy, loadFacts, loadPlayback, archiveUrl, onShow, onCompare, onConfirm, onDismiss }: {
  brief: VideoBrief;
  /** Starts open on a video that is still waiting. */
  open: boolean;
  about: string;
  busy: boolean;
  loadFacts: () => Promise<BriefFacts>;
  loadPlayback: (messageId: string) => Promise<string>;
  archiveUrl: (messageId: string) => string;
  /** Moves the video: a rep plays from there, a point to check rests on its frame. */
  onShow: (timeMs: number, play: boolean) => void;
  /** Puts the previous video beside this one, or takes it away. */
  onCompare: (beside: ReactNode) => void;
  onConfirm: (exercise: SuggestedExercise) => Promise<void>;
  onDismiss: (lines: string[]) => Promise<void>;
}) {
  const [shown, setShown] = useState(open);
  const [facts, setFacts] = useState<BriefFacts | null>(null);
  const [failure, setFailure] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState('');
  const comparing = useRef('');
  function compare(previous: PreviousVideo | null) {
    comparing.current = previous?.messageId ?? '';
    onCompare(previous && <PreviousPlayer previous={previous} loadPlayback={loadPlayback} archiveUrl={archiveUrl(previous.messageId)} onClose={() => compare(null)} />);
  }
  useEffect(() => {
    if (!shown) return;
    let current = true;
    // What was looked up before may be about another exercise.
    setFailure(''); setFacts(null);
    loadFacts().then(loaded => {
      if (!current) return;
      setFacts(loaded);
      if (comparing.current && loaded.previous?.messageId !== comparing.current) compare(null);
    }, (error: Error) => {
      if (!current) return;
      setFailure(error.message || 'The workout and previous video could not load.');
      if (comparing.current) compare(null);
    });
    return () => { current = false; };
  }, [shown, about, attempt]);
  useEffect(() => () => onCompare(null), []);

  async function run(work: Promise<void>) {
    setWorking(true); setProblem('');
    try { await work; } catch (error) { setProblem((error as Error).message || 'That did not work. Try again.'); }
    finally { setWorking(false); }
  }
  const off = busy || working;
  const done = (line: string) => brief.dismissed.includes(line);
  const line = (id: string, label: string, content: ReactNode) => <li key={id}>
    <span className="comm-brief-label">{label}</span>
    <button type="button" className="comm-brief-dismiss" disabled={off} aria-label={`Dismiss ${label}`} title="Dismiss" onClick={() => void run(onDismiss(facts && lines.length === 1 ? [briefLine.all] : [id]))}>×</button>
    <div>{content}</div>
  </li>;
  const { question, pain, exercise, repsMs, checks } = brief;
  const previous = facts?.previous;
  const lines = [
    question !== undefined && line(briefLine.question, 'Asked', question ?? 'No question with this video.'),
    ...pain.map(words => line(briefLine.pain(words), 'Pain, in their words', <q>{words}</q>)),
    facts?.exercise ? !done(briefLine.exercise) && line(briefLine.exercise, 'Work', <Work exercise={facts.exercise} />)
      : facts && !done(briefLine.suggestion) && line(briefLine.suggestion, exercise ? 'Suggested exercise' : 'Exercise', exercise
        ? <>{suggested(exercise)} <button type="button" disabled={off} onClick={() => void run(onConfirm(exercise))}>Confirm</button></>
        : 'None attached.'),
    repsMs.length > 0 && line(briefLine.reps, 'Reps', <span className="comm-brief-times">{repsMs.map((timeMs, index) =>
      <button type="button" key={timeMs} aria-label={`Rep ${index + 1} at ${markTime(timeMs)}`} onClick={() => onShow(timeMs, true)}><b>{index + 1}</b> {markTime(timeMs)}</button>)}</span>),
    facts?.exercise && !done(briefLine.previous) && line(briefLine.previous, 'Previous video', previous
      ? <>{day(previous.sentAt)} <button type="button" onClick={() => { compare(previous); }}>Compare</button>
        {previous.reply ? previous.reply.body ? <> Your next reply: <q>{previous.reply.body}</q></> : ' You replied without text.' : ' No reply that was clearly about it.'}</>
      : 'No earlier video of this exercise to play.'),
    ...checks.map(({ timeMs, place }) => line(briefLine.check(timeMs), 'Place to look', <><button type="button" onClick={() => onShow(timeMs, false)}>{markTime(timeMs)}</button> {place}</>)),
  ].filter(Boolean);
  // Dismissing the last line left dismisses the whole brief.
  if (facts && !lines.length) return null;
  return <details className="comm-brief" open={open} onToggle={event => setShown(event.currentTarget.open)}>
    <summary>Review brief</summary>
    <ul>{lines}</ul>
    {!facts && !failure && <p className="comm-muted" role="status">Looking up the workout and previous video…</p>}
    {failure && <p className="comm-error" role="alert">{failure} <button type="button" onClick={() => setAttempt(count => count + 1)}>Try again</button></p>}
    {problem && <p className="comm-error" role="alert">{problem}</p>}
    <p className="comm-muted comm-brief-foot">From an agent. Only you see this. <button type="button" className="comm-text-link" disabled={off} onClick={() => void run(onDismiss([briefLine.all]))}>Dismiss brief</button></p>
  </details>;
}

/** The previous video, silent so the two never talk over each other. Its archive copy when there is one, else Stream. */
function PreviousPlayer({ previous: { messageId, sentAt, video, marks }, loadPlayback, archiveUrl, onClose }: { previous: PreviousVideo; loadPlayback: (messageId: string) => Promise<string>; archiveUrl: string; onClose: () => void }) {
  const [local, setLocal] = useState(Boolean(video.archived_at));
  const [stream, setStream] = useState('');
  const [failure, setFailure] = useState('');
  const title = `Previous video, ${day(sentAt)}`;
  const startMs = playbackStart(marks, video.duration_seconds);
  useEffect(() => {
    if (local) return;
    if (video.status !== 'ready') { setFailure('The archive copy could not play.'); return; }
    let current = true;
    loadPlayback(messageId).then(playback => {
      if (!current) return;
      const url = new URL(playback);
      url.searchParams.set('startTime', String(Math.floor(startMs / 1000)));
      url.searchParams.set('muted', 'true');
      setStream(url.toString());
    }, (error: Error) => { if (current) setFailure(error.message || 'The video could not load.'); });
    return () => { current = false; };
  }, [messageId, local]);
  return <figure className="comm-brief-previous">
    <figcaption>{title} <button type="button" onClick={onClose}>Close</button></figcaption>
    {failure ? <p className="comm-video-box" role="alert">{failure}</p>
      : local ? <video src={archiveUrl} aria-label={title} controls muted autoPlay playsInline style={{ aspectRatio: String(video.aspect ?? 9 / 16), maxHeight: '70vh' }}
        onLoadedMetadata={event => { event.currentTarget.currentTime = startMs / 1000; }} onError={() => setLocal(false)} />
      : stream ? <MessageVideoFrame src={stream} aspect={video.aspect} title={title} /> : <p className="comm-video-box" role="status">Loading video…</p>}
  </figure>;
}
