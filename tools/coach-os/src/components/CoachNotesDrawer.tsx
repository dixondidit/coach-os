import { useEffect, useRef, type KeyboardEvent } from 'react';
import { StickyNote, X } from 'lucide-react';
import { brandingFromDocument } from '../../../../src/lib/coachBranding';

/**
 * Side panel for persistent coach notes shown on the client's workout page (`coachNotes`, #341).
 *
 * The notes rarely change, so they live behind a Build header button instead
 * of a card on every Build view. The panel edits Build's own draft value:
 * closing it keeps the edit, and Save Draft / Publish send it as before.
 */
export default function CoachNotesDrawer({ value, onChange, onClose }: {
    value: string;
    onChange: (value: string) => void;
    onClose: () => void;
}) {
    const { coachName } = brandingFromDocument();
    const notesHeading = `Notes from ${coachName}`;
    const panelRef = useRef<HTMLElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    useEffect(() => {
        const returnFocus = document.activeElement as HTMLElement | null;
        textareaRef.current?.focus();
        return () => { returnFocus?.focus({ preventScroll: true }); };
    }, []);

    const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        if (event.key === 'Escape') { event.preventDefault(); onClose(); return; }
        if (event.key !== 'Tab') return;
        const controls = Array.from(panelRef.current?.querySelectorAll<HTMLElement>('button, textarea') || []);
        const first = controls[0]; const last = controls.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };

    return (
        <>
            <div className="fixed inset-0 z-40 bg-black/20" onClick={onClose} aria-hidden="true" />
            <aside
                ref={panelRef}
                onKeyDown={onKeyDown}
                role="dialog"
                aria-modal="true"
                aria-labelledby="coach-notes-title"
                className="fixed inset-y-0 right-0 z-50 flex w-full flex-col border-l border-coach-border bg-coach-card shadow-xl animate-in slide-in-from-right duration-200 sm:w-[440px]"
            >
                <header className="flex items-center gap-2 border-b border-coach-border p-5">
                    <StickyNote size={16} className="text-coach-accent" />
                    <h2 id="coach-notes-title" className="text-sm font-black uppercase tracking-tighter text-coach-ink">{notesHeading}</h2>
                    <button type="button" onClick={onClose} className="ml-auto rounded-lg p-1.5 text-coach-faint transition-colors hover:bg-coach-surface hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" aria-label="Close notes">
                        <X size={16} />
                    </button>
                </header>
                <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-5">
                    <p className="text-xs text-coach-muted">Program-wide notes behind the Notes button on the client&apos;s workout page. Use a Day note in Build for cues specific to one workout.</p>
                    <textarea
                        ref={textareaRef}
                        aria-label={notesHeading}
                        className="min-h-[16rem] w-full flex-1 rounded-xl border border-coach-border bg-coach-surface p-4 text-sm text-coach-ink outline-none transition-all focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20"
                        placeholder="Add persistent notes for the client here (Markdown supported)..."
                        value={value}
                        onChange={(event) => onChange(event.target.value)}
                    />
                </div>
                <footer className="border-t border-coach-border p-5">
                    <p className="text-[11px] leading-snug text-coach-muted">Closing keeps your edit. Save Draft or Publish to client to send it.</p>
                </footer>
            </aside>
        </>
    );
}
