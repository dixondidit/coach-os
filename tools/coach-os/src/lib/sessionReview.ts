export type SessionNotes = {
  subjective: string;
  objective: string;
  assessment: string;
  plan: string;
};

export type SessionRecap = {
  overview: string;
  topics: string[];
  takeaways: string;
  feedback: string;
  nextSteps: string;
};

export type SessionSegment = {
  id: string;
  start: number;
  end: number;
  speaker: string;
  text: string;
  reviewed: boolean;
};

export type SessionDictation = {
  status: 'needed' | 'attached' | 'reviewed' | 'not_captured';
  note: string;
  reason: string;
};

export interface SessionReview {
  id: string;
  clientEmail: string;
  date: string;
  title: string;
  revision: number;
  notes: SessionNotes;
  recap: SessionRecap;
  segments: SessionSegment[];
  checklist: Record<string, boolean>;
  dictation: SessionDictation;
  audio: { session: boolean; dictation: boolean };
  approvals: { recap: number | null; transcript: number | null };
  createdAt: number;
  updatedAt: number;
}

export type SessionDraft = Pick<SessionReview, 'date' | 'title' | 'notes' | 'recap' | 'segments' | 'checklist' | 'dictation'>;

export const SESSION_CHECKLIST: ReadonlyArray<{ id: string; section: string; label: string }> = [
  { id: 'consent', section: 'Before starting', label: 'Confirm recording consent' },
  { id: 'audio_check', section: 'Before starting', label: 'Check that both voices are clear' },
  { id: 'identify_session', section: 'Before starting', label: 'Identify the client and date' },
  { id: 'changes', section: 'Opening check-in', label: 'Ask what changed since last time' },
  { id: 'feeling', section: 'Opening check-in', label: 'Ask how the client feels today' },
  { id: 'practice', section: 'Opening check-in', label: 'Review practice and difficulties' },
  { id: 'focus', section: 'Opening check-in', label: 'Confirm today\'s focus' },
  { id: 'exercise_details', section: 'During the work', label: 'Name exercises, sides, setup, and modifications' },
  { id: 'dosage', section: 'During the work', label: 'State relevant load, reps, sets, or duration' },
  { id: 'response', section: 'During the work', label: 'Ask about response to meaningful adjustments' },
  { id: 'observations', section: 'During the work', label: 'State observations that audio may miss' },
  { id: 'cues', section: 'During the work', label: 'Identify useful cues and uncertainty' },
  { id: 'takeaways', section: 'Close with the client', label: 'Summarize the main takeaways' },
  { id: 'questions', section: 'Close with the client', label: 'Ask what felt different and what remains unclear' },
  { id: 'agreed_work', section: 'Close with the client', label: 'Confirm agreed practice and dosage' },
  { id: 'stopping_guidance', section: 'Close with the client', label: 'Confirm modifications or stopping guidance' },
  { id: 'coach_followup', section: 'Close with the client', label: 'State coach follow-ups and promised timing' },
  { id: 'next_session', section: 'Close with the client', label: 'Confirm next-session focus or timing' },
  { id: 'dictation_resolution', section: 'Immediately after', label: 'Review any private coach note you recorded (optional)' },
  { id: 'client_preview', section: 'Review before sharing', label: 'Review the exact client-facing preview' },
  { id: 'approval', section: 'Review before sharing', label: 'Approve recap and transcript independently' },
] as const;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CHECKLIST_IDS = new Set(SESSION_CHECKLIST.map((item) => item.id));

export class SessionValidationError extends Error {
  status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'SessionValidationError';
  }
}

export class SessionNotFoundError extends Error { status = 404; }
export class SessionConflictError extends Error { status = 409; }

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new SessionValidationError(`${name} must be an object`);
  return value as Record<string, unknown>;
}

function string(value: unknown, name: string, max: number, required = false): string {
  if (typeof value !== 'string') throw new SessionValidationError(`${name} must be a string`);
  const result = value.trim();
  if (required && !result) throw new SessionValidationError(`${name} is required`);
  if (result.length > max) throw new SessionValidationError(`${name} is too long`);
  return result;
}

export function validateClientEmail(value: unknown): string {
  const email = string(value, 'email', 320, true).toLowerCase();
  if (!EMAIL_RE.test(email)) throw new SessionValidationError('email is invalid');
  return email;
}

export function validateSessionId(value: unknown): string {
  const id = string(value, 'id', 100, true);
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new SessionValidationError('id is invalid');
  return id;
}

export function validateRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new SessionValidationError('revision must be a positive integer');
  return value as number;
}

export function validateDate(value: unknown): string {
  const date = string(value, 'date', 10, true);
  if (!DATE_RE.test(date)) throw new SessionValidationError('date must be YYYY-MM-DD');
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new SessionValidationError('date must be a real calendar date');
  return date;
}

