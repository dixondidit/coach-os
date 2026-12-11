import { useEffect, useMemo, useRef, useState } from 'react';
import { LIVE_CONSENT_BROADCAST_CHANNEL } from '../lib/liveSessionRecorder';
import SessionCloseoutPanel from './SessionCloseoutPanel';
import SessionLiveCapture from './SessionLiveCapture';
import { coachDay } from '../lib/dateKeys';
import { fetchAgendas } from '../lib/liveAgenda';
import type { SessionAgenda } from '../lib/sessionAgendaStore';
import SessionRecordingUpload from './SessionRecordingUpload';
import type { ClientSessionPreview, SessionDictation, SessionDraft, SessionPublicationStatus, SessionReview, SessionSummary } from '../lib/sessionReview';
import type { SessionRecordingPreference as RecordingSetting } from '../lib/sessionRecordingPreference';

type Props = {
  clientEmail: string;
  clientName: string;
  onDirtyChange?: (dirty: boolean) => void;
  /** A `?session=` deep link. Opened on first load only if it is one of this client's sessions. */
  initialSessionId?: string;
  /** False while another workspace mode covers this one. Coming back reads the Cockpit's live capture again. Defaults to true. */
  active?: boolean;
  /** Goes up each time a Cockpit agenda write is stored, which also reads the live capture again. */
  agendaSaves?: number;
};

type Tab = 'notes' | 'recap' | 'transcript' | 'closeout';
const PAGE_SIZE = 20;
const fieldClass = 'mt-1.5 block w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2.5 text-sm leading-6 text-coach-ink shadow-sm outline-none transition focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20 disabled:bg-coach-surface disabled:text-coach-muted';
const buttonClass = 'rounded-lg border border-coach-border bg-coach-card px-3 py-2 text-sm font-semibold text-coach-ink shadow-sm transition hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:cursor-not-allowed disabled:opacity-45';
const dangerButtonClass = 'rounded-lg border border-red-200 bg-coach-card px-3 py-2 text-sm font-semibold text-red-700 shadow-sm transition hover:bg-red-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:cursor-not-allowed disabled:opacity-45';
const primaryButtonClass = 'rounded-lg bg-coach-accent px-3.5 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:cursor-not-allowed disabled:opacity-45';

const noteFields: Array<{ key: keyof SessionDraft['notes']; label: string; help: string; private?: boolean }> = [
  { key: 'subjective', label: 'Client report', help: 'What the client reported: changes, practice, feelings, constraints, priorities, and questions.' },
  { key: 'objective', label: 'Session observations', help: 'Activities, setup, dosage, coach-stated observations, cues, and responses.' },
  { key: 'assessment', label: 'Coaching interpretation', help: 'Your interpretation, supporting evidence, uncertainty, and what to revisit.', private: true },
  { key: 'plan', label: 'Agreed plan', help: 'Confirmed client actions, dosage, modifications, coach follow-ups, and next-session focus.' },
];

const recapFields: Array<{ key: 'takeaways' | 'feedback' | 'nextSteps'; label: string; help: string }> = [
  { key: 'takeaways', label: 'What we worked on', help: 'Short bullets written to the client as "you": what we worked on and the cues that matter.' },
  { key: 'feedback', label: 'What you told me', help: 'What they said they felt, noticed, or asked, in their words rather than as measured outcomes.' },
  { key: 'nextSteps', label: 'Your next steps', help: 'Only the actions and follow-ups that were actually agreed, written as things to do.' },
];

function draftFrom(session: SessionReview): SessionDraft {
  return {
    date: session.date,
    title: session.title,
    notes: { ...session.notes },
    recap: { ...session.recap },
    segments: session.segments.map((segment) => ({ ...segment })),
    checklist: { ...session.checklist },
    dictation: { ...session.dictation },
  };
}

function signature(draft: SessionDraft | null) {
  return draft ? JSON.stringify(draft) : '';
}

function formatDate(value: string) {
  if (!value) return 'No date';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(`${value}T12:00:00`));
}

function formatTime(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

// A small Markdown subset, rendered as React text: no raw HTML, scripts, or links.
function MarkdownText({ text, fallback = 'Not recorded' }: { text: string; fallback?: string }) {
  const inline = (value: string) => value.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('*') && part.endsWith('*')) return <em key={index}>{part.slice(1, -1)}</em>;
    return part;
  });
  const blocks: Array<{ list: boolean; lines: string[] }> = [];
  for (const line of (text || fallback).split('\n')) {
    if (!line.trim()) { blocks.push({ list: false, lines: [] }); continue; }
    const list = /^[-*] /.test(line);
    const previous = blocks[blocks.length - 1];
    if (previous?.lines.length && previous.list === list) previous.lines.push(line);
    else blocks.push({ list, lines: [line] });
  }
  return <div className="mt-1 space-y-3 text-sm font-normal leading-6 text-coach-ink">{blocks.filter(block => block.lines.length).map((block, index) => block.list
    ? <ul key={index} className="list-disc space-y-2 pl-5">{block.lines.map((line, lineIndex) => <li key={lineIndex}>{inline(line.slice(2))}</li>)}</ul>
    : <p key={index} className="whitespace-pre-wrap">{inline(block.lines.join('\n'))}</p>)}</div>;
}

function MarkdownEditor({ value, onChange, rows = 6, placeholder, ariaLabel }: { value: string; onChange: (value: string) => void; rows?: number; placeholder?: string; ariaLabel?: string }) {
  const [preview, setPreview] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  function format(prefix: string, suffix = prefix, linePrefix = false) {
    const element = ref.current;
    if (!element) return;
    const start = element.selectionStart;
    const end = element.selectionEnd;
    let next: string;
    let cursorStart: number;
    let cursorEnd: number;
    if (linePrefix) {
      const lineStart = value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
      const nextLine = value.indexOf('\n', start);
      const lineEnd = end > start ? end : nextLine === -1 ? value.length : nextLine;
      const selection = value.slice(lineStart, lineEnd);
      const formatted = selection.split('\n').map((line) => `${prefix}${line}`).join('\n');
      next = value.slice(0, lineStart) + formatted + value.slice(lineStart + selection.length);
      cursorStart = lineStart;
      cursorEnd = lineStart + formatted.length;
    } else {
      const selected = value.slice(start, end) || 'text';
      next = value.slice(0, start) + prefix + selected + suffix + value.slice(end);
      cursorStart = start + prefix.length;
      cursorEnd = cursorStart + selected.length;
    }
    onChange(next);
    requestAnimationFrame(() => { ref.current?.focus(); ref.current?.setSelectionRange(cursorStart, cursorEnd); });
  }
  return <div className="mt-1.5 overflow-hidden rounded-lg border border-coach-border bg-coach-card shadow-sm focus-within:border-coach-focus focus-within:ring-2 focus-within:ring-coach-focus/20">
    <div className="flex items-center gap-1 border-b border-coach-border bg-coach-surface px-2 py-1.5">
      <button type="button" disabled={preview} aria-label="Bold" onClick={() => format('**')} className="rounded px-2 py-1 text-xs font-bold text-coach-ink hover:bg-coach-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" title="Bold">B</button>
      <button type="button" disabled={preview} aria-label="Italic" onClick={() => format('*')} className="rounded px-2 py-1 text-xs italic text-coach-ink hover:bg-coach-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" title="Italic">I</button>
      <button type="button" disabled={preview} aria-label="Bulleted list" onClick={() => format('- ', '', true)} className="rounded px-2 py-1 text-xs font-semibold text-coach-ink hover:bg-coach-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" title="Bulleted list">• List</button>
      <button type="button" onClick={() => setPreview((current) => !current)} className="ml-auto rounded px-2 py-1 text-xs font-semibold text-coach-accent hover:bg-coach-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">{preview ? 'Edit' : 'Preview'}</button>
    </div>
    {preview ? <div className="min-h-[9rem] px-3 py-2.5"><MarkdownText text={value} fallback="Nothing written yet." /></div> : <textarea ref={ref} aria-label={ariaLabel} rows={rows} value={value} onChange={(event) => onChange(event.target.value)} className="block w-full resize-y border-0 bg-coach-card px-3 py-2.5 text-sm leading-6 text-coach-ink outline-none disabled:bg-coach-surface disabled:text-coach-muted" placeholder={placeholder} />}
  </div>;
}

