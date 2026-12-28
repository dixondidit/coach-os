import { Fragment, Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from 'react';
import './communication.css';
import type { CoachBranding } from '../../lib/coachBranding';
import { DashboardIslandProvider, useDashboardRuntime, isSignedOut } from '../../lib/dashboardRuntime';
import SignedOutNotice from './SignedOutNotice';
import MessageVideo, { videoPlayable, type MessageVideoSeek, type MessageVideoView } from './MessageVideo';
import MessageImages, { type MessageImageDelivery, type MessageImageSource } from './MessageImages';
import { CLIENT_VIDEO_LIMITS, COACH_VIDEO_LIMITS, videoProblem } from '../../lib/clientVideoLimits';
import { COACH_IMAGE_CONTENT_TYPES } from '../../lib/coachReplyLimits';
import type { MessageImageView } from '../../lib/coachReplyImageViews';
import { formatDateKey, parseDateKey, shortIsoDate } from '../../utils/date';
import { UploadCancelledError, UploadWindowClosedError, continuesUpload, fileFingerprint, forgetUpload, pendingUpload, readVideoDuration, rememberUpload, tusUpload, type VideoIntent } from '../../lib/clientVideoUpload';
import { clipLength, readImageDimensions, stageAttachment, stageClientVideo, uploadImage, type StagedAttachment, type StagedImage } from '../../lib/coachReplyUpload';
import type { LibraryStill, MarkupStill } from './FrameMarkup';
import type { VoiceOverTake } from './VoiceOverRecorder';
import { conversationDraftKey, draftQuery, EMPTY_DRAFT, markupDraftKey, NEW_MESSAGE_DRAFT, type DraftSend, type ReplyDraft } from '../../lib/replyDrafts';
import ReplyDraftStatus, { draftText, unsentMarkup, UnsavedDrafts, useReplyDrafts } from './ReplyDraftStatus';
import { withoutDismissed, type BriefFacts, type SuggestedExercise } from '../../lib/videoBriefs';
import type { VideoMarkChange, VideoMarks } from '../../lib/videoMarks';
import type { VideoSuggestion } from '../../lib/videoSuggestions';
import { forgetStillUpload, insertStillUpload, loadStillUpload, newStillUpload, recordStillLanded } from '../../lib/stillUploads';
import type { FileNoteView } from '../../lib/clientFileNotes';
import FileNoteControl from './FileNoteControl';
import MessageLaterControl from './MessageLaterControl';
import { laterLabel, type LaterChoice, type MessageLater } from '../../lib/messageLater';
import type { CoachAttachableWorkout, ConversationVideoContext } from '../../lib/clientCommunication';
import { formatVideoSetLabel, type VideoExerciseContext } from '../../lib/clientVideoViews';
import VideoContextControl, { type LibraryExerciseOption, type VideoContextSaveInput } from './VideoContextControl';

// Coach OS only, so the client dashboard never downloads the drawing code.
const FrameMarkup = lazy(() => import('./FrameMarkup'));
const ReviewBrief = lazy(() => import('./ReviewBrief'));

type Message = { id: string; sender: 'coach' | 'client'; body: string; created_at: number; notification_status?: string; video?: MessageVideoView; images?: MessageImageView[]; file_note?: FileNoteView };
/** A reply video sent from frame markup (issue #291) rather than the composer: where it goes, with what, and its measured length. */
type VideoReply = { conversationId: string; body: string; notify: boolean; durationSeconds: number; sent: DraftSend; rest: boolean };
/**
 * `intent` is what the message was first sent with, so Resume replays that message and nothing else.
 * `transfer` is set while the bytes are on their way to Stream; aborting it pauses the upload (issue #519).
 * `saved` once the message is stored. A saved upload that stops, by Pause or a failure, is `paused`: it waits
 * for Resume or Cancel without locking the panel. `failed` is a message that was never stored.
 */
type VideoUpload = { kind: 'video'; file: File; messageId: string | null; intent?: VideoIntent; sent: number; total: number; waiting: boolean; phase: 'checking' | 'uploading' | 'paused' | 'failed'; error?: string; reply?: VideoReply; from?: ReplyDraft | null; transfer?: AbortController; saved?: boolean };
/** A coach reply's images on their way: `done` of `count` are in, and `sent` counts bytes across all of them. */
type ImagesUpload = { kind: 'images'; messageId: string; done: number; count: number; sent: number; total: number; phase: 'uploading' | 'failed'; error?: string };
/** What a retry needs: the reply is stored once, and each one-time upload URL takes its image once. */
type ImagesJob = {
  messageId: string; request: Record<string, unknown>; items: StagedImage[]; uploads: { position: number; url: string; expiresAt?: number }[] | null; landed: Set<number>; conversationId: string | null;
  /** Staged in the composer, which empties once the reply is stored; frame markup (issue #289) keeps its own draft. */
  fromComposer: boolean;
  tried?: boolean;
  /** The composer's draft (issue #79), until the reply is known to be stored; or the markup's, as it was sent. */
  draft?: ReplyDraft | null;
  sent?: DraftSend | null;
  /** Frame markup waits for the reply to be stored, or for the reason it was not. */
  stored?: { resolve: () => void; reject: (failure: unknown) => void };
};
/** A frame markup open on a client's video, or an unsent one to resume. */
type MarkupTarget = { sourceMessageId: string; conversationId: string; title: string; videoContext?: VideoExerciseContext | null; marks?: VideoMarks | null; suggestions?: VideoSuggestion[] };
/** What a send from a draft says. `conversationId` is the conversation it goes to; without one it starts its own. */
const written = ({ content }: DraftSend, notifyByDefault: boolean, conversationId?: string) => ({
  body: content.body.trim(), notify: content.notify ?? notifyByDefault,
  ...(conversationId ? { conversationId } : { ...(content.workoutDate ? { workoutDate: content.workoutDate } : {}), ...(content.occurrenceId ? { occurrenceId: content.occurrenceId } : {}) }),
});
const imageRequest = (item: StagedImage) => ({ contentType: item.file.type, sizeBytes: item.file.size, width: item.width, height: item.height, ...(item.source ? { sourceVideoMessageId: item.source.videoMessageId, sourceTimeMs: item.source.timeMs } : {}) });
const waitingVideo = (message: Message) => Boolean(message.video && !message.video.abandoned && (message.video.status === 'uploading' || message.video.status === 'processing'));
const waitingAttachment = (message: Message) => waitingVideo(message) || Boolean(message.images?.some(image => image.status === 'uploading' && !image.abandoned));
/**
 * Folds a status poll's newest page into the loaded thread: each message it
 * carries replaces the loaded one with the same ID, messages not yet loaded
 * join it, and older pages loaded with Earlier messages stay. The result keeps
 * the server's order, oldest first by time then ID.
 */
const mergeNewest = (loaded: Message[], newest: Message[]) => {
  const latest = new Map(newest.map(message => [message.id, message]));
  const known = new Set(loaded.map(message => message.id));
  return [...loaded.map(message => latest.get(message.id) ?? message), ...newest.filter(message => !known.has(message.id))]
    .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
};
/** A reply's email waits for its attachment to land, so it is not offered for retry before then. */
const attachmentInFlight = (message: Message) => message.video?.status === 'uploading' || Boolean(message.images?.some(image => image.status === 'uploading'));
/** A refusal (too long, too large, not yours, window closed) will not succeed on retry. */
const refused = (failure: unknown) => { const status = (failure as { status?: number }).status; return failure instanceof UploadWindowClosedError || (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429); };
const replySent = (message: Message) => message.notification_status === 'failed' ? 'Reply sent. Email notification failed; you can retry it below.' : message.notification_status === 'sent' ? 'Reply sent. Email notification sent.' : 'Reply sent.';
const ATTACH_ACCEPT = [...COACH_IMAGE_CONTENT_TYPES, 'video/*'].join(',');
type Thread = { id: string; title: string; workout_date: string | null; exercise_name: string | null; occurrence_id?: string | null; updated_at: number; excerpt?: string; unread?: number; addressed_at?: number | null; coach_read_at?: number; video_context?: ConversationVideoContext; later?: MessageLater; laters?: Record<string, MessageLater> };
type Workout = { date: string; title: string; exercises?: { occurrenceId: string; name: string }[] };
/** One choice from a client message's Later menu (issue #82). `save` stores it, or throws with the reason. */
export type LaterTask = { kind: MessageLater['kind']; text: string; save: (choice: LaterChoice) => Promise<void> };
/** `owner` names the signed-in client on the dashboard, so a shared browser never resumes another account's video. */
type Props = {
  formCheckHref?: string;
  onFormState?: (state: 'idle' | 'draft' | 'busy') => void;
  onLater?: (task: LaterTask) => void;
  /** Counts up when what the messages wait for may have changed elsewhere on the page: the inbox and open conversation are read again. */
  refreshKey?: number; endpoint: string; owner?: string; coach?: boolean; clientName: string; readOnly?: boolean; branding?: CoachBranding; onDirtyChange?: (dirty: boolean) => void; onOpenWorkout?: (date: string, context: string) => void; focusMessage?: { conversationId: string; messageId?: string; revision: number } | null };
const dateLabel = (value: number) => new Date(value).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const shortDateLabel = (value: number, nowYear: number) => {
  const date = new Date(value);
  return date.toLocaleDateString('en-US', date.getFullYear() === nowYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
};
const timeOnlyLabel = (value: number) => new Date(value).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const recapComposePrefix = (dateKey: string | null) => {
  const parsed = parseDateKey(dateKey);
  if (!parsed) return '';
  const formatted = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).format(parsed);
  return `Re: ${formatted} session recap: `;
};
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function RefreshIcon() {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" /></svg>;
}
function PlusIcon() {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 5v14" /><path d="M5 12h14" /></svg>;
}
function BackChevronIcon() {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>;
}
function RowChevronIcon() {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="comm-row-chevron"><path d="M9 18l6-6-6-6" /></svg>;
}
function VideoIcon() {
  return <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2" y="6" width="14" height="12" rx="2" /><path d="M16 10l5-3v10l-5-3z" /></svg>;
}
function SendArrowIcon() {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5" /><path d="M5 12l7-7 7 7" /></svg>;
}

export default function CommunicationPanel({ branding, ...props }: Props) {
  return (
    <DashboardIslandProvider branding={branding}>
      <CommunicationPanelInner {...props} />
    </DashboardIslandProvider>
  );
}

function CommunicationPanelInner({ formCheckHref, onFormState, onLater, refreshKey = 0, endpoint, owner = '', coach = false, clientName, readOnly: propReadOnly = false, onDirtyChange, onOpenWorkout, focusMessage }: Omit<Props, 'branding'>) {
  const runtime = useDashboardRuntime();
  const coachName = runtime.branding.coachName;
  const readOnly = runtime.readOnly || propReadOnly;
  const [isMobile, setIsMobile] = useState(false);
  const [mobileView, setMobileView] = useState<'list' | 'detail'>('list');
  const [threads, setThreads] = useState<Thread[]>([]);
  const [workouts, setWorkouts] = useState<Workout[]>([]);
  const [videoWorkouts, setVideoWorkouts] = useState<CoachAttachableWorkout[] | null>(null);
  const [choiceError, setChoiceError] = useState(false);
  const [choiceRetry, setChoiceRetry] = useState(0);
  const [libraryExercises, setLibraryExercises] = useState<LibraryExerciseOption[]>([]);
  const libraryRequest = useRef<Promise<LibraryExerciseOption[]> | null>(null);
  const [focusedMessageId, setFocusedMessageId] = useState<string | null>(null);
  const handledFocusRevision = useRef<number>(0);
  const pendingFocusMessageId = useRef<string | null>(null);
  const [latestFeedback, setLatestFeedback] = useState<{ body: string; created_at: number; workout_date: string | null } | null>(null);
  const [selected, setSelected] = useState<Thread | null>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [messages, setMessages] = useState<Message[]>([]);
  // Coach OS only: what the coach had read when the open conversation was opened, so newer client messages stand apart.
  const [readBefore, setReadBefore] = useState<number | null>(null);
  // A tap on a still's timestamp chip: which video to play, from where (issue #290). `nonce` makes a second tap on the same chip count.
  const [seek, setSeek] = useState<MessageVideoSeek & { messageId: string } | null>(null);
  const [listMore, setListMore] = useState(false);
  const [listCursor, setListCursor] = useState<string | null>(null);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [filter, setFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [signedOut, setSignedOut] = useState(false);
  const [notice, setNotice] = useState('');
  // What the client is writing. The coach's composer shows its Coach OS draft instead (issue #79).
  const [typed, setTyped] = useState({ body: '', workoutDate: '', occurrenceId: '' });
  const drafts = useReplyDrafts(coach && !readOnly ? new URLSearchParams(endpoint.split('?')[1]).get('email') : null);
  const composer = drafts?.draft(selected ? conversationDraftKey(selected.id) : NEW_MESSAGE_DRAFT, { conversationId: selected?.id ?? null, title: selected ? threadDisplayTitle(selected) : '' }) ?? null;
  const { body, workoutDate, occurrenceId } = composer?.content ?? typed;
  const write = (change: Partial<typeof typed>) => { if (composer) composer.change(change); else setTyped(previous => ({ ...previous, ...change })); };
  // Typing waits until Coach OS has said what it holds, so it never starts a second draft.
  const draftLoading = Boolean(drafts && !drafts.loaded && !drafts.error);
  const [contextOpen, setContextOpen] = useState(false);
  // This client's Always notify by email setting (issue #337): where every composer's Also notify by email starts.
  const [notifyDefault, setNotifyDefault] = useState(false);
  const notify = composer ? composer.content.notify ?? notifyDefault : false;
  const [summary, setSummary] = useState('');
  const [privateNote, setPrivateNote] = useState('');
  const [savedBrief, setSavedBrief] = useState({ summary: '', privateNote: '' });
  const [summaryPage, setSummaryPage] = useState(0);
  const [editingBrief, setEditingBrief] = useState(false);
  const requestGeneration = useRef(0);
  const detailGeneration = useRef(0);
  const listGeneration = useRef(0);
  const endpointRef = useRef(endpoint);
  endpointRef.current = endpoint;
  const sending = useRef(false);
  const pendingSend = useRef<{ signature: string; messageId: string } | null>(null);
  const messagesListRef = useRef<HTMLOListElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollToBottom = useRef(false);
  const earlierScrollAnchor = useRef<{ messageId: string; top: number } | null>(null);
  useEffect(() => {
    if (coach || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(max-width: 720px)');
    setIsMobile(media.matches);
    const onChange = (event: MediaQueryListEvent) => setIsMobile(event.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [coach]);
  const masterDetail = !coach && isMobile;
  const showInbox = !formCheckHref && (!masterDetail || mobileView === 'list');
  const showConversation = !masterDetail || mobileView === 'detail';
  // On a phone the inbox and the thread replace each other, taking the focused
  // button with them. Opening from the inbox focuses the thread's heading; Back
  // focuses the inbox button it came from: a thread's id, or 'new' (#524 L3).
  const focusView = useRef<'detail' | 'list' | null>(null);
  const inboxOrigin = useRef<string | null>(null);
  const inboxRef = useRef<HTMLElement | null>(null);
  const newButtonRef = useRef<HTMLButtonElement | null>(null);
  const threadHeading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (focusView.current === 'detail' && showConversation) {
      threadHeading.current?.focus({ preventScroll: true });
      focusView.current = null;
    } else if (focusView.current === 'list' && showInbox) {
      const origin = inboxOrigin.current;
      const button = (origin && origin !== 'new' && inboxRef.current?.querySelector<HTMLElement>(`[data-thread-id="${CSS.escape(origin)}"]`))
        || newButtonRef.current
        || inboxRef.current?.querySelector<HTMLElement>('[data-new-message]');
      button?.focus();
      focusView.current = null;
      inboxOrigin.current = null;
    }
  });
  const [upload, setUpload] = useState<VideoUpload | ImagesUpload | null>(null);
  const [formCheck, setFormCheck] = useState(false);
  // The weekly check-in prompt (#409) and session recap links (#489) open /dashboard/messages?compose=1.
  const [composeOnOpen, setComposeOnOpen] = useState(false);
  const prefillBody = useRef('');
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const [staged, setStaged] = useState<StagedAttachment | null>(null);
  const [staging, setStaging] = useState(false);
  const stagingGeneration = useRef(0);
  const imagesJob = useRef<ImagesJob | null>(null);
  const [markup, setMarkup] = useState<MarkupTarget | null>(null);
  const markupRequest = useRef(0);
  // Unsent replies (issue #79). A video's is written in its mark-up; `live:` ones wait beside the live call.
  const unsent = drafts?.list() ?? [];
  const videoDrafts = unsent.flatMap(({ key, conversationId, title, content, writtenBy }) => key.startsWith('video:') ? [{ sourceMessageId: key.slice('video:'.length), conversationId: conversationId ?? '', title, content, writtenBy }] : []);
  /**
   * A stored reply's images job is kept in IndexedDB until it finishes or is
   * let go (issue #604), so after a reload this client's unfinished one comes
   * back here with Retry, which carries it on with the same upload URLs.
   */
  function rememberImages(job: ImagesJob) {
    if (!coach || !job.uploads) return Promise.resolve();
    return insertStillUpload(newStillUpload({ messageId: job.messageId, scope: endpoint, conversationId: job.conversationId, files: job.items.map(item => item.file), uploads: job.uploads, landed: [...job.landed] }));
  }
  function restoreImages() {
    if (!coach || readOnly) return;
    void loadStillUpload(endpoint).then(stored => {
      if (!stored) return;
      const job: ImagesJob = { messageId: stored.messageId, request: {}, items: stored.files.map(file => ({ file, previewUrl: '', width: null, height: null })), uploads: stored.uploads, landed: new Set(stored.landed), conversationId: stored.conversationId, fromComposer: false };
      const total = stored.files.reduce((sum, file) => sum + file.size, 0);
      const sent = stored.files.reduce((sum, file, position) => sum + (job.landed.has(position) ? file.size : 0), 0);
      setUpload(current => {
        if (current || imagesJob.current) return current;
        imagesJob.current = job;
        return { kind: 'images', messageId: job.messageId, done: job.landed.size, count: job.items.length, sent, total, phase: 'failed', error: 'These images did not finish uploading before the page reloaded.' };
      });
    });
  }
  useEffect(restoreImages, [endpoint, coach, readOnly]);
  /**
   * Let the images job go: its stored copy is deleted first, so a reload right
   * after never brings it back. The reply stays in its thread as far as it got.
   */
  function dropImagesJob() {
    const job = imagesJob.current;
    if (!job) { setUpload(null); return; }
    void forgetStillUpload(job.messageId).then(() => {
      if (imagesJob.current !== job) return;
      imagesJob.current = null;
      setUpload(previous => previous?.kind === 'images' && previous.messageId === job.messageId ? null : previous);
      restoreImages();
    });
  }
  const uploading = upload !== null && (upload.phase === 'checking' || upload.phase === 'uploading');
  // One video at a time: a paused one keeps its place until it is resumed or cancelled.
  const videoPaused = upload?.kind === 'video' && upload.phase === 'paused';
  const hasFailedComposerUpload = upload !== null && upload.phase === 'failed' && (upload.kind === 'images' ? Boolean(imagesJob.current?.fromComposer) : !upload.reply);
  // Coach OS finishes or cancels one attachment before staging the next, so a retry never loses its files.
  const attachLocked = upload !== null || staging || busy || readOnly;
  const hasTypedBody = Boolean(body.trim()) && body.trim() !== prefillBody.current.trim();
  // The coach's text is kept as a draft; only what is attached can be lost.
  const hasDraft = (!coach && hasTypedBody) || staged !== null || (!coach && staging) || hasFailedComposerUpload;
  const dirty = hasDraft || summary !== savedBrief.summary || privateNote !== savedBrief.privateNote;
  useEffect(() => {
    onFormState?.(uploading || busy ? 'busy' : dirty || upload ? 'draft' : 'idle');
  }, [onFormState, uploading, busy, dirty, upload]);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => {
    // Leaving mid-upload loses the progress: a video resumes when the same file is picked again; a stored reply's images come back with Retry (#604).
    const guard = (event: BeforeUnloadEvent) => { if ((dirty && !onDirtyChange) || uploading) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [dirty, onDirtyChange, uploading]);

  async function api(query: Record<string, string> = {}, input?: unknown, signal?: AbortSignal) {
    const url = new URL(endpoint, window.location.origin);
    const impersonate = new URL(window.location.href).searchParams.get('impersonate');
    if (impersonate && !coach) url.searchParams.set('impersonate', impersonate);
    Object.entries(query).forEach(([key, value]) => url.searchParams.set(key, value));
    const init: RequestInit = { method: input ? 'POST' : 'GET', signal: signal ?? AbortSignal.timeout(35_000), headers: input ? { 'Content-Type': 'application/json' } : {}, body: input ? JSON.stringify(input) : undefined };
    // Coach mode talks to Coach OS's own API, which never sits behind Access.
    const response = coach ? await fetch(url, init) : await runtime.apiFetch(url, init);
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(result.error || 'Messages could not be loaded. Try again.'), { status: response.status });
    return result;
  }
  /** `<endpoint>/<kind>[/<messageId>]<suffix>`, keeping the endpoint's query (Coach OS passes the client's email). */
  function attachmentUrl(kind: 'images' | 'videos', messageId: string | null, suffix = '', query: Record<string, string> = {}) {
    const url = new URL(endpoint, window.location.origin);
    url.pathname = `${url.pathname.replace(/\/$/, '')}/${kind}${messageId ? `/${encodeURIComponent(messageId)}` : ''}${suffix}`;
    const impersonate = new URL(window.location.href).searchParams.get('impersonate');
    if (impersonate && !coach) url.searchParams.set('impersonate', impersonate);
    Object.entries(query).forEach(([key, value]) => url.searchParams.set(key, value));
    return url;
  }
  async function attachmentRequest(url: URL, input?: unknown, fallback = 'The video could not be sent. Try again.') {
    const init: RequestInit = { method: input ? 'POST' : 'GET', signal: AbortSignal.timeout(35_000), headers: input ? { 'Content-Type': 'application/json' } : {}, body: input ? JSON.stringify(input) : undefined };
    const response = coach ? await fetch(url, init) : await runtime.apiFetch(url, init);
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(result.error || fallback), { status: response.status });
    return result;
  }
  async function loadPlayback(messageId: string) {
    const data = await attachmentRequest(attachmentUrl('videos', messageId, '/playback'));
    if (!data.delivery?.iframeUrl) throw new Error('The video could not load.');
    return data.delivery.iframeUrl as string;
  }
  /** Coach OS only (issue #83): the still a video rests on until it plays. */
  async function loadPoster(messageId: string, timeSeconds: number) {
    const url = attachmentUrl('videos', messageId, '/poster');
    url.searchParams.set('timeSeconds', String(timeSeconds));
    return (await attachmentRequest(url)).poster.url as string;
  }
  /**
   * Where a still's chip leads: the source video in this thread, if it can still
   * play. The client's plays from Stream until it expires; Coach OS also plays
   * its archive copy afterwards.
   */
  function sourceOf(source: NonNullable<MessageImageView['source']>): MessageImageSource {
    const video = messages.find(message => message.id === source.video_message_id)?.video;
    const playable = video && (video.status === 'ready' || (coach && video.status === 'expired' && Boolean(video.archived_at)));
    return { jump: playable ? () => setSeek(previous => ({ messageId: source.video_message_id, timeMs: source.time_ms, nonce: (previous?.nonce ?? 0) + 1 })) : null };
  }
  /**
   * Coach OS only (issue #293): the library demo still of the Exercise this
   * video or conversation is about, fetched through Coach OS so frame markup
   * can draw it into a compare still. None when the Exercise has no library still.
   */
  async function loadDemoStills(thread: Thread, videoContext?: VideoExerciseContext | null): Promise<LibraryStill[]> {
    const url = new URL(endpoint, window.location.origin);
    url.pathname = `${url.pathname.replace(/\/$/, '')}/demo-still`;
    const workoutParam = videoContext ? videoContext.workoutDate : thread.workout_date;
    const occurrenceParam = videoContext ? videoContext.occurrenceId : thread.occurrence_id;
    const exerciseParam = videoContext ? videoContext.exerciseName : thread.exercise_name;
    const stableIdParam = videoContext ? videoContext.exerciseStableId : null;
    for (const [key, value] of [['workoutDate', workoutParam], ['occurrenceId', occurrenceParam], ['exercise', exerciseParam], ['exerciseStableId', stableIdParam]] as const) if (value) url.searchParams.set(key, value);
    const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
    const name = exerciseParam || thread.exercise_name || thread.title;
    const rawHeader = response.headers.get('X-Anatomy-Demo');
    let headerAnatomy = undefined;
    if (rawHeader) {
      try { headerAnatomy = JSON.parse(decodeURIComponent(rawHeader)); } catch { /* ignore invalid header */ }
    }
    if (response.status === 404) {
      const payload = await response.json().catch(() => ({})) as { anatomyDemo?: LibraryStill['anatomyDemo'] };
      if (payload.anatomyDemo?.motionId) {
        return [{
          id: 'demo:anatomy',
          name: `${name} (3D Pose)`,
          anatomyDemo: payload.anatomyDemo,
          load: async () => { throw new Error('Capture a 3D snapshot to compare.'); },
        }];
      }
      return [];
    }
    if (!response.ok) throw new Error(((await response.json().catch(() => ({}))) as { error?: string }).error || 'The library still could not load.');
    const image = await response.blob();
    const stills: LibraryStill[] = [{ id: 'demo', name, thumb: URL.createObjectURL(image), load: async () => image }];
    if (headerAnatomy?.motionId) {
      stills.push({
        id: 'demo:anatomy',
        name: `${name} (3D Pose)`,
        anatomyDemo: headerAnatomy,
        load: async () => image,
      });
    }
    return stills;
  }
  /** Coach OS only: lazily load the Exercise Library index for unscheduled exercise autocomplete. None when it cannot load. */
  function loadLibraryExercises(): Promise<LibraryExerciseOption[]> {
    if (!coach) return Promise.resolve([]);
    libraryRequest.current ??= fetch('/api/library-exercise-index', { signal: AbortSignal.timeout(15_000), headers: { Accept: 'application/json' } })
      .then(async (response) => {
        if (!response.ok) { libraryRequest.current = null; return []; }
        const payload = await response.json() as { exercises?: LibraryExerciseOption[] };
        if (!Array.isArray(payload.exercises)) { libraryRequest.current = null; return []; }
        setLibraryExercises(payload.exercises);
        return payload.exercises;
      })
      .catch(() => { libraryRequest.current = null; return []; });
    return libraryRequest.current;
  }
  function threadDisplayTitle(thread: Thread) {
    if (thread.exercise_name) return thread.exercise_name;
    if (coach && thread.video_context?.exercise_name) {
      const count = thread.video_context.tagged_exercises.length;
      return count > 1 ? `${thread.video_context.exercise_name} (+${count - 1})` : thread.video_context.exercise_name;
    }
    return thread.title;
  }
  const threadDisplayWorkoutDate = (thread: Thread | null) =>
    thread ? (thread.workout_date || (coach ? thread.video_context?.workout_date : null) || null) : null;
  const threadDisplaySetLabel = (thread: Thread | null) =>
    coach && thread?.video_context?.workout_date ? formatVideoSetLabel(thread.video_context.set_round, thread.video_context.set_side) : null;
  async function loadImages(messageId: string) {
    const data = await attachmentRequest(attachmentUrl('images', messageId, '/delivery'), undefined, 'Images could not load.');
    return (data.images || []) as MessageImageDelivery[];
  }
  /**
   * Coach OS only (issue #288): make sure the archive MP4 of a message video is
   * on disk, then give its same-origin URL (a frame grab needs the same thing).
   * Stream builds the MP4 on the first ask and a long clip takes a while to
   * land, so Coach OS answers `pending` until the copy is there.
   */
  async function ensureArchive(messageId: string, onProgress: (percent: number | null) => void = () => undefined) {
    const url = attachmentUrl('videos', messageId, '/archive');
    for (let attempt = 0; attempt < 200; attempt++) {
      const result = await attachmentRequest(url, {});
      if (result.status === 'archived') {
        setMessages(previous => previous.map(item => item.id === messageId && item.video ? { ...item, video: { ...item.video, archived_at: item.video.archived_at || Date.now() } } : item));
        return String(url);
      }
      onProgress(typeof result.percentComplete === 'number' ? result.percentComplete : null);
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
    throw new Error('The archive copy is taking too long. Try again in a few minutes.');
  }
  // In turn, so the last one asked for wins: Mark up and the message's own editor can each close mid-save.
  const markWrites = useRef<Promise<unknown>>(Promise.resolve());
  /** Coach OS only (issue #78): set the coach's own movement marks on a client's video, or clear them. */
  async function saveVideoMarks(messageId: string, change: VideoMarkChange | null) {
    const write = markWrites.current.then(() => attachmentRequest(attachmentUrl('videos', messageId, '/marks'), { action: change ? 'set' : 'clear', ...change, setBy: 'coach' }, 'The marks could not be saved.'));
    markWrites.current = write.catch(() => undefined);
    const { marks } = await write;
    setMessages(previous => previous.map(item => item.id === messageId && item.video ? { ...item, video: { ...item.video, marks } } : item));
    dismissMarkFailure(messageId);
    return marks as VideoMarks | null;
  }
  // Saves from Mark up that failed after it closed, by video.
  const [markFailures, setMarkFailures] = useState<Record<string, string>>({});
  function dismissMarkFailure(messageId: string) { setMarkFailures(({ [messageId]: _, ...rest }) => rest); }
  // What was dismissed never waits again, so a thread or list asked for before that does not bring it back.
  const dismissedSuggestions = useRef(new Set<string>());
  const stillSuggested = (messageId: string, suggestions: VideoSuggestion[] = []) => suggestions.filter(({ id }) => !dismissedSuggestions.current.has(`${messageId} ${id}`));
  /** Coach OS only (issue #84): the stills an agent suggests for a video as they are now, or once the coach has dismissed `ids`. */
  async function updateSuggestions(messageId: string, ids?: string[]) {
    const { suggestions } = await attachmentRequest(attachmentUrl('videos', messageId, '/suggestions'), ids && { action: 'dismiss', ids }, 'The suggestions could not be dismissed. Try again.') as { suggestions: VideoSuggestion[] };
    ids?.forEach(id => dismissedSuggestions.current.add(`${messageId} ${id}`));
    setMessages(previous => previous.map(item => item.id === messageId && item.video ? { ...item, video: { ...item.video, suggestions } } : item));
    setMarkup(previous => previous?.sourceMessageId === messageId ? { ...previous, suggestions } : previous);
  }
  // As for suggestions: a thread asked for before a dismissal does not bring the line back.
  const dismissedBriefLines = useRef(new Map<string, string[]>());
  /** Coach OS only (issue #85): the coach is done with these lines of a video's review brief. */
  async function dismissBrief(messageId: string, streamUid: string | undefined, lines: string[]) {
    const { brief } = await attachmentRequest(attachmentUrl('videos', messageId, '/brief'), { action: 'dismiss', streamUid, lines }, 'This could not be dismissed. Try again.');
    const footage = `${messageId} ${streamUid}`;
    dismissedBriefLines.current.set(footage, [...dismissedBriefLines.current.get(footage) ?? [], ...lines]);
    setMessages(previous => previous.map(item => item.id === messageId && item.video?.stream_uid === streamUid ? { ...item, video: { ...item.video!, brief } } : item));
  }
  /** Attaches what a brief suggests, as if the coach had picked it. Only a click on Confirm gets here. */
  async function confirmExercise(messageId: string, exercise: SuggestedExercise) {
    if (exercise.mode === 'set') {
      const { workoutDate: date, occurrenceId: occurrence, round, side } = exercise;
      return saveVideoContext(messageId, { mode: 'set', workoutDate: date, occurrenceId: occurrence, round, side });
    }
    const named = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ');
    const match = (await loadLibraryExercises()).find(({ canonicalName }) => named(canonicalName) === named(exercise.name));
    return saveVideoContext(messageId, { mode: 'exercise', exerciseName: match?.canonicalName ?? exercise.name, exerciseStableId: match?.stableId ?? null });
  }
  /** `<client>-<yyyy-mm-dd>-<exercise-or-title>`: what a downloaded video is saved as. */
  function downloadName(message: Message) {
    const videoCtx = message.video?.context;
    const setSuffix = videoCtx?.round != null ? `set ${videoCtx.round}${videoCtx.side ? ` ${videoCtx.side}` : ''}` : '';
    const topic = videoCtx?.exerciseName || selected?.exercise_name || (coach ? selected?.video_context?.exercise_name : null) || selected?.title || 'video';
    const words = [clientName, formatDateKey(new Date(message.created_at)), topic, setSuffix].filter(Boolean).join(' ');
    return words.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  }
  async function refreshThread(conversationId: string, generation = requestGeneration.current) {
    if (generation !== requestGeneration.current) return null;
    const detailGen = ++detailGeneration.current;
    const detail = await api({ conversationId });
    if (generation !== requestGeneration.current || detailGen !== detailGeneration.current) return detail;
    setSelected(detail.conversation); setMessages(detail.messages); setOlderCursor(detail.nextCursor || null);
    return detail;
  }
  /**
   * Send a video as a message: a client's form check, or the coach's reply video
   * from Coach OS (issue #287), which may also ask for the email and was
   * checked when it was staged. Its length and size are checked first; then the
   * message is stored and shows straight away, and the bytes go to Cloudflare
   * Stream. Picking the same file again resumes its upload only from where it
   * was sent and with no new note (issue #518); `resume` is the Resume button's
   * explicit retry of a known message. A voice-over from frame markup brings
   * its own `reply` and leaves the composer alone; `stored` settles once the
   * reply is stored, or with the reason it was not.
   */
  async function sendVideo(file: File, checkedDuration?: number | null, reply?: VideoReply, stored?: { resolve: () => void; reject: (failure: unknown) => void }, resume?: { messageId: string; intent: VideoIntent; saved?: boolean; from?: ReplyDraft | null }) {
    if (readOnly || uploading) return;
    const generation = requestGeneration.current;
    let saved = Boolean(resume?.saved);
    // Whether this send's start request answered; until then the composer still holds what it sent.
    let started = false;
    setError(''); setNotice('');
    setUpload({ kind: 'video', file, messageId: null, sent: 0, total: file.size, waiting: false, phase: 'checking', reply, saved });
    // The coach's note comes from its draft, the one it was first sent from on Resume. Held from the click on, so what another browser writes meanwhile never goes unseen.
    let from = saved || reply ? null : resume ? resume.from ?? null : composer;
    let held: DraftSend | null = null;
    /** Nothing was sent, and the draft says why. */
    const stopped = (failure: unknown, triedAs?: string) => {
      setError((failure as Error).message);
      const again = resume && !refused(failure);
      if (triedAs && refused(failure)) forgetUpload(triedAs);
      setUpload(previous => again && previous?.kind === 'video' ? { ...previous, messageId: resume.messageId, intent: resume.intent, from, phase: 'failed' } : null);
    };
    if (from) try { held = await from.beginSend(); } catch (failure) { stopped(failure); return; }
    const durationSeconds = checkedDuration === undefined ? await readVideoDuration(file) : checkedDuration;
    const problem = videoProblem({ sizeBytes: file.size, durationSeconds }, coach ? COACH_VIDEO_LIMITS : CLIENT_VIDEO_LIMITS);
    if (problem) { from?.release(); setUpload(null); if (stored) stored.reject(new Error(problem)); else setError(problem); return; }
    const context = reply ? { conversationId: reply.conversationId } : selected ? { conversationId: selected.id } : { ...(workoutDate ? { workoutDate } : {}), ...(occurrenceId ? { occurrenceId } : {}) };
    const draft = body.trim();
    const current: VideoIntent = { body: reply ? reply.body : draft, ...context, ...(coach ? { notify: reply ? reply.notify : notify } : {}) };
    // Coach OS names the client in its endpoint, so the same clip sent to two of them is two messages.
    const uploader = `${endpoint} ${owner}`;
    const fingerprint = fileFingerprint(file);
    // A voice-over's mark-up knows its identity and what it says now.
    const pending = resume ?? (reply ? null : pendingUpload(uploader, fingerprint, current));
    let messageId = pending?.messageId ?? reply?.sent.messageId ?? crypto.randomUUID();
    let intent = pending?.intent ?? current;
    // A pending entry that knows its conversation was stored before the page reloaded.
    if (pending && 'threadId' in pending && pending.threadId) saved = true;
    // Coach OS knows a reply it stored even when its answer never came: that one is finished as it was sent.
    if (pending && !saved && !reply && drafts) saved = await drafts.wentAlready(pending.messageId);
    if (saved && from) { from.release(); from = null; held = null; }
    // Resume keeps a draft written since the failure for elsewhere or with another note, and the composer stays where it is.
    const ownsComposer = !reply && (!resume || (from !== null && from === composer) || continuesUpload(resume, current));
    if (from && held) {
      // What the draft says now is what goes, under the identity this clip was first tried with.
      if (pending) try { held = await from.sendAs(held, pending.messageId); } catch (failure) { stopped(failure, pending.messageId); return; }
      messageId = held.messageId;
      intent = written(held, notifyDefault, intent.conversationId);
    }
    rememberUpload({ owner: uploader, fingerprint, messageId, intent });
    setUpload(previous => previous?.kind === 'video' ? { ...previous, messageId, intent, from, phase: 'uploading', saved } : previous);
    try {
      const data = await attachmentRequest(attachmentUrl('videos', null, '', saved ? {} : reply ? draftQuery(reply.sent, true) : draftQuery(held)), { messageId, ...intent, sizeBytes: file.size, durationSeconds });
      const delivered: Message & { conversation_id: string } = data.message;
      rememberUpload({ owner: uploader, fingerprint, messageId, intent, threadId: delivered.conversation_id });
      saved = true; started = true;
      setUpload(previous => previous?.kind === 'video' ? { ...previous, saved } : previous);
      if (from && held) { from.finishSend(held); held = null; }
      if (stored && reply) await drafts?.confirmSent(reply.sent, reply.rest);
      stored?.resolve(); stored = undefined;
      // Opening another conversation meanwhile leaves that view and its draft alone.
      const sameView = generation === requestGeneration.current;
      // A voice-over (sent or resumed) never came from the composer, so its draft stays.
      if (!reply && sameView) {
        // Attaching is locked while a video upload is pending, so a staged clip is this one.
        setFormCheck(false); setStaged(null);
        if (!coach) pendingScrollToBottom.current = true;
        if (ownsComposer && !coach) {
          prefillBody.current = '';
          write({ body: '' });
        }
      }
      // Shown only where it belongs: the composer it came from, or the thread it went to (a voice-over resumed from another conversation is neither).
      const here = sameView && (ownsComposer || selected?.id === delivered.conversation_id);
      if (here) setMessages(previous => previous.some(item => item.id === delivered.id) ? previous : [...previous, delivered]);
      if (!selected && ownsComposer) {
        // Open its conversation at once (titled as the server titles it), so a reply typed during the upload or after Pause goes there.
        // The fetch fills in the rest; it is not awaited, so a slow one never holds back the upload or its Pause.
        if (sameView) {
          const day = workouts.find(workout => workout.date === intent.workoutDate);
          const exercise = day?.exercises?.find(item => item.occurrenceId === intent.occurrenceId)?.name ?? null;
          setSelected({ id: delivered.conversation_id, title: exercise || day?.title || intent.body.slice(0, 70) || 'Video', workout_date: intent.workoutDate ?? null, exercise_name: exercise, occurrence_id: intent.occurrenceId ?? null, updated_at: delivered.created_at });
        }
        void refreshThread(delivered.conversation_id, generation).catch(() => undefined); void loadList().catch(() => undefined);
      }
      let landed: Message = delivered;
      if (data.upload) {
        const transfer = new AbortController();
        setUpload(previous => previous?.kind === 'video' ? { ...previous, transfer } : previous);
        await tusUpload({ url: data.upload.url, file, signal: transfer.signal, onState: state => setUpload(previous => previous?.kind === 'video' ? { ...previous, ...state } : previous) });
        setUpload(previous => previous?.kind === 'video' ? { ...previous, transfer: undefined } : previous);
      }
      // Confirming is what tells the client; the coach confirms even a retry whose bytes are already in.
      if (data.upload || coach) {
        const finished = await attachmentRequest(attachmentUrl('videos', messageId, '/uploaded'), {});
        if (finished.message) landed = finished.message;
      }
      forgetUpload(messageId);
      setUpload(null);
      setNotice(coach ? replySent(landed) : 'Video sent. It will play here once it has processed.');
      if (here) await refreshThread(delivered.conversation_id, generation).catch(() => undefined);
      void loadList().catch(() => undefined);
    } catch (failure) {
      // Stored after all, and only the answer lost: Resume carries on with it.
      if (from && held && await from.failSend(held, failure)) saved = true;
      setSignedOut(isSignedOut(failure));
      // Paused, or stopped after the message was stored: it and its pending entry stay for Resume, or for picking the same file again.
      if (failure instanceof UploadCancelledError || (saved && !refused(failure))) {
        const error = failure instanceof UploadCancelledError ? undefined : (failure as Error).message;
        setUpload(previous => previous?.kind === 'video' ? { ...previous, saved, phase: 'paused', waiting: false, transfer: undefined, error } : previous);
        // Recovered after a reload but never started: the composer's clip, and its note when it was the saved one, leave it to Resume.
        if (!started && !reply && generation === requestGeneration.current) {
          setStaged(null);
          // The coach's note went with its draft.
          if (ownsComposer && !composer) setTyped(current => current.body.trim() === intent.body ? { ...current, body: '' } : current);
        }
        return;
      }
      // Not stored yet: the markup shows why and keeps the recording for another try.
      if (stored) { stored.reject(failure); setUpload(null); if (refused(failure)) forgetUpload(messageId); return; }
      if (refused(failure)) {
        forgetUpload(messageId); setUpload(null);
        // Its note had gone from another tab as a reply of its own.
        if (saved) void drafts?.refresh(true);
        setError(composer && saved && (failure as { status?: number }).status === 409 ? 'This video was not sent, because its note already went as its own reply. Send it again.' : (failure as Error).message);
        return;
      }
      setUpload(previous => previous?.kind === 'video' ? { ...previous, phase: 'failed', error: (failure as Error).message } : previous);
    }
  }
  /**
   * Send a voice-over from frame markup (issue #291) as a reply video in the
   * conversation that holds the client's video. Resolves once the reply is
   * stored; the bytes then upload here, with the composer's progress and
   * Resume. Its file fingerprint keeps a retry on the same message.
   */
  function sendVoiceOver(target: MarkupTarget, take: VoiceOverTake, text: string, wantsEmail: boolean, sent: DraftSend, rest: boolean) {
    return new Promise<void>((resolve, reject) => {
      if (readOnly) { reject(new Error('This is a read-only preview. Messaging is disabled.')); return; }
      if (uploading) { reject(new Error('Another reply is still uploading. Send this voice-over when it finishes.')); return; }
      if (videoPaused) { reject(new Error('A paused video is waiting. Resume or cancel it, then send this voice-over.')); return; }
      void sendVideo(take.file, take.durationSeconds, { conversationId: target.conversationId, body: text, notify: wantsEmail, durationSeconds: take.durationSeconds, sent, rest }, { resolve, reject });
    });
  }
  /**
   * Send the coach's reply with images (issue #287). Storing it shows it in the
   * thread at once and returns one direct-upload URL per image; each image then
   * goes to Cloudflare Images, and confirming them tells the client.
   */
  function sendImages(items: StagedImage[]) {
    const context = selected ? { conversationId: selected.id } : { ...(workoutDate ? { workoutDate } : {}), ...(occurrenceId ? { occurrenceId } : {}) };
    imagesJob.current = { messageId: crypto.randomUUID(), request: { ...context, images: items.map(imageRequest) }, items, uploads: null, landed: new Set(), conversationId: null, fromComposer: true, draft: composer };
    return runImages();
  }
  /**
   * Send the stills from frame markup (issue #289) as one reply in the
   * conversation that holds the client's video. Resolves once the reply is
   * stored, which is when the markup draft can go; the bytes then upload here,
   * with the composer's progress and Retry. `messageId` comes from the draft,
   * so sending again after a lost answer never stores the reply twice.
   */
  function sendStills(target: MarkupTarget, stills: MarkupStill[], text: string, wantsEmail: boolean, sent: DraftSend) {
    return new Promise<void>((resolve, reject) => {
      if (readOnly) { reject(new Error('This is a read-only preview. Messaging is disabled.')); return; }
      if (uploading) { reject(new Error('Another reply is still uploading. Send these stills when it finishes.')); return; }
      if (videoPaused) { reject(new Error('A paused video is waiting. Resume or cancel it, then send these stills.')); return; }
      const items: StagedImage[] = stills.map(still => ({ file: still.file, previewUrl: '', width: still.width, height: still.height, source: { videoMessageId: target.sourceMessageId, timeMs: still.sourceTimeMs } }));
      imagesJob.current = { messageId: sent.messageId, sent, request: { body: text, conversationId: target.conversationId, notify: wantsEmail, images: items.map(imageRequest) }, items, uploads: null, landed: new Set(), conversationId: null, fromComposer: false, stored: { resolve, reject } };
      void runImages();
    });
  }
  /** Carry the images job on from where it stopped: a retry never stores the reply twice or reuses a spent upload URL. */
  async function runImages() {
    const job = imagesJob.current;
    if (!job || readOnly) return;
    const generation = requestGeneration.current;
    const files = job.items.map(item => item.file);
    const total = files.reduce((sum, file) => sum + file.size, 0);
    const landedBytes = () => files.reduce((sum, file, position) => sum + (job.landed.has(position) ? file.size : 0), 0);
    const fallback = 'The images could not be sent. Try again.';
    setError(''); setNotice('');
    setUpload({ kind: 'images', messageId: job.messageId, done: job.landed.size, count: files.length, sent: landedBytes(), total, phase: 'uploading' });
    let held: DraftSend | null = null;
    try {
      if (!job.uploads) {
        if (job.draft) {
          // Taken from the draft at each try, so a retry sends what the composer says now.
          const taken = await job.draft.beginSend();
          // The first try settles the identity, so Coach OS can tell whether it was stored.
          held = job.tried ? await job.draft.sendAs(taken, job.messageId) : taken;
          job.messageId = held.messageId;
          job.tried = true;
          job.request = { ...written(held, notifyDefault, job.request.conversationId as string | undefined), images: job.request.images };
          setUpload(previous => previous?.kind === 'images' ? { ...previous, messageId: job.messageId } : previous);
        }
        const data = await attachmentRequest(attachmentUrl('images', null, '', held ? draftQuery(held) : draftQuery(job.sent, true)), { messageId: job.messageId, ...job.request }, fallback);
        const delivered: Message & { conversation_id: string } = data.message;
        job.uploads = data.uploads || [];
        job.conversationId = delivered.conversation_id;
        // Stored before any bytes go and before frame markup deletes its draft, so a reload loses neither.
        await rememberImages(job);
        if (job.draft && held) { job.draft.finishSend(held); held = null; job.draft = null; }
        await drafts?.confirmSent(job.sent);
        if (job.fromComposer) {
          job.items.forEach(item => URL.revokeObjectURL(item.previewUrl)); setStaged(null);
        }
        job.stored?.resolve(); job.stored = undefined;
        setMessages(previous => previous.some(item => item.id === delivered.id) ? previous : [...previous, delivered]);
        if (!selected) { await refreshThread(delivered.conversation_id, generation).catch(() => undefined); void loadList().catch(() => undefined); }
      }
      for (const item of job.uploads || []) {
        if (job.landed.has(item.position)) continue;
        const file = files[item.position];
        if (!file) throw Object.assign(new Error('These images are no longer on this page. Send them again.'), { status: 410 });
        const before = landedBytes();
        setUpload(previous => previous?.kind === 'images' ? { ...previous, done: job.landed.size, sent: before } : previous);
        await uploadImage({ url: item.url, file, onProgress: loaded => setUpload(previous => previous?.kind === 'images' ? { ...previous, sent: before + Math.min(loaded, file.size) } : previous) });
        job.landed.add(item.position);
        if (coach) void recordStillLanded(job.messageId, item.position);
      }
      setUpload(previous => previous?.kind === 'images' ? { ...previous, done: files.length, sent: total } : previous);
      const finished = await attachmentRequest(attachmentUrl('images', job.messageId, '/uploaded'), {}, fallback);
      const landed: Message = finished.message;
      dropImagesJob();
      setMessages(previous => previous.map(item => item.id === landed.id ? landed : item));
      setNotice(replySent(landed));
      // Only the thread on screen: a retry finished while another is open must not switch to it under a typed reply.
      if (job.conversationId && selectedRef.current?.id === job.conversationId) await refreshThread(job.conversationId, generation).catch(() => undefined);
      void loadList().catch(() => undefined);
    } catch (failure) {
      // Stored after all, and only the answer lost: Retry repeats this same reply.
      if (job.draft && held && await job.draft.failSend(held, failure)) job.draft = null;
      setSignedOut(isSignedOut(failure));
      job.stored?.reject(failure); job.stored = undefined;
      if (refused(failure)) { dropImagesJob(); setError((failure as Error).message); return; }
      setUpload(previous => previous?.kind === 'images' ? { ...previous, phase: 'failed', error: (failure as Error).message } : previous);
    }
  }
  function sendAttachments(attachment: StagedAttachment) {
    if (readOnly || !coach || upload) return;
    return attachment.kind === 'video' ? sendVideo(attachment.file, attachment.durationSeconds) : sendImages(attachment.items);
  }
  /** Add picked files to the reply, or say why not. Nothing is stored or uploaded before Send. */
  async function stage(files: File[]) {
    setError(''); setNotice(''); setStaging(true);
    try {
      const result = await stageAttachment(staged, files, readVideoDuration, readImageDimensions);
      if ('problem' in result) setError(result.problem); else setStaged(result.next);
    } finally { setStaging(false); }
  }
  /** Validate and stage a client's picked video without uploading until Send (issue #490). */
  async function stageClient(file: File) {
    if (readOnly || upload || staging || busy) return;
    const req = ++stagingGeneration.current;
    const generation = requestGeneration.current;
    setError(''); setNotice(''); setStaging(true);
    try {
      const result = await stageClientVideo(file, readVideoDuration);
      if (req !== stagingGeneration.current || generation !== requestGeneration.current) return;
      if ('problem' in result) setError(result.problem); else setStaged(result.next);
    } finally {
      if (req === stagingGeneration.current) setStaging(false);
    }
  }
  function unstage(index: number) {
    if (staged?.kind !== 'images') { setStaged(null); return; }
    URL.revokeObjectURL(staged.items[index].previewUrl);
    const items = staged.items.filter((_item, position) => position !== index);
    setStaged(items.length ? { kind: 'images', items } : null);
  }
  function discardStaged() {
    if (staged?.kind === 'images') staged.items.forEach(item => URL.revokeObjectURL(item.previewUrl));
    setStaged(null);
  }
  async function loadList(append = false) {
    const generation = ++listGeneration.current;
    const requestedEndpoint = endpoint;
    const data = await api({ filter, ...(coach ? { view: 'inbox' } : {}), ...(append && listCursor ? { cursor: listCursor } : {}) });
    if (generation !== listGeneration.current || requestedEndpoint !== endpointRef.current) return data;
    setThreads(previous => append ? [...previous, ...data.conversations.filter((row: Thread) => !previous.some(item => item.id === row.id))] : data.conversations);
    setListMore(data.hasMore); setListCursor(data.nextCursor || null);
    setWorkouts(data.workouts || []);
    if (coach) setVideoWorkouts(data.videoWorkouts ?? null);
    setLatestFeedback(data.latestClientMessage || null);
    return data;
  }
  async function initialize() {
    setLoading(true); setError('');
    // Another client's setting never carries over, even if this load fails.
    setNotifyDefault(false);
    pendingScrollToBottom.current = false;
    earlierScrollAnchor.current = null;
    prefillBody.current = '';
    setContextOpen(false);
    setMobileView('list');
    try {
      const requestedEndpoint = endpoint;
      const data = await loadList();
      if (requestedEndpoint !== endpointRef.current) return;
      if (coach) setNotifyDefault(data.emailRepliesByDefault === true);
      const brief = { summary: data.brief?.summary || '', privateNote: data.brief?.private_note || '' };
      setSummary(brief.summary); setPrivateNote(brief.privateNote); setSavedBrief(brief);
      const params = new URL(formCheckHref || window.location.href, window.location.origin).searchParams;
      // "Send a form check" on an exercise opens its conversation, or a new one about it.
      // A row without an occurrence id sends a workout-level form check instead (#524 L12).
      const formOccurrence = coach ? null : params.get('occurrenceId');
      const formWorkout = coach || formOccurrence || params.get('formCheck') !== '1' ? null : params.get('workoutDate');
      const deepConversationId = coach || formOccurrence || formWorkout ? null : params.get('conversationId')?.trim() || null;
      let openedDeepLink = false;
      // An entry link loads its thread once: the lookup's detail is shown as is (#524 L8).
      // Only an entry link claims the request counters; a plain load must not cancel a thread opened meanwhile.
      const opensEntry = Boolean(formOccurrence || formWorkout || deepConversationId);
      const generation = opensEntry ? ++requestGeneration.current : requestGeneration.current;
      const detailGen = opensEntry ? ++detailGeneration.current : detailGeneration.current;
      let detail: { conversation: Thread; messages: Message[]; nextCursor?: string | null } | null = null;
      if (formOccurrence || formWorkout) {
        const existing = await api(formOccurrence ? { occurrenceId: formOccurrence } : { workoutDate: formWorkout ?? '' });
        if (requestedEndpoint !== endpointRef.current) return;
        if (existing.conversation) detail = existing;
        else { write({ workoutDate: params.get('workoutDate') || '', occurrenceId: formOccurrence || '' }); setMobileView('detail'); }
        setFormCheck(params.get('formCheck') === '1');
        openedDeepLink = true;
      } else if (deepConversationId) {
        try {
          detail = await api({ conversationId: deepConversationId });
        } catch (failure) {
          // Safe no-op when the deep-linked thread does not exist or belongs to another client.
          if ((failure as { status?: number }).status !== 404) throw failure;
        }
      }
      if (detail) {
        if (generation !== requestGeneration.current || detailGen !== detailGeneration.current || requestedEndpoint !== endpointRef.current) return;
        const conversationId = detail.conversation.id;
        if (detail.messages?.length) pendingScrollToBottom.current = true;
        setSelected(detail.conversation); setMessages(detail.messages); setOlderCursor(detail.nextCursor || null);
        setMobileView('detail');
        openedDeepLink = true;
        const last = detail.messages.at(-1);
        if (last && !readOnly) {
          await api({}, { action: 'read', conversationId, through: last.created_at });
          // The inbox loaded moments ago, so its dot clears here instead of refetching it with the plan's workout choices.
          setThreads(previous => previous.map(thread => thread.id === conversationId ? { ...thread, unread: 0 } : thread));
        }
      }
      const wantsCompose = !coach && !openedDeepLink && params.get('compose') === '1';
      const recapPrefix = wantsCompose ? recapComposePrefix(params.get('recapDate')) : '';
      setComposeOnOpen(wantsCompose);
      if (wantsCompose) {
        setMobileView('detail');
        if (recapPrefix) {
          prefillBody.current = recapPrefix;
          write({ body: recapPrefix });
        }
      }
      // Drop query params once read (skip in read-only Coach OS preview so its iframe URL stays intact),
      // so a later check-in tap finds no window already at its URL and reloads instead of focusing an old thread.
      if (!readOnly && (params.has('compose') || params.has('recapDate'))) {
        const clean = new URL(window.location.href);
        clean.searchParams.delete('compose');
        clean.searchParams.delete('recapDate');
        window.history.replaceState(window.history.state, '', clean);
      }
    } catch (failure) { setError((failure as Error).message); setSignedOut(isSignedOut(failure)); }
    finally { setLoading(false); }
  }
  useEffect(() => { void initialize(); return () => { requestGeneration.current++; stagingGeneration.current++; }; }, [endpoint]);
  const leaveQuestion = coach ? 'Leave without the attached files? Your text stays as a draft.' : 'Discard this unsent message?';
  async function openThread(thread: Thread | null, fromInbox = false) {
    if (!coach && uploading) return false;
    if (hasDraft && !window.confirm(leaveQuestion)) return false;
    const generation = ++requestGeneration.current;
    const detailGen = ++detailGeneration.current;
    stagingGeneration.current++;
    if (!coach) setStaging(false);
    earlierScrollAnchor.current = null;
    pendingScrollToBottom.current = false;
    prefillBody.current = '';
    setReadBefore(null);
    setSelected(thread); setMessages([]); setOlderCursor(null); if (!coach) setTyped({ body: '', workoutDate: '', occurrenceId: '' }); discardStaged(); setError(''); setNotice('');
    if (hasFailedComposerUpload) dropImagesJob();
    setFormCheck(false); setComposeOnOpen(false);
    setContextOpen(false); pendingSend.current = null;
    if (!coach) setMobileView('detail');
    if (fromInbox && masterDetail) {
      focusView.current = 'detail';
      inboxOrigin.current = thread?.id ?? 'new';
    }
    if (!thread) {
      if (masterDetail) window.scrollTo(0, 0);
      return true;
    }
    setBusy(true);
    try {
      const data = await api({ conversationId: thread.id });
      if (generation !== requestGeneration.current || detailGen !== detailGeneration.current) return false;
      if (!coach && data.messages.length > 0) pendingScrollToBottom.current = true;
      if (coach) setReadBefore(data.conversation.coach_read_at ?? null);
      setSelected(data.conversation); setMessages(data.messages); setOlderCursor(data.nextCursor || null);
      const last = data.messages.at(-1);
      if (last && !readOnly) await api({}, { action: 'read', conversationId: thread.id, through: last.created_at });
      await loadList();
    } catch (failure) { if (generation === requestGeneration.current) setError((failure as Error).message); setSignedOut(isSignedOut(failure)); }
    finally { if (generation === requestGeneration.current) setBusy(false); }
    return true;
  }
  function backToList() {
    if (sending.current || uploading) return;
    if (hasDraft && !window.confirm(leaveQuestion)) return;
    requestGeneration.current++;
    detailGeneration.current++;
    stagingGeneration.current++;
    if (!coach) setStaging(false);
    earlierScrollAnchor.current = null;
    pendingScrollToBottom.current = false;
    prefillBody.current = '';
    setBusy(false);
    setSelected(null); setMessages([]); setOlderCursor(null);
    if (!coach) setTyped({ body: '', workoutDate: '', occurrenceId: '' });
    discardStaged(); setError(''); setNotice('');
    if (hasFailedComposerUpload) dropImagesJob();
    setFormCheck(false); setComposeOnOpen(false);
    setContextOpen(false); pendingSend.current = null;
    setMobileView('list');
    focusView.current = 'list';
    inboxOrigin.current ??= selected?.id ?? 'new';
    window.scrollTo(0, 0);
  }
  async function refreshConversations() {
    if (busy || uploading) return;
    void drafts?.refresh();
    const generation = requestGeneration.current;
    const targetId = selected?.id ?? null;
    setBusy(true);
    try {
      await loadList();
      if (generation !== requestGeneration.current) return;
      if (targetId) {
        const detailGen = ++detailGeneration.current;
        const data = await api({ conversationId: targetId });
        if (generation !== requestGeneration.current || detailGen !== detailGeneration.current) return;
        setSelected(data.conversation); setMessages(data.messages); setOlderCursor(data.nextCursor || null);
        const last = data.messages.at(-1);
        if (last && !readOnly) await api({}, { action: 'read', conversationId: targetId, through: last.created_at });
      }
    } catch (failure) { if (generation === requestGeneration.current) { setError((failure as Error).message); setSignedOut(isSignedOut(failure)); } }
    finally { if (generation === requestGeneration.current) setBusy(false); }
  }
  // Tapping a push notification focuses an already-open Messages page as it is;
  // public/sw.js then posts this signal and the inbox refreshes as if Refresh
  // were pressed, so a draft stays and only the open conversation is read (#524 L7).
  const refreshOnPush = useRef(() => {});
  refreshOnPush.current = () => { if (!loading) void refreshConversations(); };
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const worker = navigator.serviceWorker;
    const onMessage = (event: MessageEvent) => { if (event.data?.type === 'notification-refresh') refreshOnPush.current(); };
    worker.addEventListener('message', onMessage);
    return () => worker.removeEventListener('message', onMessage);
  }, []);
  async function loadEarlierMessages() {
    if (!olderCursor || !selected || busy) return;
    const generation = requestGeneration.current;
    const detailGen = ++detailGeneration.current;
    const conversationId = selected.id;
    setBusy(true);
    try {
      const data = await api({ conversationId, cursor: olderCursor });
      if (generation !== requestGeneration.current || detailGen !== detailGeneration.current) return;
      const firstItem = messagesListRef.current?.querySelector<HTMLElement>('li[data-message-id]');
      const firstId = firstItem?.dataset.messageId;
      earlierScrollAnchor.current = firstItem && firstId ? { messageId: firstId, top: firstItem.getBoundingClientRect().top } : null;
      pendingScrollToBottom.current = false;
      setMessages(previous => [...data.messages, ...previous]);
      setOlderCursor(data.nextCursor || null);
    } catch (failure) {
      if (generation === requestGeneration.current) { setError((failure as Error).message); setSignedOut(isSignedOut(failure)); }
    } finally {
      if (generation === requestGeneration.current) setBusy(false);
    }
  }
  function workoutLinkHref(date: string, occurrence?: string | null) {
    const params = new URLSearchParams({ date });
    if (occurrence) params.set('occurrenceId', occurrence);
    const impersonate = typeof window === 'undefined' ? null : new URL(window.location.href).searchParams.get('impersonate');
    if (impersonate && !runtime.dashboardBase) params.set('impersonate', impersonate);
    return runtime.dashboardUrl(`/dashboard?${params}`);
  }
  /**
   * Open frame markup where the marks say, so after any still being saved. A
   * draft resumed after a reload opens its conversation first. Anything the
   * coach opens meanwhile wins, so this claims its place before it waits.
   */
  async function openMarkup(target: MarkupTarget, resumed = false) {
    const request = ++markupRequest.current;
    const opened = !resumed || selected?.id === target.conversationId || openThread({ id: target.conversationId, title: target.title, workout_date: null, exercise_name: null, updated_at: 0 });
    const generation = requestGeneration.current;
    if (!await opened) return;
    await markWrites.current;
    // A resumed draft's video may be on an earlier page than the thread just loaded, so its marks are asked for.
    const marks = resumed ? await attachmentRequest(attachmentUrl('videos', target.sourceMessageId, '/marks')).then(result => result.marks as VideoMarks | null, () => null) : undefined;
    if (request !== markupRequest.current || generation !== requestGeneration.current) return;
    setMarkup({ ...target, marks });
    // An agent may have suggested some since this thread loaded, which then stays as it was if this fails.
    void updateSuggestions(target.sourceMessageId).catch(() => undefined);
  }
  async function act(input: unknown, success: string) {
    if (sending.current) return;
    sending.current = true; setBusy(true); setError('');
    try { const result = await api({}, input); if (result.conversation?.id === selected?.id) setSelected(result.conversation); await loadList(); setNotice(success); }
    catch (failure) { setError((failure as Error).message); setSignedOut(isSignedOut(failure)); }
    finally { sending.current = false; setBusy(false); }
  }
  /** Coach OS only: the Later menu's choice for one message, covering everything the coach has on screen. */
  function laterTask(message: Message, thread: Thread, kind: LaterTask['kind']): LaterTask {
    const through = messages.at(-1)?.created_at ?? message.created_at;
    return {
      kind, text: message.body || message.video?.context?.exerciseName || threadDisplayTitle(thread),
      save: async choice => {
        const result = await api({}, { action: 'later', kind, ...choice, conversationId: thread.id, messageId: message.id, through, video: Boolean(message.video), addressed: Boolean(thread.addressed_at) });
        if (selectedRef.current?.id === thread.id) setSelected(result.conversation);
        setThreads(previous => previous.map(item => item.id === thread.id ? { ...item, ...result.conversation } : item));
        // Gone already when another tab closed it meanwhile.
        const saved = result.conversation.laters?.[message.id];
        setNotice(saved ? `${laterLabel(saved)}.` : '');
        void loadList().catch(failure => setError(failure.message));
      },
    };
  }
  async function sendMessage(event: React.FormEvent) {
    event.preventDefault();
    if (readOnly || (!coach && staging)) return;
    if (staged) {
      if (coach) { void sendAttachments(staged); return; }
      if (staged.kind === 'video' && !upload && !busy) { void sendVideo(staged.file, staged.durationSeconds); return; }
      return;
    }
    if (sending.current || !hasTypedBody) return;
    sending.current = true; setBusy(true); setError(''); setNotice('');
    let held: DraftSend | null = null;
    if (composer) {
      try { held = await composer.beginSend(); } catch (failure) { setError((failure as Error).message); sending.current = false; setBusy(false); return; }
    }
    // What was saved is what goes.
    const intent = written(held ?? { messageId: '', revision: 0, content: { ...EMPTY_DRAFT, ...typed } }, held ? notifyDefault : false, selected?.id);
    const signature = JSON.stringify(intent);
    if (pendingSend.current?.signature !== signature) pendingSend.current = { signature, messageId: crypto.randomUUID() };
    try {
      const data = await api(draftQuery(held), { action: 'send', ...intent, messageId: held?.messageId ?? pendingSend.current.messageId });
      if (composer && held) { composer.finishSend(held); held = null; }
      const delivered: Message & { conversation_id: string } = data.message;
      prefillBody.current = '';
      if (!coach) setTyped({ body: '', workoutDate, occurrenceId });
      setContextOpen(false); pendingSend.current = null;
      const confirmation = delivered.notification_status === 'failed' ? 'Message saved to the dashboard. Email notification failed; you can retry it below.' : delivered.notification_status === 'sent' ? 'Message sent. Email notification sent.' : 'Message sent to the dashboard.';
      setNotice(confirmation);
      if (!coach) pendingScrollToBottom.current = true;
      setMessages(previous => previous.some(item => item.id === delivered.id) ? previous : [...previous, delivered]);
      try {
        const detailGen = ++detailGeneration.current;
        const detail = await api({ conversationId: delivered.conversation_id });
        if (detailGen === detailGeneration.current) {
          if (!coach) pendingScrollToBottom.current = true;
          setSelected(detail.conversation); setMessages(detail.messages); setOlderCursor(detail.nextCursor || null);
        }
        await loadList();
      } catch { setError('Your message was sent, but this view could not refresh. Reload to see the latest conversation.'); }

    } catch (failure) {
      if (composer && held && await composer.failSend(held, failure)) {
        setNotice('Reply sent. The connection dropped before Coach OS could say so.');
        await (selected ? refreshThread(selected.id) : loadList()).catch(() => undefined);
      } else { setError((failure as Error).message); setSignedOut(isSignedOut(failure)); }
    }
    finally { sending.current = false; setBusy(false); }
  }
  async function discardDraft() {
    if (!composer || !window.confirm('Discard this draft?')) return;
    setError(''); setNotice(''); setBusy(true);
    const failure = await composer.discard();
    setBusy(false);
    if (failure) setError(failure);
  }
  /** Tags a client video with an exercise name or attaches it to a workout set, or clears the tag. */
  async function saveVideoContext(messageId: string, input: VideoContextSaveInput) {
    if (sending.current) throw new Error('Busy');
    sending.current = true; setBusy(true); setError(''); setNotice('');
    try {
      const result = await api({}, { action: 'video-context', messageId, ...input });
      if (result.video) {
        setMessages(previous => previous.map(item => item.id === messageId ? { ...item, video: { ...result.video, marks: item.video?.marks, suggestions: item.video?.suggestions, brief: item.video?.brief } } : item));
      }
      if (result.conversation) {
        if (result.conversation.id === selectedRef.current?.id) setSelected(result.conversation);
        setThreads(previous => previous.map(thread => thread.id === result.conversation.id ? { ...thread, ...result.conversation } : thread));
      }
      const savedCtx: VideoExerciseContext | null = result.video?.context ?? null;
      if (!savedCtx) setNotice('Cleared exercise tag on this video.');
      else if (savedCtx.workoutDate) {
        const setLabel = formatVideoSetLabel(savedCtx.round, savedCtx.side);
        setNotice(`Attached video to ${savedCtx.exerciseName} (${savedCtx.workoutDate}${setLabel ? ` · ${setLabel}` : ''}).`);
      } else {
        setNotice(`Tagged video as ${savedCtx.exerciseName}.`);
      }
    } catch (failure) { setError((failure as Error).message); setSignedOut(isSignedOut(failure)); throw failure; }
    finally { sending.current = false; setBusy(false); }
  }
  /** Queues a sent reply's note for the next client brief (issue #295); throws so the note editor stays open. */
  async function saveFileNote(messageId: string, note: string) {
    if (sending.current) throw new Error('Busy');
    sending.current = true; setBusy(true); setError(''); setNotice('');
    try {
      const result = await api({}, { action: 'file-note', messageId, note });
      setMessages(previous => previous.map(item => item.id === messageId ? { ...item, file_note: result.fileNote } : item));
      setNotice('Saved for the client file. The next brief proposes it.');
    } catch (failure) { setError((failure as Error).message); setSignedOut(isSignedOut(failure)); throw failure; }
    finally { sending.current = false; setBusy(false); }
  }
  async function saveBrief() {
    if (sending.current) return;
    sending.current = true; setBusy(true); setError('');
    try { await api({}, { action: 'brief', summary, privateNote }); setSavedBrief({ summary, privateNote }); setEditingBrief(false); setNotice('Private coaching context saved.'); }
    catch (failure) { setError((failure as Error).message); setSignedOut(isSignedOut(failure)); }
    finally { sending.current = false; setBusy(false); }
  }
  useEffect(() => { if (!loading) void loadList().catch(failure => setError(failure.message)); }, [filter]);
  // Before the focus below, so opening another conversation there supersedes this read.
  useEffect(() => { if (refreshKey) refreshOnPush.current(); }, [refreshKey]);
  useEffect(() => {
    if (!coach || loading || !focusMessage || focusMessage.revision === handledFocusRevision.current) return;
    handledFocusRevision.current = focusMessage.revision;
    pendingFocusMessageId.current = focusMessage.messageId ?? null;
    if (selectedRef.current?.id !== focusMessage.conversationId) {
      const existing = threads.find(thread => thread.id === focusMessage.conversationId);
      void openThread(existing ?? { id: focusMessage.conversationId, title: '', workout_date: null, exercise_name: null, updated_at: 0 });
    } else if (focusMessage.messageId) {
      setFocusedMessageId(focusMessage.messageId);
    }
  }, [coach, loading, focusMessage, threads]);
  useEffect(() => {
    const targetId = pendingFocusMessageId.current || focusedMessageId;
    if (!coach || !targetId) return;
    const item = Array.from(messagesListRef.current?.children ?? []).find(
      (el): el is HTMLElement => el instanceof HTMLElement && el.dataset.messageId === targetId,
    );
    if (!item) return;
    pendingFocusMessageId.current = null;
    setFocusedMessageId(targetId);
    item.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const timer = window.setTimeout(() => setFocusedMessageId(current => current === targetId ? null : current), 3000);
    return () => window.clearTimeout(timer);
  }, [coach, messages, focusedMessageId]);
  useEffect(() => {
    if (loading || !composeOnOpen || selected || readOnly) return;
    const field = composerRef.current;
    if (!field) return;
    field.focus();
    const end = field.value.length;
    field.setSelectionRange(end, end);
  }, [loading, composeOnOpen, selected, readOnly]);
  useIsomorphicLayoutEffect(() => {
    if (coach) return;
    const field = composerRef.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = `${Math.min(field.scrollHeight, 140)}px`;
  }, [coach, body, selected?.id, mobileView, loading]);
  useIsomorphicLayoutEffect(() => {
    if (loading) return;
    if (earlierScrollAnchor.current) {
      const { messageId, top } = earlierScrollAnchor.current;
      earlierScrollAnchor.current = null;
      const anchorEl = Array.from(messagesListRef.current?.children ?? []).find(
        (el): el is HTMLElement => el instanceof HTMLElement && el.dataset.messageId === messageId,
      );
      if (anchorEl) {
        const delta = anchorEl.getBoundingClientRect().top - top;
        if (Math.abs(delta) > 0.5) {
          if (formCheckHref) messagesListRef.current?.scrollBy(0, delta);
          else window.scrollBy(0, delta);
        }
      }
      return;
    }
    if (coach || !pendingScrollToBottom.current) return;
    const endEl = messagesEndRef.current;
    if (!endEl) return;
    pendingScrollToBottom.current = false;
    if (formCheckHref && messagesListRef.current) messagesListRef.current.scrollTop = messagesListRef.current.scrollHeight;
    else endEl.scrollIntoView({ block: 'nearest' });
  }, [coach, loading, messages, selected?.id, mobileView, isMobile]);
  // Check back while a video in this thread is still uploading or processing, or images are on their way.
  const threadWaiting = Boolean(selected) && !uploading && messages.some(waitingAttachment);
  const polls = useRef(0);
  const selectedId = useRef<string | null>(null);
  selectedId.current = selected?.id ?? null;
  useEffect(() => { polls.current = 0; }, [selected?.id]);
  // Each poll schedules the next once it settles, so a failed or discarded poll
  // still tries again; 75 polls (about ten minutes) is the cap per thread. A
  // poll still in flight when the loop stops is ignored.
  useEffect(() => {
    if (!threadWaiting || !selected) return;
    const conversationId = selected.id;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => { if (!stopped && polls.current < 75) timer = setTimeout(poll, 8_000); };
    const poll = () => {
      polls.current += 1;
      const detailGen = detailGeneration.current;
      void api({ conversationId })
        .then(detail => { if (!stopped && Array.isArray(detail.messages) && selectedId.current === conversationId && detailGen === detailGeneration.current) setMessages(previous => mergeNewest(previous, detail.messages)); })
        .catch(() => undefined)
        .finally(schedule);
    };
    schedule();
    return () => { stopped = true; clearTimeout(timer); };
  }, [threadWaiting, selected?.id, endpoint]);
  const visible = threads;
  /** Coach OS only (issue #83): what a conversation still asks of the coach, most pressing first. */
  function threadStates(thread: Thread) {
    const states: { state: 'unread' | 'draft' | 'later' | 'missed' | 'done'; label: string }[] = [];
    if (thread.unread) states.push({ state: 'unread', label: 'New' });
    const drafted = unsent.filter(draft => draft.conversationId === thread.id);
    if (drafted.length) states.push({ state: 'draft', label: draftText(drafted.some(draft => draft.writtenBy === 'agent') ? 'agent' : 'coach') });
    // `later` is only ever waiting; what passed undone is listed by message.
    const missed = thread.addressed_at ? undefined : Object.values(thread.laters ?? {}).filter(later => later.state === 'missed').sort((a, b) => a.date.localeCompare(b.date))[0];
    if (missed) states.push({ state: 'missed', label: laterLabel(missed) });
    else if (thread.later) states.push({ state: 'later', label: laterLabel(thread.later) });
    else if (thread.addressed_at) states.push({ state: 'done', label: 'Done' });
    return states;
  }
  const workoutText = (date: string, setLabel: string | null) => [workouts.find(workout => workout.date === date)?.title || 'Workout', shortIsoDate(date, nowYear), setLabel].filter(Boolean).join(' · ');
  const currentThread = threads.find(thread => thread.id === selected?.id) || selected;
  const now = new Date();
  const nowYear = now.getFullYear();
  const today = `${nowYear}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const nextWorkout = [...workouts].reverse().find(workout => workout.date >= today);
  const unreadCount = filter === 'unread' ? threads.length : threads.filter(thread => Boolean(thread.unread)).length;
  const showClientFilters = !coach && (unreadCount > 0 || filter === 'unread');
  const firstNew = coach && readBefore !== null ? messages.find(message => message.sender === 'client' && message.created_at > readBefore)?.id : undefined;
  // Where the coach's answers end: a video after that is still waiting.
  const answeredThrough = messages.findLastIndex(message => message.sender === 'coach');
  // The newest video still waiting for the coach: the one whose Mark up stands out.
  const nextVideo = coach && selected && !currentThread?.addressed_at
    ? messages.slice(answeredThrough + 1).findLast(message => message.video && videoPlayable(message.video) && !['waiting', 'done'].includes(selected.laters?.[message.id]?.state ?? ''))?.id
    : undefined;
  const linkedWorkout = workoutDate ? workouts.find(workout => workout.date === workoutDate) ?? null : null;
  // A coach inbox carries just the workout headings. Fetch one day's exercises
  // for a new message, or one shared set picker for a thread with client videos.
  const needSets = coach && !readOnly && videoWorkouts === null && messages.some(m => m.sender === 'client' && m.video);
  const needExercises = coach && !!linkedWorkout && !linkedWorkout.exercises;
  useEffect(() => {
    setChoiceError(false);
    if (busy || (!needSets && !needExercises)) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)]);
    const query: Record<string, string> = needSets ? { view: 'video-workouts' } : { view: 'workout-exercises', workoutDate };
    void api(query, undefined, signal).then(data => {
      if (controller.signal.aborted) return;
      if (needSets) {
        if (!Array.isArray(data.videoWorkouts)) throw new Error('Missing workout sets');
        setVideoWorkouts(data.videoWorkouts);
      } else {
        if (!Array.isArray(data.exercises)) throw new Error('Missing exercise choices');
        setWorkouts(current => current.map(day => day.date === workoutDate ? { ...day, exercises: data.exercises } : day));
      }
    }).catch(() => { if (!controller.signal.aborted) setChoiceError(true); });
    return () => controller.abort();
  }, [endpoint, needSets, needExercises, busy, workoutDate, choiceRetry]);
  const linkedExercise = linkedWorkout && occurrenceId ? linkedWorkout.exercises?.find(exercise => exercise.occurrenceId === occurrenceId) ?? null : null;
  const returnDate = selected ? selected.workout_date : formCheck ? workoutDate : null;
  const returnId = selected ? selected.occurrence_id : occurrenceId;
  const returnName = selected ? selected.exercise_name : linkedExercise?.name;
  const contextChipLabel = workoutDate
    ? `${shortIsoDate(workoutDate, nowYear)}${linkedExercise ? ` · ${linkedExercise.name}` : linkedWorkout ? ` · ${linkedWorkout.title}` : ''}`
    : '';
  const summaries = [
    { label: 'Coach summary', text: savedBrief.summary || 'Add a short summary as you review their training and feedback.' },
    { label: 'Latest client response', text: latestFeedback ? `${dateLabel(latestFeedback.created_at)}${latestFeedback.workout_date ? ` · Workout ${latestFeedback.workout_date}` : ''} — ${latestFeedback.body}` : 'No client response yet. Missing feedback does not indicate how they feel.' },
    { label: 'Upcoming training', text: nextWorkout ? `${nextWorkout.title} · ${nextWorkout.date}` : 'No upcoming workout in the published plan.' },
  ];
  return <section className={`communication${formCheckHref ? ' comm-sheet' : !coach && masterDetail && showConversation ? ' comm-mobile-detail' : ''}`} aria-label={coach ? `Communication with ${clientName}` : `Messages with ${coachName}`}>
    {!coach && showInbox && <header className="comm-client-head">
      <h1>Messages</h1>
      <div className="comm-client-head-actions">
        <button type="button" className="comm-icon-btn" disabled={busy || uploading} aria-label="Refresh conversations" title="Refresh" onClick={() => void refreshConversations()}><RefreshIcon /></button>
        <button ref={newButtonRef} type="button" data-new-message className="comm-primary comm-new-btn" aria-label="New message" onClick={() => openThread(null, true)} disabled={busy || readOnly || uploading}><PlusIcon /><span>New</span></button>
      </div>
    </header>}
    {coach && <details className="comm-context">
      <summary className="cursor-pointer">How {clientName} is doing · Private coaching context</summary>
      <div className="comm-summary-tabs" aria-label="Summary sections">{summaries.map((item, index) => <button key={item.label} aria-pressed={summaryPage === index} aria-controls="communication-summary" onClick={() => setSummaryPage(index)}>{item.label}</button>)}</div>
      <p id="communication-summary" className="comm-summary-text" aria-live="polite">{summaries[summaryPage].text.length > 190 ? `${summaries[summaryPage].text.slice(0, 190)}…` : summaries[summaryPage].text}</p>
      <details><summary>Expand coaching context</summary><p className="comm-preserve">{summaries[summaryPage].text}</p><p><strong>Pinned note · only you</strong></p><p className="comm-preserve">{savedBrief.privateNote || 'No pinned note.'}</p><button onClick={() => setEditingBrief(true)}>Edit private context</button></details>
      {editingBrief && <div className="comm-brief-editor"><label>Coach summary<textarea maxLength={4000} value={summary} onChange={event => setSummary(event.target.value)} /></label><label>Pinned note · only you<textarea maxLength={4000} value={privateNote} onChange={event => setPrivateNote(event.target.value)} /></label><button disabled={busy} onClick={saveBrief}>Save private context</button> <button disabled={busy} onClick={() => { setSummary(savedBrief.summary); setPrivateNote(savedBrief.privateNote); setEditingBrief(false); }}>Cancel</button></div>}
    </details>}
    {readOnly && <p className="comm-muted" role="note">This is a read-only preview. Messaging is disabled.</p>}
    {signedOut && <SignedOutNotice className="mb-4" />}
    {error && !signedOut && <div role="alert" className="comm-error">{error} {(formCheckHref ? !selected && !workoutDate : threads.length === 0) && <button onClick={initialize}>Retry</button>}</div>}
    {choiceError && <div role="alert" className="comm-error">Workout choices could not load. <button type="button" onClick={() => setChoiceRetry(n => n + 1)}>Retry</button></div>}
    {notice && <p role="status" className="comm-notice">{notice}</p>}
    {Object.entries(markFailures).map(([messageId, text]) => <div key={messageId} role="alert" className="comm-error">{text} <button type="button" onClick={() => dismissMarkFailure(messageId)}>Dismiss</button></div>)}
    {drafts?.error && <div role="alert" className="comm-error">Drafts could not load. {drafts.error} <button type="button" onClick={() => void drafts.refresh()}>Try again</button></div>}
    {videoDrafts.filter(draft => draft.sourceMessageId !== markup?.sourceMessageId && !messages.some(message => message.id === draft.sourceMessageId && message.video && videoPlayable(message.video))).map(({ content, writtenBy, ...target }) => <p key={target.sourceMessageId} role="note" className="comm-markup-draft">
      {unsentMarkup(target.title, content)}{writtenBy === 'agent' && ' Written by an agent.'} <button type="button" disabled={busy} onClick={() => void openMarkup(target, true)}>Resume mark-up</button>
    </p>)}
    {drafts && <UnsavedDrafts drafts={drafts} shown={[composer?.key, markup && markupDraftKey(markup.sourceMessageId)]} />}
    {drafts && markup && <Suspense fallback={<p role="status">Opening mark-up…</p>}>
      <FrameMarkup
        key={markup.sourceMessageId}
        drafts={drafts}
        draft={drafts.draft(markupDraftKey(markup.sourceMessageId), { conversationId: markup.conversationId, title: markup.title })}
        title={markup.title}
        clientName={clientName}
        notifyByDefault={notifyDefault}
        loadSource={onProgress => ensureArchive(markup.sourceMessageId, onProgress)}
        loadLibraryStills={selected?.id === markup.conversationId && (markup.videoContext?.exerciseName || markup.videoContext?.exerciseStableId || selected.occurrence_id || selected.exercise_name) ? () => loadDemoStills(selected, markup.videoContext) : undefined}
        marks={messages.find(message => message.id === markup.sourceMessageId)?.video?.marks ?? markup.marks}
        onMark={change => saveVideoMarks(markup.sourceMessageId, change)}
        onLateMarkFailure={reason => setMarkFailures(previous => ({ ...previous, [markup.sourceMessageId]: `The movement marks on ${markup.title} were not saved. ${reason}` }))}
        suggestions={stillSuggested(markup.sourceMessageId, markup.suggestions ?? messages.find(message => message.id === markup.sourceMessageId)?.video?.suggestions)}
        onDismissSuggestions={ids => updateSuggestions(markup.sourceMessageId, ids)}
        onSend={(stills, text, wantsEmail, sent) => sendStills(markup, stills, text, wantsEmail, sent)}
        onSendVoiceOver={(take, text, wantsEmail, sent, rest) => sendVoiceOver(markup, take, text, wantsEmail, sent, rest)}
        onClose={() => setMarkup(null)}
      />
    </Suspense>}
    {loading ? <p role="status">Loading conversations…</p> : <div className="comm-workspace">
      {showInbox && <aside ref={inboxRef} className={`comm-inbox${!coach ? ' comm-client-inbox' : ''}`}>
        {coach ? <>
          <div className="comm-heading"><h2>Feedback &amp; messages</h2><button data-new-message onClick={() => openThread(null, true)} disabled={busy || readOnly}>New message</button></div>
          <button disabled={busy || uploading} onClick={() => void refreshConversations()}>Refresh conversations</button>
          <div className="comm-filters">{[['all', 'All'], ['unread', 'Unread'], ['review', 'To review']].map(([value, label]) => <button key={value} disabled={busy} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}</div>
          {visible.length === 0 && <p className="comm-muted">{filter === 'all' ? 'No conversations yet.' : 'No conversations in this view.'}</p>}
          <ul>{selected && unsent.some(item => item.key === NEW_MESSAGE_DRAFT) && <li><button className="comm-coach-row" data-state="draft" disabled={busy} onClick={() => openThread(null, true)}>
            <span className="comm-coach-mark" aria-hidden="true" />
            <span className="comm-coach-row-main"><span className="comm-thread-title">Unsent message</span><span className="comm-thread-meta"><span className="comm-state" data-state="draft">{draftText('coach')}</span></span></span>
          </button></li>}{visible.map(thread => {
            const workoutDateLabel = threadDisplayWorkoutDate(thread);
            const setLabel = threadDisplaySetLabel(thread);
            const states = threadStates(thread);
            const updated = new Date(thread.updated_at);
            return <li key={thread.id}><button data-thread-id={thread.id} className="comm-coach-row" data-state={states[0]?.state} disabled={busy} aria-current={selected?.id === thread.id ? 'true' : undefined} onClick={() => openThread(thread, true)}>
              <span className="comm-coach-mark" aria-hidden="true" />
              <span className="comm-coach-row-main">
                <span className="comm-coach-row-top"><span className="comm-thread-title">{threadDisplayTitle(thread)}</span><time dateTime={updated.toISOString()}>{formatDateKey(updated) === today ? timeOnlyLabel(thread.updated_at) : shortDateLabel(thread.updated_at, nowYear)}</time></span>
                {(states.length > 0 || workoutDateLabel) && <span className="comm-thread-meta">
                  {states.map(({ state, label }, index) => <Fragment key={state}>{index > 0 && ' · '}<span className="comm-state" data-state={state}>{label}</span></Fragment>)}
                  {workoutDateLabel && `${states.length ? ' · ' : ''}Workout ${shortIsoDate(workoutDateLabel, nowYear)}${setLabel ? ` · ${setLabel}` : ''}`}
                </span>}
                {thread.excerpt && <span className="comm-thread-excerpt">{thread.excerpt.slice(0, 100)}</span>}
              </span>
            </button></li>;
          })}</ul>
          {listMore && <button disabled={busy} onClick={() => { void loadList(true).catch(failure => setError(failure.message)); }}>Load more conversations</button>}
        </> : <>
          {showClientFilters && <div className="comm-filters comm-client-seg" role="group" aria-label="Filter conversations">
            <button type="button" disabled={busy} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>All</button>
            <button type="button" disabled={busy} aria-pressed={filter === 'unread'} onClick={() => setFilter('unread')}>Unread{unreadCount > 0 && <span className="comm-unread-count" aria-hidden="true">{unreadCount}</span>}</button>
          </div>}
          {visible.length === 0 ? (
            <p className="comm-muted comm-empty">{filter === 'all' ? 'No messages yet.' : 'No unread messages.'}</p>
          ) : (
            <ul className="comm-client-list">{visible.map(thread => {
              const hasUnread = Boolean(thread.unread);
              return <li key={thread.id}>
                <button type="button" data-thread-id={thread.id} className={hasUnread ? 'comm-thread-unread' : undefined} disabled={busy || uploading} aria-current={selected?.id === thread.id ? 'true' : undefined} onClick={() => openThread(thread, true)}>
                  <span className="comm-row-main">
                    <span className="comm-row-top">
                      <span className="comm-thread-title">{hasUnread && <span className="comm-unread" aria-label="Unread" />}{thread.exercise_name || thread.title}</span>
                      <span className="comm-row-date">{shortDateLabel(thread.updated_at, nowYear)}</span>
                    </span>
                    {(thread.workout_date || thread.excerpt) && <span className="comm-row-sub">
                      {thread.workout_date && <span className="comm-workout-tag">{shortIsoDate(thread.workout_date, nowYear)}</span>}
                      {thread.excerpt && <span className="comm-thread-excerpt">{thread.excerpt}</span>}
                    </span>}
                  </span>
                  <RowChevronIcon />
                </button>
              </li>;
            })}</ul>
          )}
          {listMore && <button type="button" className="comm-load-more" disabled={busy} onClick={() => { void loadList(true).catch(failure => setError(failure.message)); }}>Load more conversations</button>}
        </>}
      </aside>}
      {showConversation && (!formCheckHref || selected || workoutDate) && <div className={`comm-conversation${!coach ? ' comm-client-conversation' : ''}`} aria-busy={busy}>
        {coach ? (() => {
          const headerWorkoutDate = threadDisplayWorkoutDate(selected);
          const headerSetLabel = threadDisplaySetLabel(selected);
          const known = currentThread ? threadStates(currentThread).filter(({ state }) => state !== 'unread') : [];
          const headerStates: { state: string; label: string }[] = known.some(({ state }) => state !== 'draft') || !messages.some(message => message.sender === 'client')
            ? known : [...known, { state: 'review', label: 'To review' }];
          return (
            <div className="comm-heading">
              <div>
                <div className="comm-coach-title">
                  <h2 ref={threadHeading} tabIndex={-1} aria-live="polite">{selected ? threadDisplayTitle(selected) : 'New message'}</h2>
                  {headerStates.map(({ state, label }) => <span key={state} className="comm-state-chip" data-state={state}>{label}</span>)}
                </div>
                {headerWorkoutDate && (onOpenWorkout
                  ? <button type="button" className="comm-text-link" aria-label={`Open workout: ${workoutText(headerWorkoutDate, headerSetLabel)}`} onClick={() => onOpenWorkout(headerWorkoutDate, [...messages].reverse().find(message => message.sender === 'client')?.body || selected?.excerpt || selected?.title || '')}>{workoutText(headerWorkoutDate, headerSetLabel)}</button>
                  : <span className="comm-muted">{workoutText(headerWorkoutDate, headerSetLabel)}</span>)}
              </div>
              {currentThread && <button disabled={busy || !messages.length} onClick={() => act(currentThread.addressed_at ? { action: 'reopen', conversationId: currentThread.id } : { action: 'addressed', conversationId: currentThread.id, through: messages.at(-1)!.created_at }, currentThread.addressed_at ? 'Reopened for review.' : 'Nothing needed here.')}>{currentThread.addressed_at ? 'Reopen' : 'Nothing needed'}</button>}
            </div>
          );
        })() : (
          formCheckHref ? null : <div className={masterDetail ? 'comm-mobile-bar comm-chat-bar' : 'comm-chat-bar'}>
            {masterDetail && <button type="button" className="comm-back comm-back-icon" aria-label="Back to messages" disabled={uploading} onClick={backToList}><BackChevronIcon /></button>}
            <div className="comm-chat-head-text">
              <h2 ref={threadHeading} tabIndex={-1} aria-live="polite">{selected ? selected.exercise_name || selected.title : formCheck ? 'Form check' : 'New message'}</h2>
              {returnDate ? (
                <a className="comm-workout-link" href={workoutLinkHref(returnDate, returnId)}>
                  {returnId && returnName ? `Back to ${returnName}` : `${shortIsoDate(returnDate, nowYear)} workout →`}
                </a>
              ) : !selected ? (
                <span className="comm-chat-to">To {coachName}</span>
              ) : null}
            </div>
            {masterDetail && selected && <button type="button" className="comm-icon-btn" disabled={busy || uploading} aria-label="Refresh conversations" title="Refresh" onClick={() => void refreshConversations()}><RefreshIcon /></button>}
          </div>
        )}
        {olderCursor && selected && <button type="button" className="comm-earlier" disabled={busy} onClick={() => void loadEarlierMessages()}>Earlier messages</button>}
        <ol ref={messagesListRef} className={`comm-messages${!coach ? ' comm-chat-stream' : ''}`}>
          {coach ? messages.map((message, index) => {
            const fromClient = message.sender === 'client';
            const draft = videoDrafts.find(item => item.sourceMessageId === message.id);
            const brief = fromClient && !readOnly && message.video?.brief && videoPlayable(message.video) ? withoutDismissed(message.video.brief, dismissedBriefLines.current.get(`${message.id} ${message.video.stream_uid}`)) : null;
            const written = <>
              <div className="comm-message-byline"><strong>{fromClient ? clientName : coachName}</strong><time dateTime={new Date(message.created_at).toISOString()}>{dateLabel(message.created_at)}</time></div>
              {message.body && <p>{message.body}</p>}
            </>;
            const later = selected && onLater && !readOnly && fromClient ? <MessageLaterControl later={selected.laters?.[message.id]} disabled={busy}
              onPick={kind => onLater(laterTask(message, selected, kind))} onUndo={() => void act({ action: 'undo-later', conversationId: selected.id, messageId: message.id }, 'Later undone.')} /> : null;
            return <Fragment key={message.id}>
              {message.id === firstNew && <li className="comm-new"><span>New</span></li>}
              <li data-message-id={message.id} className={[fromClient ? '' : 'comm-from-coach', focusedMessageId === message.id ? 'comm-message-focused' : ''].filter(Boolean).join(' ')}>
                {message.video ? <MessageVideo
                  video={message.video} coach sender={message.sender} suggestions={stillSuggested(message.id, message.video.suggestions)}
                  loadPlayback={() => loadPlayback(message.id)}
                  loadPoster={timeSeconds => loadPoster(message.id, timeSeconds)}
                  archiveUrl={String(attachmentUrl('videos', message.id, '/archive'))}
                  download={{ name: downloadName(message), ensure: onProgress => ensureArchive(message.id, onProgress) }}
                  markup={fromClient && selected && !readOnly ? {
                    draft: draft ? { stills: draft.content.frames.length, writtenBy: draft.writtenBy } : null,
                    next: message.id === nextVideo,
                    open: () => void openMarkup({ sourceMessageId: message.id, conversationId: selected.id, title: message.video?.context?.exerciseName || threadDisplayTitle(selected), videoContext: message.video?.context ?? null }),
                  } : null}
                  onMark={fromClient && !readOnly ? async change => { await saveVideoMarks(message.id, change); } : null}
                  seek={seek?.messageId === message.id ? seek : null}
                  details={<>
                    {written}
                    {fromClient && !readOnly && <VideoContextControl context={message.video.context} conversationWorkoutDate={selected?.workout_date} conversationOccurrenceId={selected?.occurrence_id} conversationExerciseName={selected?.exercise_name} messageCreatedAt={message.created_at} workouts={videoWorkouts ?? []} libraryExercises={libraryExercises} onLoadLibrary={() => void loadLibraryExercises()} disabled={busy || needSets} onSave={input => saveVideoContext(message.id, input)} onOpenWorkout={onOpenWorkout ? (date) => onOpenWorkout(date, message.body || message.video?.context?.exerciseName || selected?.title || '') : undefined} />}
                  </>}
                  later={later}
                  brief={brief && (player => <Suspense fallback={null}><ReviewBrief
                    brief={brief} open={!currentThread?.addressed_at && index > answeredThrough} busy={busy}
                    about={JSON.stringify([messages.map(({ video }) => video?.context), brief.preparedAt])}
                    loadFacts={() => attachmentRequest(attachmentUrl('videos', message.id, '/brief'), undefined, 'The workout and previous video could not load.') as Promise<BriefFacts>}
                    loadPlayback={loadPlayback} archiveUrl={messageId => String(attachmentUrl('videos', messageId, '/archive'))}
                    onShow={player.show} onCompare={player.compare}
                    onConfirm={exercise => confirmExercise(message.id, exercise)} onDismiss={lines => dismissBrief(message.id, message.video?.stream_uid, lines)}
                  /></Suspense>)}
                /> : <>{written}{later}</>}
                {message.images?.length ? <MessageImages images={message.images} own={!fromClient} loadDelivery={() => loadImages(message.id)} sourceOf={sourceOf} /> : null}
                {!fromClient && <div className="comm-message-foot">
                  {!readOnly && <FileNoteControl body={message.body} fileNote={message.file_note} disabled={busy} onSave={note => saveFileNote(message.id, note)} />}
                  {['failed', 'sending', 'pending'].includes(message.notification_status || '') && !attachmentInFlight(message) && <button disabled={busy} onClick={async () => { if (sending.current) return; sending.current = true; setBusy(true); try { const result = await api({}, { action: 'notify', messageId: message.id }); setMessages(previous => previous.map(item => item.id === message.id ? result.message : item)); setNotice(result.message.notification_status === 'sent' ? 'Email notification sent.' : 'Message remains on the dashboard. Email notification was not confirmed.'); } catch (failure) { setError((failure as Error).message); setSignedOut(isSignedOut(failure)); } finally { sending.current = false; setBusy(false); } }}>Retry email notification</button>}
                  {message.notification_status === 'sent' && <span className="comm-muted">Email notification sent</span>}
                </div>}
              </li>
            </Fragment>;
          }) : messages.flatMap((message, index) => {
            const currentDay = formatDateKey(new Date(message.created_at));
            const previousDay = index > 0 ? formatDateKey(new Date(messages[index - 1].created_at)) : null;
            const items = [];
            if (currentDay !== previousDay) {
              items.push(<li key={`day-${currentDay}-${message.id}`} className="comm-day-sep" aria-hidden="true"><span>{shortDateLabel(message.created_at, nowYear)}</span></li>);
            }
            items.push(
              <li key={message.id} data-message-id={message.id} className={`comm-bubble-row ${message.sender === 'coach' ? 'comm-from-coach' : 'comm-from-client'}`}>
                <div className="comm-bubble">
                  {message.body && <p>{message.body}</p>}
                  {message.video && <MessageVideo video={message.video} coach={false} sender={message.sender} loadPlayback={() => loadPlayback(message.id)} archiveUrl={null} download={null} markup={null} seek={seek?.messageId === message.id ? seek : null} />}
                  {message.images?.length ? <MessageImages images={message.images} own={message.sender === 'client'} loadDelivery={() => loadImages(message.id)} sourceOf={sourceOf} /> : null}
                </div>
                <div className="comm-bubble-meta">
                  {message.sender === 'coach' && <span>{coachName} · </span>}
                  <time dateTime={new Date(message.created_at).toISOString()}>{timeOnlyLabel(message.created_at)}</time>
                </div>
              </li>,
            );
            return items;
          })}
        </ol>
        <div ref={messagesEndRef} className="comm-messages-end" aria-hidden="true" />
        <form onSubmit={sendMessage} className={!coach ? 'comm-client-form' : undefined}>
          {!selected && !formCheckHref && (coach ? (
            <div className="comm-context-select"><label>About<select disabled={readOnly} aria-label="About" value={workoutDate} onChange={event => write({ workoutDate: event.target.value, occurrenceId: '' })}><option value="">General message</option>{workouts.map(workout => <option key={workout.date} value={workout.date}>{workout.date} · {workout.title}</option>)}</select></label>{workoutDate && <label>Exercise (optional)<select disabled={readOnly || needExercises} aria-label="Exercise (optional)" value={occurrenceId} onChange={event => write({ occurrenceId: event.target.value })}><option value="">{needExercises ? (choiceError ? 'Exercises unavailable' : 'Loading exercises…') : 'Whole workout'}</option>{linkedWorkout?.exercises?.map(exercise => <option key={exercise.occurrenceId} value={exercise.occurrenceId}>{exercise.name}</option>)}</select></label>}</div>
          ) : contextOpen ? (
            <div className="comm-context-panel">
              <div className="comm-context-select">
                <label>About<select disabled={readOnly} aria-label="About" value={workoutDate} onChange={event => write({ workoutDate: event.target.value, occurrenceId: '' })}><option value="">General message</option>{workouts.map(workout => <option key={workout.date} value={workout.date}>{shortIsoDate(workout.date, nowYear)} · {workout.title}</option>)}</select></label>
                {workoutDate && <label>Exercise (optional)<select disabled={readOnly} aria-label="Exercise (optional)" value={occurrenceId} onChange={event => write({ occurrenceId: event.target.value })}><option value="">Whole workout</option>{workouts.find(workout => workout.date === workoutDate)?.exercises?.map(exercise => <option key={exercise.occurrenceId} value={exercise.occurrenceId}>{exercise.name}</option>)}</select></label>}
              </div>
              <button type="button" className="comm-ctx-done" onClick={() => setContextOpen(false)}>Done</button>
            </div>
          ) : workoutDate ? (
            <div className="comm-ctx-chip-row">
              <button type="button" className="comm-ctx-chip" disabled={readOnly} onClick={() => setContextOpen(true)}>{contextChipLabel}</button>
              {!readOnly && <button type="button" className="comm-ctx-clear" aria-label="Remove workout link" onClick={() => write({ workoutDate: '', occurrenceId: '' })}>×</button>}
            </div>
          ) : workouts.length > 0 && !readOnly ? (
            <button type="button" className="comm-ctx-toggle" onClick={() => setContextOpen(true)}>+ Link a workout or exercise</button>
          ) : null)}
          {formCheck && !coach && <p className="comm-form-check" role="note"><strong>Form check:</strong> Video up to 2 min (1080p). Add a note if you like.</p>}
          {staged && <ul className="comm-staged" aria-label="Attachments to send">{staged.kind === 'images'
            ? staged.items.map((item, index) => <li key={item.previewUrl}><img src={item.previewUrl} alt="" /><button type="button" disabled={attachLocked} aria-label={`Remove ${item.file.name}`} onClick={() => unstage(index)}>Remove</button></li>)
            : <li className="comm-staged-video"><span>{staged.file.name}{staged.durationSeconds === null ? '' : ` · ${clipLength(staged.durationSeconds)}`}</span><button type="button" disabled={attachLocked} aria-label={`Remove ${staged.file.name}`} onClick={() => unstage(0)}>Remove</button></li>}</ul>}
          {!coach && staging && <div className="comm-upload" role="status" aria-live="polite"><p>Checking the video…</p></div>}
          {upload?.kind === 'video' && <div className="comm-upload" role="status" aria-live="polite">
            {upload.phase === 'checking' && <p>Checking the video…</p>}
            {upload.phase === 'uploading' && <>
              <p>{upload.waiting ? 'Waiting for a connection… The upload carries on where it stopped.' : `Uploading video… ${Math.floor(upload.sent / Math.max(upload.total, 1) * 100)}%`}</p>
              <progress max={upload.total} value={upload.sent} aria-label="Video upload progress" />
              <p className="comm-muted">Keep this page open until it finishes.</p>
              {upload.transfer && <button type="button" onClick={() => upload.transfer?.abort()}>Pause upload</button>}
            </>}
            {upload.phase === 'paused' && <>
              <p role={upload.error ? 'alert' : undefined}>{upload.error || `Upload paused at ${Math.floor(upload.sent / Math.max(upload.total, 1) * 100)}%.`}</p>
              <p className="comm-muted">Your message stays saved in its conversation. Resume to finish sending the video.</p>
            </>}
            {upload.phase === 'failed' && <p role="alert">{upload.error || 'The upload stopped.'}</p>}
            {(upload.phase === 'failed' || upload.phase === 'paused') && <>
              <button type="button" onClick={() => { const { file, reply, messageId, intent, saved, from } = upload; setUpload(null); void sendVideo(file, reply?.durationSeconds, reply, undefined, messageId && intent ? { messageId, intent, saved, from } : undefined); }}>Resume upload</button> <button type="button" onClick={() => { if (upload.messageId) forgetUpload(upload.messageId); setUpload(null); }}>Cancel</button>
            </>}
          </div>}
          {upload?.kind === 'images' && <div className="comm-upload" role="status" aria-live="polite">
            {upload.phase === 'uploading' && <>
              <p>Uploading images… {Math.min(upload.done + 1, upload.count)} of {upload.count}</p>
              <progress max={upload.total} value={upload.sent} aria-label="Image upload progress" />
              <p className="comm-muted">Keep this page open until it finishes.</p>
            </>}
            {upload.phase === 'failed' && <>
              <p role="alert">{upload.error || 'The upload stopped.'}</p>
              <button type="button" onClick={() => { void runImages(); }}>Retry</button> <button type="button" onClick={dropImagesJob}>Cancel</button>
            </>}
          </div>}
          {coach ? <>
            <label>{selected ? 'Reply' : `Message ${clientName}`}<textarea ref={composerRef} required={!staged} maxLength={4000} rows={4} value={body} disabled={busy || readOnly || draftLoading} onChange={event => write({ body: event.target.value })} placeholder="Write your message…" /></label>
            {composer && <ReplyDraftStatus draft={composer} />}
            <div className="comm-send"><label className={`comm-attach${attachLocked ? ' comm-attach-disabled' : ''}`}><input type="file" multiple accept={ATTACH_ACCEPT} aria-label="Attach images or a video" disabled={attachLocked} onChange={event => { const files = Array.from(event.target.files || []); event.target.value = ''; if (files.length) void stage(files); }} />Attach images or a video</label><label className="comm-email"><input type="checkbox" checked={notify} disabled={busy || draftLoading} onChange={event => composer?.change({ notify: event.target.checked })} /> Also notify by email</label>{composer && hasTypedBody && <button type="button" disabled={busy} onClick={() => void discardDraft()}>Discard draft</button>}<button className="comm-primary" disabled={busy || readOnly || (staged ? attachLocked : !hasTypedBody)} type="submit">{busy ? 'Working…' : selected ? 'Send reply' : 'Send message'}</button></div>
          </> : (
            <div className="comm-composer-bar">
              <label className={`comm-attach comm-attach-icon${formCheck && !staged ? ' comm-attach-prominent' : ''}${attachLocked ? ' comm-attach-disabled' : ''}`} title={staged?.kind === 'video' ? 'Change video' : 'Attach video'}>
                <input type="file" accept="video/*" aria-label={staged?.kind === 'video' ? 'Change video' : 'Record or choose a video'} disabled={attachLocked} onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void stageClient(file); }} />
                <VideoIcon />
              </label>
              <textarea
                ref={composerRef}
                aria-label={selected ? 'Reply' : `Message ${coachName}`}
                autoFocus={composeOnOpen && !selected}
                required={!staged}
                maxLength={4000}
                rows={1}
                value={body}
                disabled={busy || readOnly || uploading || (hasFailedComposerUpload && staged === null)}
                onChange={event => write({ body: event.target.value })}
                placeholder={formCheck ? 'Add a note (optional)…' : selected ? 'Reply…' : `Message ${coachName}…`}
              />
              <button
                className="comm-primary comm-send-icon"
                aria-label={busy ? 'Working…' : selected ? 'Send reply' : 'Send message'}
                title={selected ? 'Send reply' : 'Send message'}
                disabled={busy || readOnly || staging || (staged ? attachLocked : !hasTypedBody)}
                type="submit"
              >
                <SendArrowIcon />
              </button>
            </div>
          )}
        </form>
      </div>}
    </div>}
  </section>;
}