export function emptySessionDraft(date: string, title: string): SessionDraft {
  return {
    date,
    title,
    notes: { subjective: '', objective: '', assessment: '', plan: '' },
    recap: { overview: '', topics: [], takeaways: '', feedback: '', nextSteps: '' },
    segments: [],
    checklist: Object.fromEntries(SESSION_CHECKLIST.map(({ id }) => [id, false])),
    dictation: { status: 'needed', note: '', reason: '' },
  };
}

export function validateSessionDraft(value: unknown): SessionDraft {
  const draft = object(value, 'draft');
  const notes = object(draft.notes, 'notes');
  const recap = object(draft.recap, 'recap');
  const dictation = object(draft.dictation, 'dictation');
  if (!Array.isArray(draft.segments) || draft.segments.length > 5_000) throw new SessionValidationError('segments must be an array of at most 5000 items');
  const seen = new Set<string>();
  const segments = draft.segments.map((raw, index) => {
    const segment = object(raw, `segments[${index}]`);
    const id = validateSessionId(segment.id);
    if (seen.has(id)) throw new SessionValidationError('segment ids must be unique');
    seen.add(id);
    if (typeof segment.start !== 'number' || !Number.isFinite(segment.start) || segment.start < 0 || typeof segment.end !== 'number' || !Number.isFinite(segment.end) || segment.end < segment.start) {
      throw new SessionValidationError(`segments[${index}] has invalid timestamps`);
    }
    if (typeof segment.reviewed !== 'boolean') throw new SessionValidationError(`segments[${index}].reviewed must be boolean`);
    return { id, start: segment.start, end: segment.end, speaker: string(segment.speaker, 'speaker', 100), text: string(segment.text, 'text', 20_000), reviewed: segment.reviewed };
  });
  const checklistObject = object(draft.checklist, 'checklist');
  const checklist: Record<string, boolean> = {};
  for (const id of CHECKLIST_IDS) {
    const checked = checklistObject[id];
    if (typeof checked !== 'boolean') throw new SessionValidationError(`checklist.${id} must be boolean`);
    checklist[id] = checked;
  }
  if (Object.keys(checklistObject).some((id) => !CHECKLIST_IDS.has(id))) throw new SessionValidationError('checklist contains an unknown item');
  const status = dictation.status;
  if (status !== 'needed' && status !== 'attached' && status !== 'reviewed' && status !== 'not_captured') throw new SessionValidationError('dictation.status is invalid');
  const reason = string(dictation.reason, 'dictation.reason', 4_000);
  if (status === 'not_captured' && !reason) throw new SessionValidationError('dictation.reason is required when not captured');
  return {
    date: validateDate(draft.date),
    title: string(draft.title, 'title', 200, true),
    notes: {
      subjective: string(notes.subjective, 'notes.subjective', 100_000),
      objective: string(notes.objective, 'notes.objective', 100_000),
      assessment: string(notes.assessment, 'notes.assessment', 100_000),
      plan: string(notes.plan, 'notes.plan', 100_000),
    },
    recap: {
      overview: string(recap.overview ?? '', 'recap.overview', 500),
      topics: validateTopics(recap.topics ?? []),
      takeaways: string(recap.takeaways, 'recap.takeaways', 30_000),
      feedback: string(recap.feedback, 'recap.feedback', 30_000),
      nextSteps: string(recap.nextSteps, 'recap.nextSteps', 30_000),
    },
    segments,
    checklist,
    dictation: { status, note: string(dictation.note, 'dictation.note', 100_000), reason },
  };
}

export type ClientSessionPreview = Pick<SessionReview, 'id' | 'clientEmail' | 'date' | 'title' | 'updatedAt'> & {
  recap: SessionRecap | null;
  transcript: Array<Pick<SessionSegment, 'id' | 'start' | 'end' | 'speaker' | 'text'>> | null;
  approvals: SessionReview['approvals'];
};

export type SessionSummary = Pick<SessionReview, 'id' | 'clientEmail' | 'date' | 'title' | 'revision' | 'audio' | 'approvals' | 'updatedAt'> & {
  publicationState?: SessionPublicationStatus['state'];
  processingState?: string;
  dictation: Pick<SessionDictation, 'status'>;
  /** True for an unpublished draft that no recording job or upload can still write to. */
  deletable: boolean;
};

function validateTopics(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 12) throw new SessionValidationError('topics must contain at most 12 items');
  return value.map((item) => string(item, 'topic', 60, true));
}

export type SessionPublicationStatus = {
  state: 'unpublished' | 'publishing' | 'published' | 'failed' | 'unknown';
  revision: number;
  publicationId: string | null;
  lastPublishedRevision: number | null;
  publishedAt: number | null;
  error: string | null;
  pendingRevision: number | null;
};