async function responseError(response: Response) {
  try {
    const body = await response.json();
    return body.error || body.message || `Request failed (${response.status}).`;
  } catch {
    return `Request failed (${response.status}).`;
  }
}

function ApprovalBadge({ approvedRevision }: { approvedRevision: number | null }) {
  const approved = approvedRevision !== null;
  return <span className={`rounded-full px-2 py-1 text-xs font-semibold ${approved ? 'bg-emerald-100 text-emerald-800' : 'bg-coach-surface text-coach-muted'}`}>
    {approved ? 'Approved' : 'Not approved'}
  </span>;
}

function PublicationBadge({ publication, revision, publishing }: { publication: SessionPublicationStatus | null; revision: number; publishing: boolean }) {
  if (publishing) return <span role="status" className="rounded-full bg-amber-100 px-2 py-1 text-xs font-semibold text-amber-800">Publishing…</span>;
  if (!publication) return <span className="rounded-full bg-coach-surface px-2 py-1 text-xs font-semibold text-coach-muted">Publication unavailable</span>;
  const current = publication.state === 'published' && publication.lastPublishedRevision === revision;
  const styles = current ? 'bg-emerald-100 text-emerald-800' : publication.state === 'failed' ? 'bg-red-100 text-red-800' : publication.state === 'unknown' || publication.state === 'publishing' ? 'bg-amber-100 text-amber-800' : 'bg-coach-surface text-coach-muted';
  const label = current ? 'Published' : publication.state === 'publishing' ? 'Publishing…' : publication.state === 'unknown' ? 'Publication unconfirmed' : publication.state === 'failed' ? 'Publication failed' : 'Current version unpublished';
  return <span className={`rounded-full px-2 py-1 text-xs font-semibold ${styles}`}>{label}</span>;
}

