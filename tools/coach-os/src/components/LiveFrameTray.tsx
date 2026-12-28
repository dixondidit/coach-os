import { Suspense, lazy, useEffect, useState } from 'react';
import '../../../../src/components/dashboard/communication.css';
import type { LibraryStill } from '../../../../src/components/dashboard/FrameMarkup';
import type { AnatomyDemoSpec } from '../../../../src/lib/anatomyDemo';
import { frameTimeLabel } from '../../../../src/lib/frameMarkup';
import { markupDraftKey } from '../../../../src/lib/replyDrafts';
import { UnsavedDrafts, useReplyDrafts } from '../../../../src/components/dashboard/ReplyDraftStatus';
import { forgetStillUpload, insertStillUpload, loadStillUpload, newStillUpload, recordStillLanded } from '../../../../src/lib/stillUploads';
import { startLiveStills, stillsRefused, uploadLiveStills, type LiveFrame, type LiveStillsJob } from '../lib/liveStills';

const FrameMarkup = lazy(() => import('../../../../src/components/dashboard/FrameMarkup'));

/** Keeps the tray's unfinished uploads apart from Messages'. */
export const liveMarkupScope = (email: string) => `live-session:${email.trim().toLowerCase()}`;
export const liveMarkupKey = (sessionId: string) => `live:${sessionId}`;

/** The selected Cockpit day's Exercises that have a library demo, to compare a frame with. */
export type LibraryDay = { date: string; names: string[]; anatomyDemos?: Record<string, AnatomyDemoSpec> };

/** Puts a grabbed frame on the client's call screen for the coach to draw on (#602); present only while joined with the client. */
export type ShowFrame = (frame: LiveFrame) => Promise<'shown' | 'cancelled'>;

type Open = { key: string; openWith?: number };

/** "Show on call" for one frame: says Shown for a moment, or that it was not sent; a show a later one or Hide replaced goes back to idle. */
function ShowFrameButton({ frame, onShow }: { frame: LiveFrame; onShow: ShowFrame }) {
  const [state, setState] = useState<'idle' | 'sending' | 'shown' | 'failed'>('idle');
  useEffect(() => {
    if (state !== 'shown' && state !== 'failed') return;
    const timer = window.setTimeout(() => setState('idle'), 2500);
    return () => window.clearTimeout(timer);
  }, [state]);
  const show = () => {
    setState('sending');
    onShow(frame).then((result) => setState(result === 'shown' ? 'shown' : 'idle'), () => setState('failed'));
  };
  return (
    <button type="button" className="ledger-button" data-small disabled={state === 'sending'} onClick={show} aria-label={`Show the frame at ${frameTimeLabel(frame.timeMs / 1000)} on call`}>
      {state === 'sending' ? 'Sending…' : state === 'shown' ? 'Shown' : state === 'failed' ? 'Not sent, retry' : 'Show on call'}
    </button>
  );
}

/** "the still" or "2 stills", or capitalised to open a sentence. */
const stillsLabel = (count: number, capital = false) => (count === 1 ? `${capital ? 'The' : 'the'} still` : `${count} stills`);

/**
 * Frames grabbed during a live call (#582): a strip of thumbnails under the
 * call. Clicking one opens it in frame markup beside the call, which keeps
 * running; from there the coach draws, compares it with a library demo still of
 * the day's Exercises, and sends the stills to the client's messages. The
 * strip lasts while the Cockpit is open, after the call ends too. A markup
 * left unsent is kept as a draft in Coach OS (issue #79) and offered again on the next visit. Given
 * `onShowFrame` (while joined with the client), each frame also has Show on
 * call, which puts it on the client's screen for the coach to draw on (#602).
 */
