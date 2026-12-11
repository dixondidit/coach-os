import type { FeedbackRecord } from './types';

/** The client's messages about the active day, collapsed behind a count. */
export default function DayFeedback({ feedback, expanded, onToggle }: {
    feedback: FeedbackRecord[] | undefined;
    expanded: boolean;
    onToggle: () => void;
}) {
    if (!feedback?.length) return null;
    return (
        <div className="mb-6">
            <button
                onClick={onToggle}
                className="flex items-center gap-2 text-xs font-bold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5 hover:bg-amber-100 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
            >
                <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0"></span>
                {feedback.length === 1 ? '1 client message' : `${feedback.length} client messages`}
                <span className="ml-1 text-amber-600">{expanded ? '▲' : '▼'}</span>
            </button>
            {expanded && (
                <div className="mt-2 space-y-2">
                    {feedback.map(fb => (
                        <div key={fb.id} className="bg-amber-50 border border-amber-200/80 rounded-xl p-3">
                            {fb.exerciseName && (
                                <p className="text-[10px] font-bold text-amber-800 uppercase tracking-wider mb-1">{fb.exerciseName}</p>
                            )}
                            <p className="text-sm text-coach-ink leading-relaxed">{fb.message}</p>
                            {fb.createdAt && (
                                <p className="text-[10px] text-coach-muted mt-1.5">
                                    {new Date(fb.createdAt * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                                </p>
                            )}
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}