export default function SessionReviewWorkspace({ clientEmail, clientName, onDirtyChange, initialSessionId, active = true, agendaSaves = 0 }: Props) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [session, setSession] = useState<SessionReview | null>(null);
  const [draft, setDraft] = useState<SessionDraft | null>(null);
  const [savedSignature, setSavedSignature] = useState('');
  const [tab, setTab] = useState<Tab>('notes');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [intakeBusy, setIntakeBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [linkNotice, setLinkNotice] = useState('');
  // Applied once, by the first list that loads for the client the link named.
  const linkedSessionRef = useRef(initialSessionId?.trim() ? { email: clientEmail, id: initialSessionId.trim() } : null);
  const [showCreate, setShowCreate] = useState(false);
  const [newDate, setNewDate] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  });
  const [newTitle, setNewTitle] = useState('Coaching session');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [correctingSegmentId, setCorrectingSegmentId] = useState<string | null>(null);
  const [uploadKey, setUploadKey] = useState(0);
  const [loadEpoch, setLoadEpoch] = useState(0);
  const [failedSessionId, setFailedSessionId] = useState<string | null>(null);
  const [publication, setPublication] = useState<SessionPublicationStatus | null>(null);
  const [publicationLoading, setPublicationLoading] = useState(false);
  const [publicationBusy, setPublicationBusy] = useState(false);
  const [publicationError, setPublicationError] = useState('');
  const [metadataBusy, setMetadataBusy] = useState(false);
  const [metadataError, setMetadataError] = useState('');
  const [metadataNotice, setMetadataNotice] = useState('');
  const [recordingSetting, setRecordingSetting] = useState<RecordingSetting | null>(null);
  const [recordingSettingEmail, setRecordingSettingEmail] = useState('');
  const [recordingSettingLoading, setRecordingSettingLoading] = useState(true);
  const [recordingSettingSaving, setRecordingSettingSaving] = useState(false);
  const [recordingSettingError, setRecordingSettingError] = useState('');
  /** Promises waiting on a decision in the open session's closeout, for the tab's count. */
  const [closeoutWaiting, setCloseoutWaiting] = useState(0);
  /** Closed agendas with no recording, each a closeout of its own (issue #465). */
  const [agendaOnly, setAgendaOnly] = useState<SessionAgenda[]>([]);
  /** The agenda-only closeout on screen instead of a session, if any. */
  const [openAgenda, setOpenAgenda] = useState<SessionAgenda | null>(null);
  /** Goes up when Closeout links an agenda, which reads the agenda-only list again. */
  const [agendaLinks, setAgendaLinks] = useState(0);
  const audioRef = useRef<HTMLAudioElement>(null);
  const requestRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const currentSessionIdRef = useRef<string | null>(null);
  const publicationRequestRef = useRef(0);
  const metadataRequestRef = useRef(0);
  const recordingSettingRequestRef = useRef(0);
  const recordingClientRef = useRef(clientEmail);
  recordingClientRef.current = clientEmail;
  const draftRef = useRef<SessionDraft | null>(null);
  currentSessionIdRef.current = session?.id || null;
  draftRef.current = draft;
  const dirty = Boolean(draft && signature(draft) !== savedSignature);
  const dirtyRef = useRef(dirty);
  const dirtyCallbackRef = useRef(onDirtyChange);

  useEffect(() => { dirtyCallbackRef.current = onDirtyChange; }, [onDirtyChange]);
  useEffect(() => {
    dirtyRef.current = dirty;
    dirtyCallbackRef.current?.(dirty || busy || intakeBusy || metadataBusy);
  }, [dirty, busy, intakeBusy, metadataBusy]);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; requestRef.current?.abort(); dirtyCallbackRef.current?.(false); }; }, []);

  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    const requestId = ++recordingSettingRequestRef.current;
    setRecordingSetting(null);
    setRecordingSettingEmail('');
    setRecordingSettingLoading(true);
    setRecordingSettingSaving(false);
    setRecordingSettingError('');
    fetch(`/api/session-recording-settings?email=${encodeURIComponent(clientEmail)}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(await responseError(response));
        return response.json() as Promise<{ recording: RecordingSetting }>;
      })
      .then((payload) => { if (current && recordingSettingRequestRef.current === requestId) { setRecordingSetting(payload.recording); setRecordingSettingEmail(clientEmail); } })
      .catch((reason) => { if (current && recordingSettingRequestRef.current === requestId && reason?.name !== 'AbortError') setRecordingSettingError(reason instanceof Error ? reason.message : 'Session recording setting could not load.'); })
      .finally(() => { if (current && recordingSettingRequestRef.current === requestId) setRecordingSettingLoading(false); });
    return () => { current = false; controller.abort(); };
  }, [clientEmail]);

  async function refreshRecordingSetting() {
    const scope = clientEmail;
    const requestId = ++recordingSettingRequestRef.current;
    setRecordingSettingLoading(true);
    setRecordingSettingError('');
    try {
      const response = await fetch(`/api/session-recording-settings?email=${encodeURIComponent(clientEmail)}`);
      if (!response.ok) throw new Error(await responseError(response));
      const payload = await response.json() as { recording: RecordingSetting };
      if (!mountedRef.current || recordingSettingRequestRef.current !== requestId || scope !== recordingClientRef.current) return;
      setRecordingSetting(payload.recording);
      setRecordingSettingEmail(scope);
    } catch (reason) {
      if (mountedRef.current && recordingSettingRequestRef.current === requestId && scope === recordingClientRef.current) setRecordingSettingError(reason instanceof Error ? reason.message : 'Session recording setting could not load.');
    } finally { if (mountedRef.current && recordingSettingRequestRef.current === requestId && scope === recordingClientRef.current) setRecordingSettingLoading(false); }
  }

  async function updateRecordingSetting(enabled: boolean) {
    if (!recordingSetting || recordingSettingEmail !== clientEmail || recordingSettingLoading || recordingSettingSaving || recordingSettingError) return;
    const scope = clientEmail;
    const requestId = ++recordingSettingRequestRef.current;
    setRecordingSettingSaving(true);
    setRecordingSettingError('');
    try {
      const response = await fetch('/api/session-recording-settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: clientEmail, enabled, expectedRevision: recordingSetting.revision }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      const payload = await response.json() as { recording: RecordingSetting };
      if (!mountedRef.current || recordingSettingRequestRef.current !== requestId || scope !== recordingClientRef.current) return;
      setRecordingSetting(payload.recording);
      setRecordingSettingEmail(scope);
      try {
        if (typeof BroadcastChannel !== 'undefined') {
          const channel = new BroadcastChannel(LIVE_CONSENT_BROADCAST_CHANNEL);
          channel.postMessage({
            email: clientEmail.trim().toLowerCase(),
            enabled: payload.recording.enabled,
            revision: payload.recording.revision,
          });
          channel.close();
        }
      } catch { /* cross-tab notice is best-effort; Cockpit also polls */ }
    } catch (reason) {
      if (mountedRef.current && recordingSettingRequestRef.current === requestId && scope === recordingClientRef.current) setRecordingSettingError(reason instanceof Error ? reason.message : 'Session recording setting could not be saved. Refresh and retry.');
    } finally { if (mountedRef.current && recordingSettingRequestRef.current === requestId && scope === recordingClientRef.current) setRecordingSettingSaving(false); }
  }

  useEffect(() => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    setError('');
    setFailedSessionId(null);
    setSessions([]);
    setSession(null);
    setDraft(null);
    setSavedSignature('');
    setOpenAgenda(null);
    setAgendaOnly([]);
    fetch(`/api/sessions?email=${encodeURIComponent(clientEmail)}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(await responseError(response));
        return response.json();
      })
      .then((payload) => {
        if (controller.signal.aborted || requestRef.current !== controller) return;
        const next = (payload.sessions || []) as SessionSummary[];
        setSessions(next);
        const linked = linkedSessionRef.current;
        linkedSessionRef.current = null;
        // The list is already scoped to this client, so an id outside it is never fetched.
        const linkedId = linked?.email === clientEmail && next.some((item) => item.id === linked.id) ? linked.id : null;
        if (linked && !linkedId) setLinkNotice(`That session link doesn't match any of ${clientName}'s sessions, so their sessions are shown instead.`);
        const target = linkedId || next[0]?.id;
        if (target) return loadSession(target, controller);
      })
      .catch((reason) => { if (reason?.name !== 'AbortError' && requestRef.current === controller) { setError(reason instanceof Error ? reason.message : 'Sessions could not load.'); setFailedSessionId(''); } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [clientEmail, loadEpoch]);

  async function loadSession(id: string, existingController?: AbortController) {
    const controller = existingController || new AbortController();
    if (!existingController) {
      requestRef.current?.abort();
      requestRef.current = controller;
      setLoading(true);
    }
    setError('');
    setFailedSessionId(null);
    try {
      const response = await fetch(`/api/sessions?email=${encodeURIComponent(clientEmail)}&id=${encodeURIComponent(id)}`, { signal: controller.signal });
      if (!response.ok) throw new Error(await responseError(response));
      const payload = await response.json() as { session: SessionReview; preview: ClientSessionPreview; deletable?: boolean };
      if (controller.signal.aborted || requestRef.current !== controller) return;
      applyServerSession(payload.session, payload.preview, payload.deletable);
      setOpenAgenda(null);
    } catch (reason) {
      if ((reason as { name?: string })?.name !== 'AbortError' && requestRef.current === controller) { setError(reason instanceof Error ? reason.message : 'The session could not load.'); setFailedSessionId(id); }
    } finally {
      if (!existingController && !controller.signal.aborted) setLoading(false);
    }
  }

  async function refreshPublication(id = session?.id) {
    if (!id) return;
    const requestEpoch = ++publicationRequestRef.current;
    setPublicationLoading(true);
    setPublicationError('');
    try {
      const response = await fetch(`/api/session-publication?email=${encodeURIComponent(clientEmail)}&id=${encodeURIComponent(id)}`);
      if (!response.ok) throw new Error(await responseError(response));
      const payload = await response.json() as { publication: SessionPublicationStatus };
      if (mountedRef.current && currentSessionIdRef.current === id && publicationRequestRef.current === requestEpoch) setPublication(payload.publication);
    } catch (reason) {
      if (mountedRef.current && currentSessionIdRef.current === id && publicationRequestRef.current === requestEpoch) setPublicationError(reason instanceof Error ? reason.message : 'Publication status could not load.');
    } finally { if (mountedRef.current && publicationRequestRef.current === requestEpoch) setPublicationLoading(false); }
  }

  /** `deletable` comes from the server; when a response omits it, the listed value is kept. */
  function applyServerSession(next: SessionReview, _nextPreview?: ClientSessionPreview, deletable?: boolean) {
    // Creating, uploading or retrying opens a session, which replaces an agenda-only closeout on screen.
    if (next.id !== currentSessionIdRef.current) setOpenAgenda(null);
    const sessionChanged = currentSessionIdRef.current !== next.id;
    const revisionChanged = session?.revision !== next.revision;
    const nextDraft = draftFrom(next);
    setSession(next);
    setDraft(nextDraft);
    setSavedSignature(signature(nextDraft));
    setSessions((items) => {
      const summary: SessionSummary = {
        id: next.id, clientEmail: next.clientEmail, date: next.date, title: next.title,
        revision: next.revision, audio: next.audio, approvals: next.approvals,
        dictation: { status: next.dictation.status }, updatedAt: next.updatedAt,
        deletable: deletable ?? items.find((item) => item.id === next.id)?.deletable ?? false,
      };
      return [summary, ...items.filter((item) => item.id !== next.id)].sort((a, b) => b.date.localeCompare(a.date));
    });
    setPage(0);
    setSearch('');
    setCorrectingSegmentId(null);
    if (sessionChanged) setPublication(null);
    setPublicationError('');
    if (sessionChanged || revisionChanged) {
      metadataRequestRef.current += 1;
      setMetadataBusy(false);
      setMetadataError('');
      setMetadataNotice('');
    }
    if (sessionChanged || revisionChanged) {
      setPublicationBusy(false);
      publicationRequestRef.current += 1;
    }
  }


  useEffect(() => { if (session?.id) void refreshPublication(session.id); }, [clientEmail, session?.id, session?.revision]);

  const recapBodyAvailable = Boolean(draft && recapFields.some((field) => draft.recap[field.key].trim()));
  const metadataMissing = Boolean(draft && !draft.recap.overview.trim());
  const recordingEnabled = Boolean(recordingSetting?.enabled && recordingSettingEmail === clientEmail && !recordingSettingLoading && !recordingSettingSaving && !recordingSettingError);

  function confirmDiscard() {
    return !dirtyRef.current || window.confirm('Discard your unsaved session edits?');
  }

  async function selectSession(id: string) {
    if (busy || publicationBusy || metadataBusy || loading) return;
    // Back from an agenda-only closeout to the session already loaded: its draft never left, so nothing is discarded.
    if (session?.id === id) { setOpenAgenda(null); return; }
    if (!confirmDiscard()) return;
    setLinkNotice('');
    setOpenAgenda(null);
    await loadSession(id);
  }

  // Agenda-only closeouts: agendas that ended, or whose day has passed, with no recording linked.
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const today = coachDay();
    fetchAgendas(clientEmail, controller.signal)
      .then((agendas) => {
        if (controller.signal.aborted) return;
        const list = agendas.filter((agenda) => !agenda.linkedSessionId && agenda.status !== 'cancelled' && (agenda.status === 'closed' || agenda.scheduledDate < today))
          .sort((a, b) => b.scheduledDate.localeCompare(a.scheduledDate));
        setAgendaOnly(list);
        // An open agenda-only closeout that has since been linked or reopened leaves the list, and the screen.
        setOpenAgenda((open) => (open && list.some((agenda) => agenda.agendaId === open.agendaId) ? open : null));
      })
      .catch(() => { if (!controller.signal.aborted) setAgendaOnly([]); });
    return () => controller.abort();
  }, [clientEmail, active, agendaSaves, sessions.length, agendaLinks, loadEpoch]);

  // The closeout's count of promises waiting on the coach, for the tab label. While the tab is open, the panel reports it.
  useEffect(() => { setCloseoutWaiting(0); }, [clientEmail, session?.id]);
  useEffect(() => {
    if (tab === 'closeout' || !session?.id) return;
    const controller = new AbortController();
    fetch(`/api/session-closeout?email=${encodeURIComponent(clientEmail)}&sessionId=${encodeURIComponent(session.id)}`, { signal: controller.signal })
      .then((response) => (response.ok ? response.json() as Promise<{ closeout: { promises: Array<{ status: string }> } }> : null))
      .then((payload) => { if (payload && !controller.signal.aborted) setCloseoutWaiting(payload.closeout.promises.filter((promise) => promise.status === 'proposed').length); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [clientEmail, session?.id, session?.revision, tab]);

  /** Shows an agenda-only closeout. The session's draft stays as it is underneath, so nothing needs discarding. */
  function selectAgenda(agenda: SessionAgenda) {
    if (busy || publicationBusy || metadataBusy || loading || intakeBusy || openAgenda?.agendaId === agenda.agendaId) return;
    setLinkNotice('');
    setOpenAgenda(agenda);
  }

  async function createSession(event: React.FormEvent) {
    event.preventDefault();
    if (metadataBusy || !confirmDiscard()) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/sessions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: clientEmail, date: newDate, title: newTitle.trim() }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      const payload = await response.json() as { session: SessionReview; preview?: ClientSessionPreview; deletable?: boolean };
      if (!mountedRef.current) return;
      applyServerSession(payload.session, payload.preview, payload.deletable);
      setShowCreate(false);
      setNotice('Session created.');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'The session could not be created.'); }
    finally { setBusy(false); }
  }

  async function save() {
    if (!session || !draft || !dirty || metadataBusy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/sessions', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: clientEmail, id: session.id, revision: session.revision, draft }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      const payload = await response.json() as { session: SessionReview; preview: ClientSessionPreview; deletable?: boolean };
      if (!mountedRef.current) return;
      applyServerSession(payload.session, payload.preview, payload.deletable);
      setNotice('Session changes saved.');
    } catch (reason) {
      setError(`${reason instanceof Error ? reason.message : 'The session could not be saved.'} Your edits are still here.`);
    } finally { setBusy(false); }
  }

  async function approve(kind: 'recap' | 'transcript') {
    if (!session || !draft || metadataBusy) return;
    if (dirty) { setError('Save your edits before approving this version.'); return; }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/sessions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: clientEmail, id: session.id, revision: session.revision, action: 'approve', kind }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      const payload = await response.json() as { session: SessionReview; preview: ClientSessionPreview; deletable?: boolean };
      if (!mountedRef.current) return;
      applyServerSession(payload.session, payload.preview, payload.deletable);
      setNotice(`${kind === 'recap' ? 'Client recap' : 'Transcript'} approved for this saved version.`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Approval could not be recorded.'); }
    finally { setBusy(false); }
  }

  async function deleteDraft() {
    const summary = sessions.find((item) => item.id === session?.id);
    if (!session || !summary?.deletable || busy || publicationBusy || metadataBusy || intakeBusy) return;
    const title = summary.title.trim() || 'Untitled session';
    if (!window.confirm(`Delete the draft "${title}" from ${formatDate(summary.date)}? Its notes, transcript, and audio are removed for good.`)) return;
    const index = sessions.findIndex((item) => item.id === session.id);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/sessions', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: clientEmail, id: session.id, revision: session.revision }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      if (!mountedRef.current) return;
      const remaining = sessions.filter((item) => item.id !== session.id);
      const next = remaining[index] || remaining[index - 1];
      setSessions(remaining);
      setSession(null);
      setDraft(null);
      setSavedSignature('');
      setPublication(null);
      setNotice(`Deleted the draft "${title}".`);
      if (next) void loadSession(next.id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'The draft could not be deleted.'); }
    finally { if (mountedRef.current) setBusy(false); }
  }

  /** Delete the recording and transcript (consent withdrawn); notes and the published recap stay. */
  async function deleteRecording() {
    if (!session || busy || publicationBusy || metadataBusy || intakeBusy) return;
    if (dirty) { setError('Save or discard your edits before deleting the recording.'); return; }
    if (!window.confirm(`Delete the recording and transcript of "${session.title.trim() || 'Untitled session'}"? The session audio, private dictation audio, and transcript are removed for good. Notes and the client recap stay.`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/sessions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: clientEmail, id: session.id, revision: session.revision, action: 'delete-recording' }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      const payload = await response.json() as { session: SessionReview; preview: ClientSessionPreview; deletable?: boolean };
      if (!mountedRef.current) return;
      applyServerSession(payload.session, payload.preview, payload.deletable);
      setNotice('Deleted the recording and transcript. Notes and the client recap are kept.');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'The recording could not be deleted.'); }
    finally { if (mountedRef.current) setBusy(false); }
  }

  async function generateRecapMetadata() {
    if (!session || !draft || dirty || busy || publicationBusy || metadataBusy || !recapBodyAvailable) return;
    const sessionId = session.id;
    const expectedRevision = session.revision;
    const startingSignature = signature(draft);
    const requestEpoch = ++metadataRequestRef.current;
    setMetadataBusy(true);
    setMetadataError('');
    setMetadataNotice('');
    try {
      const response = await fetch(`/api/clients/${encodeURIComponent(clientEmail)}/sessions/${encodeURIComponent(sessionId)}/recap-metadata`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedRevision }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      const payload = await response.json() as { sessionId: string; revision: number; metadata: { overview: string } };
      if (!mountedRef.current || metadataRequestRef.current !== requestEpoch || currentSessionIdRef.current !== sessionId || payload.sessionId !== sessionId || payload.revision !== expectedRevision) return;
      if (signature(draftRef.current) !== startingSignature) {
        setMetadataNotice('Suggestions were not applied because the draft changed while they were being prepared. Try again after saving or discarding those edits.');
        return;
      }
      setDraft((current) => current && signature(current) === startingSignature ? { ...current, recap: { ...current.recap, overview: payload.metadata.overview } } : current);
      setMetadataNotice('Overview suggested. Review and edit it, then save the session.');
    } catch (reason) {
      if (mountedRef.current && metadataRequestRef.current === requestEpoch && currentSessionIdRef.current === sessionId) {
        setMetadataError(`${reason instanceof Error ? reason.message : 'The overview could not be generated.'} Your draft was not changed.`);
      }
    } finally {
      if (mountedRef.current && metadataRequestRef.current === requestEpoch && currentSessionIdRef.current === sessionId) setMetadataBusy(false);
    }
  }

  async function publish(action: 'publish' | 'reconcile') {
    if (!session || metadataBusy || (action === 'publish' && dirty) || publicationBusy) return;
    const sessionId = session.id;
    const requestEpoch = ++publicationRequestRef.current;
    setPublicationBusy(true);
    setPublicationError('');
    setNotice('');
    try {
      const revision = action === 'reconcile' ? publication?.pendingRevision || session.revision : session.revision;
      const response = await fetch('/api/session-publication', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: clientEmail, id: session.id, revision, action }),
      });
      if (!response.ok) throw new Error(await responseError(response));
      const payload = await response.json() as { publication: SessionPublicationStatus };
      if (!mountedRef.current || currentSessionIdRef.current !== sessionId || publicationRequestRef.current !== requestEpoch) return;
      setPublication(payload.publication);
      const confirmed = payload.publication.lastPublishedRevision === revision;
      if (confirmed) setNotice(action === 'reconcile' ? 'Publication confirmed. The recap is available to the client.' : 'Recap published to the client dashboard.');
    } catch (reason) {
      if (mountedRef.current && currentSessionIdRef.current === sessionId && publicationRequestRef.current === requestEpoch) {
        setPublicationError(`${reason instanceof Error ? reason.message : 'Publication could not be completed.'} Your saved recap is unchanged. Checking durable status…`);
        setPublicationBusy(false);
        void refreshPublication(sessionId);
      }
    } finally { if (mountedRef.current && currentSessionIdRef.current === sessionId) setPublicationBusy(false); }
  }

  async function attachDictation(file: File) {
    if (!session || !draft) return;
    if (dirty) { setError('Save your typed edits before attaching private dictation.'); setUploadKey((value) => value + 1); return; }
    const body = new FormData();
    body.append('email', clientEmail); body.append('id', session.id); body.append('revision', String(session.revision)); body.append('kind', 'dictation'); body.append('file', file);
    setBusy(true); setError(''); setNotice('');
    try {
      const response = await fetch('/api/session-audio', { method: 'POST', body });
      if (!response.ok) throw new Error(await responseError(response));
      const payload = await response.json() as { session: SessionReview; preview?: ClientSessionPreview };
      if (!mountedRef.current) return;
      applyServerSession(payload.session, payload.preview);
      setUploadKey((value) => value + 1);
      setNotice('Private dictation attached. Review it before approval.');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Private dictation could not be attached.'); }
    finally { setBusy(false); }
  }

  function seek(seconds: number) {
    if (!audioRef.current) return;
    audioRef.current.currentTime = seconds;
    void audioRef.current.play().catch(() => setError('Audio could not play. Check the recording and try again.'));
  }

  const filteredSegments = useMemo(() => {
    if (!draft) return [];
    const term = search.trim().toLocaleLowerCase();
    return term ? draft.segments.filter((item) => item.id === correctingSegmentId || item.text.toLocaleLowerCase().includes(term) || item.speaker.toLocaleLowerCase().includes(term)) : [];
  }, [draft?.segments, search, correctingSegmentId]);
  const pageCount = Math.max(1, Math.ceil(filteredSegments.length / PAGE_SIZE));
  const visibleSegments = filteredSegments.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  useEffect(() => { setPage(0); setCorrectingSegmentId(null); }, [search]);

  function patchDraft(update: Partial<SessionDraft>) { setDraft((current) => current ? { ...current, ...update } : current); }

  function exportTranscript() {
    if (!session || !draft) return;
    const payload = { sessionId: session.id, clientEmail: session.clientEmail, date: draft.date, title: draft.title, segments: draft.segments };
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${draft.date}-${draft.title.toLocaleLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'session'}-transcript.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  // The server decides; a publication started in this tab hides the action straight away.
  const canDelete = Boolean(session && sessions.find((item) => item.id === session.id)?.deletable
    && (!publication || (publication.state === 'unpublished' && publication.lastPublishedRevision == null)));

  return <div className="mx-auto max-w-[1500px] px-4 py-5 text-coach-ink">
    <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
      <div><h1 className="text-2xl font-bold tracking-tight text-coach-ink">{clientName}</h1><p className="mt-0.5 text-sm text-coach-muted">Sessions · Private review workspace</p></div>
      <button type="button" disabled={busy || metadataBusy || loading || intakeBusy} onClick={() => setShowCreate((value) => !value)} className={primaryButtonClass}>New session</button>
    </header>

    <section aria-label="Session recording & recaps" className="mb-4 rounded-xl border border-coach-border bg-coach-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h2 className="text-sm font-bold text-coach-ink">Session recording &amp; recaps</h2><p className="mt-1 text-xs text-coach-muted">{recordingSetting?.enabled ? 'New recordings, transcription, and recap generation are enabled. Turning this off stops new processing and preserves history.' : 'Off: new recordings, transcription, and recap generation are stopped. Session history, typed notes, and published recaps are preserved.'}</p><p className="mt-1 text-xs text-coach-muted">Enable after the client agrees to recording and transcription.</p></div>
        <label className="flex items-center gap-2 text-sm font-semibold text-coach-ink"><input type="checkbox" className="accent-coach-accent" aria-label="Enable session recording & recaps" checked={Boolean(recordingSetting?.enabled && recordingSettingEmail === clientEmail)} disabled={!recordingSetting || recordingSettingEmail !== clientEmail || recordingSettingLoading || recordingSettingSaving || Boolean(recordingSettingError)} onChange={(event) => void updateRecordingSetting(event.target.checked)} /> Enable</label>
      </div>
      {(recordingSettingLoading || recordingSettingSaving) && <p role="status" className="mt-2 text-xs text-coach-muted">{recordingSettingSaving ? 'Saving setting…' : 'Loading setting…'}</p>}
      {recordingSettingError && <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-xs text-red-800"><span>Session recording setting could not be confirmed: {recordingSettingError}</span><button type="button" disabled={recordingSettingLoading || recordingSettingSaving} onClick={() => void refreshRecordingSetting()} className="font-bold underline">Refresh and retry</button></div>}
    </section>

    {recordingEnabled && <SessionRecordingUpload key={clientEmail} email={clientEmail} session={session || undefined} disabled={busy || loading || dirty || !recordingEnabled} onBusy={setIntakeBusy} onOpen={id => { if (confirmDiscard()) void loadSession(id); }} />}

    {showCreate && <form onSubmit={createSession} className="mb-4 grid gap-3 rounded-xl border border-coach-accent/25 bg-coach-accent-soft/50 p-4 sm:grid-cols-[180px_1fr_auto] sm:items-end">
      <label className="text-sm font-semibold text-coach-ink">Session date<input required disabled={busy || metadataBusy || loading || intakeBusy} type="date" value={newDate} onChange={(event) => setNewDate(event.target.value)} className={fieldClass} /></label>
      <label className="text-sm font-semibold text-coach-ink">Title<input required disabled={busy || metadataBusy || loading || intakeBusy} value={newTitle} onChange={(event) => setNewTitle(event.target.value)} className={fieldClass} /></label>
      <button disabled={busy || metadataBusy || !newTitle.trim()} className={primaryButtonClass}>Create</button>
    </form>}

    {error && <div role="alert" className="mb-4 flex items-start justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm font-medium text-red-800"><span>{error}</span><span className="flex items-center gap-3">{failedSessionId !== null && <button type="button" disabled={loading} onClick={() => failedSessionId ? void loadSession(failedSessionId) : setLoadEpoch((value) => value + 1)} className="underline">Retry</button>}<button type="button" onClick={() => { setError(''); setFailedSessionId(null); }} aria-label="Dismiss error" className="font-bold">×</button></span></div>}
    {linkNotice && <div role="status" className="mb-4 flex items-start justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900"><span>{linkNotice}</span><button type="button" onClick={() => setLinkNotice('')} aria-label="Dismiss notice" className="font-bold">×</button></div>}
    {notice && <p role="status" className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-800">{notice}</p>}

    <div className="grid gap-4 lg:grid-cols-[250px_minmax(0,1fr)]">
      <aside className="self-start overflow-hidden rounded-xl border border-coach-border bg-coach-card lg:sticky lg:top-4">
        <div className="border-b border-coach-border px-4 py-3"><h2 className="text-sm font-bold text-coach-ink">Session history</h2><p className="text-xs text-coach-muted">{sessions.length} {sessions.length === 1 ? 'session' : 'sessions'}</p></div>
        <div className="max-h-[72vh] overflow-y-auto p-2">
          {sessions.map((item) => <button key={item.id} type="button" disabled={busy || publicationBusy || metadataBusy || loading || intakeBusy} onClick={() => void selectSession(item.id)} aria-current={session?.id === item.id && !openAgenda ? 'true' : undefined} className={`mb-1 w-full rounded-lg px-3 py-2.5 text-left transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:cursor-not-allowed disabled:opacity-60 ${session?.id === item.id && !openAgenda ? 'bg-coach-accent-soft ring-1 ring-coach-accent/30' : 'hover:bg-coach-surface'}`}>
            <span className="block text-sm font-semibold text-coach-ink">{item.title}</span><span className="mt-0.5 block text-xs text-coach-muted">{formatDate(item.date)}</span>
          </button>)}
          {!loading && sessions.length === 0 && <p className="px-3 py-8 text-center text-sm text-coach-muted">No sessions yet.</p>}
          {agendaOnly.length > 0 && <div className="mt-2 border-t border-coach-border pt-2">
            <p className="px-3 pb-1 text-[11px] font-bold uppercase tracking-wide text-coach-muted">Agenda only, no recording</p>
            {agendaOnly.map((agenda) => <button key={agenda.agendaId} type="button" disabled={busy || publicationBusy || metadataBusy || loading || intakeBusy} onClick={() => selectAgenda(agenda)} aria-current={openAgenda?.agendaId === agenda.agendaId ? 'true' : undefined} className={`mb-1 w-full rounded-lg px-3 py-2.5 text-left transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:cursor-not-allowed disabled:opacity-60 ${openAgenda?.agendaId === agenda.agendaId ? 'bg-coach-accent-soft ring-1 ring-coach-accent/30' : 'hover:bg-coach-surface'}`}>
              <span className="block text-sm font-semibold text-coach-ink">Closeout</span><span className="mt-0.5 block text-xs text-coach-muted">{formatDate(agenda.scheduledDate)}{agenda.items.length > 0 && ` · ${agenda.items.filter((item) => item.checked).length} of ${agenda.items.length} ticked`}</span>
            </button>)}
          </div>}
        </div>
      </aside>

      <main className="min-w-0">
        {openAgenda && <SessionCloseoutPanel key={`${clientEmail}\n${openAgenda.agendaId}`} email={clientEmail} clientName={clientName} target={{ agendaId: openAgenda.agendaId }} active={active} refresh={String(agendaSaves)} />}
        {!openAgenda && <>
        {loading && !session && <div className="rounded-xl border border-coach-border bg-coach-card p-10 text-center text-sm text-coach-muted">Loading sessions…</div>}
        {!loading && !session && <div className="rounded-xl border border-dashed border-coach-border bg-coach-card p-10 text-center"><h2 className="font-bold text-coach-ink">Create the first session</h2><p className="mt-1 text-sm text-coach-muted">Start a private review record for {clientName}.</p></div>}
        {session && draft && <fieldset disabled={busy || publicationBusy || loading || intakeBusy} className="contents">
          <section className="rounded-xl border border-coach-border bg-coach-card">
            <div className="flex flex-wrap items-start justify-between gap-4 border-b border-coach-border p-4">
              <div className="grid flex-1 gap-3 sm:grid-cols-[180px_minmax(260px,1fr)]">
                <label className="text-xs font-bold uppercase tracking-wide text-coach-muted">Date<input type="date" value={draft.date} onChange={(event) => patchDraft({ date: event.target.value })} className={fieldClass} /></label>
                <label className="text-xs font-bold uppercase tracking-wide text-coach-muted">Session title<input value={draft.title} onChange={(event) => patchDraft({ title: event.target.value })} className={fieldClass} /></label>
              </div>
              <div className="flex items-center gap-2 pt-5"><span className={`text-xs font-semibold ${dirty ? 'text-amber-700' : 'text-coach-muted'}`}>{dirty ? 'Unsaved changes' : 'Saved'}</span>{canDelete && <button type="button" disabled={busy || metadataBusy} onClick={() => void deleteDraft()} className={dangerButtonClass}>Delete draft</button>}<button type="button" disabled={!dirty || busy || metadataBusy} onClick={() => void save()} className={primaryButtonClass}>{busy ? 'Working…' : 'Save'}</button></div>
            </div>
            <nav aria-label="Session review sections" className="flex overflow-x-auto px-2 pt-2">
              {([['notes', 'Coaching notes'], ['recap', 'Client recap'], ['transcript', 'Transcript lookup'], ['closeout', closeoutWaiting ? `Closeout · ${closeoutWaiting}` : 'Closeout']] as Array<[Tab, string]>).map(([id, label]) => <button key={id} type="button" onClick={() => setTab(id)} className={`whitespace-nowrap border-b-2 px-4 py-3 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus ${tab === id ? 'border-coach-accent text-coach-accent' : 'border-transparent text-coach-muted hover:text-coach-ink'}`}>{label}</button>)}
            </nav>
          </section>

          {tab === 'notes' && <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
            <section className="space-y-4">
              {noteFields.map((field) => <label key={field.key} className={`block rounded-xl border p-4 ${field.private ? 'border-violet-200 bg-violet-50/40' : 'border-coach-border bg-coach-card'}`}>
                <span className="flex items-center gap-2 text-sm font-bold text-coach-ink">{field.label}{field.private && <span className="rounded-full bg-violet-100 px-2 py-0.5 text-[11px] text-violet-800">Private</span>}</span><span className="mt-1 block text-xs leading-5 text-coach-muted">{field.help}</span>
                <MarkdownEditor value={draft.notes[field.key]} onChange={(value) => patchDraft({ notes: { ...draft.notes, [field.key]: value } })} ariaLabel={field.label} placeholder="Write notes here…" />
                {(!draft.notes[field.key].trim() || /\bnot recorded\b/i.test(draft.notes[field.key])) && <span className="mt-2 block text-xs font-medium text-amber-700">Take a look at this section before finishing the review.</span>}
              </label>)}
            </section>
            <div className="space-y-4">
              <SessionLiveCapture email={clientEmail} session={session} active={active} agendaSaves={agendaSaves} />
              <PrivateDictation session={session} draft={draft} busy={busy} uploadKey={uploadKey} recordingEnabled={recordingEnabled} onDraft={patchDraft} onAttach={attachDictation} />
            </div>
          </div>}

          {tab === 'recap' && <div className="mt-4 grid gap-4 xl:grid-cols-2">
            <section className="space-y-4 rounded-xl border border-coach-border bg-coach-card p-4"><div><h2 className="font-bold text-coach-ink">Edit client recap</h2><p className="mt-1 text-sm text-coach-muted">Client-facing language only. Private interpretation and dictation stay out.</p></div>
              {recordingEnabled && <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-coach-accent/25 bg-coach-accent-soft/50 p-3"><div><p className="text-sm font-bold text-coach-ink">Overview</p><p className="mt-0.5 text-xs text-coach-muted">Suggest an opening line from the saved recap, then review, edit, and save it.</p></div><button type="button" disabled={dirty || busy || publicationBusy || metadataBusy || !recapBodyAvailable} onClick={() => void generateRecapMetadata()} className={buttonClass}>{metadataBusy ? 'Generating…' : metadataMissing ? 'Generate overview' : 'Regenerate overview'}</button></div>}
              {recordingEnabled && !recapBodyAvailable && <p className="text-xs font-medium text-amber-700">Add and save recap content before generating an overview.</p>}
              {metadataError && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">{metadataError}</p>}
              {metadataNotice && <p role="status" className="rounded-lg border border-coach-accent/30 bg-coach-accent-soft p-3 text-xs text-coach-accent">{metadataNotice}</p>}
              <label className="block text-sm font-bold text-coach-ink">Overview<span className="mt-0.5 block text-xs font-normal leading-5 text-coach-muted">One or two warm sentences, written to the client, that open this recap on their dashboard.</span><textarea aria-label="Overview" rows={3} maxLength={500} value={draft.recap.overview} onChange={(event) => patchDraft({ recap: { ...draft.recap, overview: event.target.value } })} className={fieldClass} /><span className="mt-1 block text-right text-xs font-normal text-coach-faint">{draft.recap.overview.length}/500</span></label>
              {recapFields.map((field) => <label key={field.key} className="block text-sm font-bold text-coach-ink">{field.label}<span className="mt-0.5 block text-xs font-normal leading-5 text-coach-muted">{field.help}</span><MarkdownEditor value={draft.recap[field.key]} onChange={(value) => patchDraft({ recap: { ...draft.recap, [field.key]: value } })} ariaLabel={field.label} />{!draft.recap[field.key].trim() ? <span className="mt-2 block text-xs font-medium text-amber-700">This section is empty and will be left out of the client recap.</span> : /\bnot recorded\b/i.test(draft.recap[field.key]) && <span className="mt-2 block text-xs font-medium text-amber-700">This section will read as incomplete in the client recap.</span>}</label>)}
            </section>
            <section className="self-start rounded-xl border border-coach-border bg-coach-surface p-4 xl:sticky xl:top-4"><div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="font-bold text-coach-ink">Client preview</h2><p className="text-xs text-coach-muted">Saved draft preview · private fields excluded</p></div><div className="flex flex-wrap gap-2"><ApprovalBadge approvedRevision={session.approvals.recap} /><PublicationBadge publication={publication} revision={session.revision} publishing={publicationBusy} /></div></div>
              <div className="mt-4 rounded-lg border border-coach-border bg-coach-card p-5"><p className="text-sm font-semibold text-coach-muted">{formatDate(session.date)}</p><p className="mt-3 whitespace-pre-wrap text-sm leading-6 text-coach-ink">{session.recap.overview || 'No overview written yet.'}</p>{recapFields.filter((field) => session.recap[field.key].trim()).map((field) => <div key={field.key} className="mt-5"><h4 className="text-sm font-bold text-coach-ink">{field.label}</h4><MarkdownText text={session.recap[field.key]} /></div>)}</div>
              {dirty && <p className="mt-3 text-xs font-medium text-amber-700">Save to refresh the client preview.</p>}
              <div className="mt-4 grid gap-2 sm:grid-cols-2"><button type="button" disabled={busy || metadataBusy || dirty || session.approvals.recap === session.revision} onClick={() => void approve('recap')} className={primaryButtonClass}>Approve saved recap</button><button type="button" disabled={busy || metadataBusy || dirty || publicationBusy || publicationLoading || !session.recap.overview.trim() || session.approvals.recap !== session.revision || publication?.state === 'publishing' || publication?.state === 'unknown' || (publication?.state === 'published' && publication.lastPublishedRevision === session.revision)} onClick={() => void publish('publish')} className={primaryButtonClass}>{publicationBusy ? 'Working…' : publication?.state === 'failed' ? 'Retry publication' : 'Publish to client'}</button></div>
              {!session.recap.overview.trim() && <p className="mt-2 text-center text-xs font-medium text-amber-700">Save an overview before publishing this recap.</p>}
              <button type="button" disabled={publicationLoading || publicationBusy} onClick={() => void refreshPublication()} className="mt-3 w-full text-xs font-semibold text-coach-muted underline hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Refresh publication status</button>
              {publicationLoading && <p role="status" className="mt-3 text-center text-xs text-coach-muted">Checking publication status…</p>}
              {publicationError && <div role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800"><p>{publicationError}</p><button type="button" disabled={publicationLoading || publicationBusy} onClick={() => void refreshPublication()} className="mt-2 font-bold underline">Refresh publication status</button></div>}
              {publication?.error && !publicationError && publication.state !== 'unknown' && <p role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">{publication.error}</p>}
              {(publication?.state === 'unknown' || publication?.state === 'publishing') && <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900"><p>{publication.state === 'publishing' ? 'Delivery is still awaiting confirmation.' : 'Coach OS could not confirm whether this recap reached the client.'} This checks for confirmation and retries the same approved recap if needed, without creating a duplicate. Confirm this delivery before publishing newer edits.</p><button type="button" disabled={publicationBusy || metadataBusy} onClick={() => void publish('reconcile')} className={`${buttonClass} mt-2`}>Check and retry publication</button></div>}
              {publication?.lastPublishedRevision != null && publication.lastPublishedRevision !== session.revision && <p className="mt-3 text-xs text-coach-muted">Version {publication.lastPublishedRevision} remains published. This saved version is not yet published.</p>}
              {publication?.publishedAt && publication.lastPublishedRevision === session.revision && <p className="mt-3 text-center text-xs text-coach-muted">Published {new Date(publication.publishedAt).toLocaleString()}</p>}
            </section>
          </div>}

          {tab === 'transcript' && <section className="mt-4 rounded-xl border border-coach-border bg-coach-card p-4">
            <div className="flex flex-wrap items-start justify-between gap-4"><div><h2 className="font-bold text-coach-ink">Transcript lookup</h2><p className="mt-1 text-sm text-coach-muted">Search the private transcript when you need to revisit a detail or correct a passage.</p></div><div className="flex flex-wrap gap-2">{(session.audio.session || session.audio.dictation || session.segments.length > 0) && <button type="button" disabled={dirty || metadataBusy} onClick={() => void deleteRecording()} className={dangerButtonClass}>Delete recording and transcript</button>}<button type="button" onClick={exportTranscript} className={buttonClass}>Download JSON</button></div></div>
            {session.audio.session && <div className="sticky top-14 z-10 my-4 rounded-lg bg-coach-card py-2 shadow-sm"><audio ref={audioRef} controls preload="metadata" className="w-full" src={`/api/session-audio?email=${encodeURIComponent(clientEmail)}&id=${encodeURIComponent(session.id)}&kind=session&revision=${session.revision}`} /></div>}
            {!session.audio.session && <p className="mt-4 rounded-lg border border-dashed border-coach-border bg-coach-surface px-4 py-3 text-sm text-coach-muted">No session recording attached.</p>}
            <div className="mt-4"><label className="block text-sm font-semibold text-coach-ink">Search transcript<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} className={fieldClass} placeholder="Search for a word, phrase, or speaker…" /></label>{search.trim() && <p className="mt-2 text-xs text-coach-muted">{filteredSegments.length} matching {filteredSegments.length === 1 ? 'passage' : 'passages'}</p>}</div>
            <div className="mt-4 space-y-2">{visibleSegments.map((segment) => {
              const index = draft.segments.findIndex((item) => item.id === segment.id);
              const correcting = correctingSegmentId === segment.id;
              return <article key={segment.id} className="rounded-lg border border-coach-border bg-coach-surface/60 p-3">
                <div className="flex items-start gap-3"><button type="button" disabled={!session.audio.session} onClick={() => seek(segment.start)} className="shrink-0 rounded-md border border-coach-border bg-coach-card px-2 py-1.5 text-xs font-bold tabular-nums text-coach-accent transition-colors hover:bg-coach-accent-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:text-coach-faint">▶ {formatTime(segment.start)}</button><div className="min-w-0 flex-1"><p className="text-xs font-bold text-coach-muted">{segment.speaker || 'Unknown speaker'}</p><p className="mt-1 text-sm leading-6 text-coach-ink">{segment.text}</p></div><button type="button" onClick={() => setCorrectingSegmentId(correcting ? null : segment.id)} className={buttonClass}>{correcting ? 'Close' : 'Correct'}</button></div>
                {correcting && <div className="mt-3 grid gap-3 border-t border-coach-border pt-3 md:grid-cols-[180px_minmax(0,1fr)]"><label className="text-xs font-bold text-coach-muted">Speaker<input aria-label={`Speaker at ${formatTime(segment.start)}`} value={segment.speaker} onChange={(event) => { const segments = [...draft.segments]; segments[index] = { ...segment, speaker: event.target.value }; patchDraft({ segments }); }} className={`${fieldClass} mt-1`} /></label><label className="text-xs font-bold text-coach-muted">Corrected passage<textarea aria-label={`Transcript at ${formatTime(segment.start)}`} rows={3} value={segment.text} onChange={(event) => { const segments = [...draft.segments]; segments[index] = { ...segment, text: event.target.value }; patchDraft({ segments }); }} className={`${fieldClass} mt-1`} /></label></div>}
              </article>;
            })}</div>
            {!search.trim() && <p className="py-10 text-center text-sm text-coach-muted">Enter a word or phrase to look through the transcript.</p>}
            {search.trim() && visibleSegments.length === 0 && <p className="py-10 text-center text-sm text-coach-muted">No transcript passages match.</p>}
            {pageCount > 1 && <div className="mt-4 flex items-center justify-between border-t border-coach-border pt-4"><button type="button" disabled={page === 0} onClick={() => setPage((value) => value - 1)} className={buttonClass}>← Previous</button><span className="text-xs font-semibold text-coach-muted">Page {page + 1} of {pageCount}</span><button type="button" disabled={page >= pageCount - 1} onClick={() => setPage((value) => value + 1)} className={buttonClass}>Next →</button></div>}
            <p className="mt-4 text-center text-xs text-coach-muted">Transcript stays private.</p>
          </section>}

          {tab === 'closeout' && <SessionCloseoutPanel key={`${clientEmail}\n${session.id}`} email={clientEmail} clientName={clientName} target={{ sessionId: session.id, date: session.date }} active={active} refresh={`${session.revision}:${session.date}:${agendaSaves}`} onWaiting={setCloseoutWaiting} onLinked={() => setAgendaLinks((count) => count + 1)} />}

        </fieldset>}
        </>}
      </main>
    </div>
  </div>;
}

const dictationStatusLabel: Record<SessionDictation['status'], string> = { needed: 'Optional', attached: 'Attached', reviewed: 'Reviewed', not_captured: 'Not captured' };

function PrivateDictation({ session, draft, busy, uploadKey, recordingEnabled, onDraft, onAttach }: { session: SessionReview; draft: SessionDraft; busy: boolean; uploadKey: number; recordingEnabled: boolean; onDraft: (update: Partial<SessionDraft>) => void; onAttach: (file: File) => void }) {
  const status = draft.dictation.status;
  const setStatus = (next: SessionDictation['status']) => onDraft({ dictation: { ...draft.dictation, status: next, reason: next === 'not_captured' ? draft.dictation.reason : '' } });
  return <aside className="self-start rounded-xl border-2 border-violet-200 bg-violet-50/50 p-4 xl:sticky xl:top-4">
    <div className="flex items-start justify-between gap-3"><div><h2 className="font-bold text-violet-950">Private coach note</h2><p className="mt-1 text-xs leading-5 text-violet-800">Optional. Never included in the client recap or transcript, and not needed to approve or publish.</p>{recordingEnabled && <p className="mt-2 text-xs leading-5 text-violet-800">To transcribe a voice note, use Upload recording above and choose Private dictation.</p>}</div><span className="rounded-full bg-coach-card px-2 py-1 text-xs font-semibold text-violet-800">{dictationStatusLabel[status]}</span></div>
    {session.audio.dictation && <audio controls preload="metadata" className="mt-4 w-full" src={`/api/session-audio?email=${encodeURIComponent(session.clientEmail)}&id=${encodeURIComponent(session.id)}&kind=dictation&revision=${session.revision}`} />}
    {recordingEnabled && <label className="mt-4 block text-sm font-bold text-coach-ink">Attach audio without transcription<input key={uploadKey} disabled={busy} type="file" accept="audio/*,video/*" onChange={(event) => { const file = event.target.files?.[0]; if (file) void onAttach(file); }} className="mt-2 block w-full text-xs text-coach-muted file:mr-3 file:rounded-md file:border-0 file:bg-violet-100 file:px-3 file:py-2 file:font-semibold file:text-violet-900 hover:file:bg-violet-200" /></label>}
    <label className="mt-4 block text-sm font-bold text-coach-ink">Private typed note<MarkdownEditor rows={7} value={draft.dictation.note} onChange={(value) => onDraft({ dictation: { ...draft.dictation, note: value } })} ariaLabel="Private typed note" placeholder="Observations, interpretation, uncertainty, follow-up, and private-only details…" /></label>
    {status === 'attached' && <p className="mt-3 rounded-lg border border-violet-200 bg-coach-card px-3 py-2 text-xs leading-5 text-violet-800">Dictation is attached. Mark it reviewed once you have listened to it; approval does not wait for this.</p>}
    {status === 'reviewed' && !session.audio.dictation && !draft.dictation.note.trim() && <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium leading-5 text-amber-800">Add a typed note or attach dictation before marking this reviewed.</p>}
    <fieldset className="mt-4"><legend className="text-sm font-bold text-coach-ink">Note status</legend><div className="mt-2 grid gap-2">
      <label className="flex items-center gap-2 rounded-lg border border-violet-200 bg-coach-card px-3 py-2 text-sm text-coach-ink"><input type="radio" className="accent-coach-accent" name="dictation-status" checked={status === 'needed' || status === 'attached'} onChange={() => setStatus(session.audio.dictation ? 'attached' : 'needed')} /> Not reviewed yet</label>
      <label className="flex items-center gap-2 rounded-lg border border-violet-200 bg-coach-card px-3 py-2 text-sm text-coach-ink"><input type="radio" className="accent-coach-accent" name="dictation-status" checked={status === 'reviewed'} onChange={() => setStatus('reviewed')} /> Reviewed {session.audio.dictation ? 'dictation' : 'typed note'}</label>
      <label className="flex items-center gap-2 rounded-lg border border-violet-200 bg-coach-card px-3 py-2 text-sm text-coach-ink"><input type="radio" className="accent-coach-accent" name="dictation-status" checked={status === 'not_captured'} onChange={() => setStatus('not_captured')} /> Dictation not captured</label>
    </div></fieldset>
    {status === 'not_captured' && <label className="mt-3 block text-sm font-bold text-coach-ink">Reason <span className="text-red-700">required for this status</span><textarea rows={3} value={draft.dictation.reason} onChange={(event) => onDraft({ dictation: { ...draft.dictation, reason: event.target.value } })} className={fieldClass} placeholder="Why the private dictation was not captured…" /></label>}
  </aside>;
}