export default function LiveFrameTray({ email, clientName, sessionId, frames, libraryDay, onShowFrame }: {
  email: string;
  clientName: string;
  /** The session the frames came from, which keys their markup draft. */
  sessionId: string | null;
  frames: LiveFrame[];
  libraryDay: LibraryDay | null;
  onShowFrame?: ShowFrame | null;
}) {
  const [open, setOpen] = useState<Open | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The client's Always notify by email (#337), read as the markup opens so a new draft starts with it.
  const [notifyByDefault, setNotifyByDefault] = useState<boolean | null>(null);
  const scope = liveMarkupScope(email);
  const currentKey = sessionId ? liveMarkupKey(sessionId) : null;
  // A stored reply whose images are uploading, or stopped with the reason; Retry sends the same stills again.
  const [upload, setUpload] = useState<{ job: LiveStillsJob; error: string | null; running: boolean } | null>(null);
  // A copy in IndexedDB lets a reload offer an unfinished upload again (#604); it goes when the upload finishes or is dismissed.
  const restoreNext = () => {
    void loadStillUpload(scope).then((stored) => {
      if (!stored) return;
      const job = { email, messageId: stored.messageId, files: stored.files, uploads: stored.uploads, landed: new Set(stored.landed) };
      setUpload((current) => current ?? { job, error: `${stillsLabel(job.files.length, true)} did not finish sending before the page reloaded.`, running: false });
    });
  };
  useEffect(restoreNext, [scope]);
  /** Deletes the stored copy, then takes the job off the tray (unless another has replaced it) and offers the next one. */
  const letGo = (job: LiveStillsJob) => forgetStillUpload(job.messageId).then(() => {
    setUpload((current) => (current?.job === job ? null : current));
    restoreNext();
  });
  const runUpload = (job: LiveStillsJob) => {
    setUpload({ job, error: null, running: true });
    setNotice(null);
    uploadLiveStills(job, (position) => void recordStillLanded(job.messageId, position)).then(
      () => {
        setNotice(`Sent ${stillsLabel(job.files.length)} to ${clientName}'s messages.`);
        void letGo(job);
      },
      (failure) => {
        setUpload({ job, error: (failure as Error).message || 'The stills did not finish uploading.', running: false });
        // A refusal will not change on a reload, so the stored copy goes; the error stays until Dismiss.
        if (stillsRefused(failure)) void forgetStillUpload(job.messageId);
      },
    );
  };

  const drafts = useReplyDrafts(email)!;
  const waiting = drafts.list().filter(({ key }) => key.startsWith('live:') && key !== currentKey && key !== open?.key);
  const discard = async (key: string) => {
    if (!window.confirm('Discard this mark-up? The stills and drawings will be lost.')) return;
    setNotice(await drafts.draft(key).discard());
  };

  const loadLibraryStills = libraryDay && libraryDay.names.length > 0 ? async (): Promise<LibraryStill[]> => libraryDay.names.flatMap((name): LibraryStill[] => {
    const anatomyDemo = libraryDay.anatomyDemos?.[name];
    const stills: LibraryStill[] = [{
      id: name,
      name,
      load: async () => {
        const url = new URL('/api/client-communication/demo-still', window.location.origin);
        url.searchParams.set('email', email);
        url.searchParams.set('workoutDate', libraryDay.date);
        url.searchParams.set('exercise', name);
        const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
        if (!response.ok) throw new Error(response.status === 404 ? `${name} has no library still.` : 'The library still could not load.');
        return response.blob();
      },
    }];
    if (anatomyDemo?.motionId) {
      stills.push({
        id: `${name}:anatomy`,
        name: `${name} (3D Pose)`,
        anatomyDemo,
        load: async () => { throw new Error('Capture a 3D snapshot to compare.'); },
      });
    }
    return stills;
  }) : undefined;

  const openMarkup = (next: Open) => {
    setOpen(next);
    setNotifyByDefault(null);
    void fetch(`/api/client-communication?email=${encodeURIComponent(email)}&view=settings`)
      .then((response) => (response.ok ? response.json() : {}))
      .then((data: { emailRepliesByDefault?: boolean }) => setNotifyByDefault(data.emailRepliesByDefault === true), () => setNotifyByDefault(false));
  };

  if (!frames.length && !waiting.length && !notice && !open && !upload && !drafts.unsaved) return null;
  const date = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

  return (
    <div className="live-tray">
      {frames.length > 0 && (
        <>
          <p className="live-note">Grabbed frames · click one to mark it up and send it{onShowFrame ? ', or show it on the call to draw on it live' : ''}</p>
          <ol className="live-tray-strip" aria-label="Grabbed frames">
            {frames.map((frame) => (
              <li key={frame.timeMs}>
                <button type="button" onClick={() => currentKey && openMarkup({ key: currentKey, openWith: frame.timeMs })} aria-label={`Mark up the frame at ${frameTimeLabel(frame.timeMs / 1000)}`}>
                  <img src={frame.thumb} alt="" />
                  <span>{frameTimeLabel(frame.timeMs / 1000)}</span>
                </button>
                {onShowFrame && <ShowFrameButton frame={frame} onShow={onShowFrame} />}
              </li>
            ))}
          </ol>
        </>
      )}
      {waiting.map((draft) => (
        <p key={draft.key} className="live-note">
          Unsent mark-up from {draft.title} ({draft.content.frames.length} {draft.content.frames.length === 1 ? 'still' : 'stills'}){' '}
          <button type="button" className="ledger-button" data-small onClick={() => openMarkup({ key: draft.key })}>Open</button>{' '}
          <button type="button" className="ledger-button" data-small data-danger onClick={() => void discard(draft.key)}>Discard</button>
        </p>
      ))}
      <UnsavedDrafts drafts={drafts} shown={[open?.key]} />
      {notice && <p className="live-note" role="status">{notice}</p>}
      {upload?.running && <p className="live-note" role="status">Sending {stillsLabel(upload.job.files.length)}…</p>}
      {upload && !upload.running && (
        <p className="live-error" role="alert">
          {upload.error}{' '}
          <button type="button" className="ledger-button" data-small onClick={() => runUpload(upload.job)}>Retry</button>{' '}
          {/* Once its upload URLs lapse, Retry cannot finish the reply; letting it go frees the tray to send again. The reply stays in the client's thread, its images shown as not finished once the upload window closes. */}
          <button type="button" className="ledger-button" data-small data-danger onClick={() => void letGo(upload.job)}>Dismiss</button>
        </p>
      )}
      {open && notifyByDefault === null && <p className="live-note" role="status">Opening the mark-up…</p>}
      {open && notifyByDefault !== null && (
        <div className="communication">
          <Suspense fallback={<p className="live-note" role="status">Opening the mark-up…</p>}>
            <FrameMarkup
              drafts={drafts}
              draft={drafts.draft(markupDraftKey(open.key), open.key === currentKey ? { conversationId: null, title: `live session ${date}` } : undefined)}
              title={open.key === currentKey ? `live session ${date}` : drafts.draft(open.key).view().title}
              clientName={clientName}
              notifyByDefault={notifyByDefault}
              grabbed={open.key === currentKey ? frames : []}
              openWith={open.openWith}
              loadLibraryStills={open.key === currentKey ? loadLibraryStills : undefined}
              onSend={async (stills, body, notify, sent) => {
                if (upload) throw new Error('The last stills are still uploading. Send these when they finish.');
                const job = await startLiveStills(email, stills, body, notify, sent);
                // Stored before any bytes go and before the draft is deleted, so a reload loses neither.
                await insertStillUpload(newStillUpload({ messageId: job.messageId, scope, conversationId: null, files: job.files, uploads: job.uploads, landed: [] }));
                await drafts.confirmSent(sent);
                runUpload(job);
              }}
              onClose={() => setOpen(null)}
            />
          </Suspense>
        </div>
      )}
    </div>
  );
}
