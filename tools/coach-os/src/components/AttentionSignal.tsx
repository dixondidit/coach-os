import { Reply, Video, AlertTriangle, ArchiveX, CalendarClock, CircleAlert, ListChecks, MessageSquare, NotebookPen, PencilLine, UserPlus } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

/**
 * The governed attention vocabulary (ADR 0032, principle 5).
 *
 * A signal has ONE definition and ONE visual identity, reused everywhere it
 * surfaces — a rail card, an Overview tile, the Home cockpit. New signals join
 * this map rather than being coined per surface. This component is the single
 * place that identity lives; every surface renders a signal through it.
 */
export type SignalKind = 'video-review' | 'plan-ending' | 'media-gap' | 'feedback-unread' | 'plan-stale' | 'intake-new' | 'draft-unpublished' | 'reply-draft' | 'session-review' | 'session-failed' | 'video-unarchived' | 'follow-ups';

type SignalDef = {
    label: string;
    Icon: LucideIcon;
    /** Text/icon colour + soft background — the signal's fixed visual identity. */
    tone: string;
};

const SIGNALS: Record<SignalKind, SignalDef> = {
    'video-review': { label: 'video', Icon: Video, tone: 'text-teal-700 bg-teal-50 border-teal-200' },
    'plan-ending': { label: 'plan ending', Icon: CalendarClock, tone: 'text-amber-700 bg-amber-50 border-amber-200' },
    'media-gap': { label: 'media gap', Icon: AlertTriangle, tone: 'text-amber-700 bg-amber-50 border-amber-200' },
    'feedback-unread': { label: 'unread', Icon: MessageSquare, tone: 'text-blue-700 bg-blue-50 border-blue-200' },
    'plan-stale': { label: 'stale', Icon: CalendarClock, tone: 'text-orange-700 bg-orange-50 border-orange-200' },
    'intake-new': { label: 'new intake', Icon: UserPlus, tone: 'text-green-700 bg-green-50 border-green-200' },
    'draft-unpublished': { label: 'draft', Icon: PencilLine, tone: 'text-violet-700 bg-violet-50 border-violet-200' },
    'reply-draft': { label: 'unsent reply', Icon: Reply, tone: 'text-violet-700 bg-violet-50 border-violet-200' },
    'session-review': { label: 'to review', Icon: NotebookPen, tone: 'text-teal-700 bg-teal-50 border-teal-200' },
    'session-failed': { label: 'processing failed', Icon: CircleAlert, tone: 'text-rose-700 bg-rose-50 border-rose-200' },
    'video-unarchived': { label: 'video not archived', Icon: ArchiveX, tone: 'text-red-700 bg-red-50 border-red-200' },
    'follow-ups': { label: 'to triage', Icon: ListChecks, tone: 'text-cyan-700 bg-cyan-50 border-cyan-200' },
};

type Props = {
    kind: SignalKind;
    /** Optional count. Omit for a bare marker; the label carries the meaning. */
    count?: number;
    /** Override the default label (e.g. "3 missing demos") while keeping the identity. */
    label?: string;
};

export default function AttentionSignal({ kind, count, label }: Props) {
    const def = SIGNALS[kind];
    const Icon = def.Icon;
    const text = label ?? (count != null ? `${count} ${def.label}` : def.label);
    return (
        <span
            className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-semibold ${def.tone}`}
            title={kind}
        >
            <Icon size={12} strokeWidth={2.5} className="shrink-0" />
            {text}
        </span>
    );
}
