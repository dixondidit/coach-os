import { useState } from 'react';
import { Download, Trash2 } from 'lucide-react';
import type { ProgramDay } from '../../lib/programGroups';
import { dayFromTemplate, templateFromDay } from '../../lib/planBuilderDraft';
import CoachDialog from '../CoachDialog';

type Template = { id: number; name: string; data: string };

/**
 * Day templates: save the active day's shape, and pick one to stamp onto it.
 * `onApply` receives the stamped day for the active date; `flash` shows a
 * short success line. `TemplateDialog` renders the picker from this state.
 */
export function useWorkoutTemplates({ activeDay, onApply, flash }: {
    activeDay: ProgramDay | undefined;
    onApply: (day: ProgramDay) => void;
    flash: (text: string) => void;
}) {
    const [isOpen, setIsOpen] = useState(false);
    const [templates, setTemplates] = useState<Template[]>([]);
    const [isLoading, setIsLoading] = useState(false);

    const fetchTemplates = async () => {
        setIsLoading(true);
        try {
            const res = await fetch('/api/templates');
            const data = await res.json();
            setTemplates(data);
        } catch (e) {
            console.error(e);
        } finally {
            setIsLoading(false);
        }
    };

    const open = () => { setIsOpen(true); fetchTemplates(); };
    const close = () => setIsOpen(false);

    const save = async () => {
        const name = prompt("Enter a name for this template:");
        if (!name || !activeDay) return;
        try {
            const res = await fetch('/api/templates', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, data: templateFromDay(activeDay) })
            });
            if (res.ok) flash('Template saved!');
        } catch (e) {
            console.error(e);
        }
    };

    const apply = (templateData: string) => {
        if (!activeDay) return;
        try {
            onApply(dayFromTemplate(templateData, activeDay.date));
            setIsOpen(false);
            flash('Template loaded!');
        } catch (e) {
            console.error("Failed to parse template", e);
        }
    };

    const remove = async (id: number) => {
        if (!confirm("Are you sure you want to delete this template?")) return;
        try {
            await fetch('/api/templates', {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id })
            });
            setTemplates(prev => prev.filter(t => t.id !== id));
        } catch (e) {
            console.error(e);
        }
    };

    return { isOpen, templates, isLoading, open, close, save, apply, remove };
}

/** The Load Template picker. Render it at Build's root; it shows only while open. */
export function TemplateDialog({ state }: { state: ReturnType<typeof useWorkoutTemplates> }) {
    const { isOpen, templates, isLoading, close, apply, remove } = state;
    return (
        <CoachDialog
            open={isOpen}
            onClose={close}
            aria-labelledby="workout-templates-dialog-title"
            className="max-w-md max-h-[80vh] rounded-xl border border-coach-border bg-coach-card shadow-xl backdrop:bg-coach-ink/50"
        >
            <div className="p-6 border-b border-coach-border flex justify-between items-center bg-coach-surface shrink-0">
                <h3 id="workout-templates-dialog-title" className="text-lg font-bold text-coach-ink">Load Template</h3>
                <button type="button" onClick={close} aria-label="Close" className="rounded p-1 text-coach-faint hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">✕</button>
            </div>
            <div className="p-4 overflow-y-auto flex-1 space-y-2">
                {isLoading ? (
                    <p className="text-center text-coach-muted py-8">Loading...</p>
                ) : templates.length === 0 ? (
                    <p className="text-center text-coach-muted py-8 italic">No templates saved yet.</p>
                ) : (
                    templates.map(t => (
                        <div key={t.id} className="flex items-center justify-between p-3 border border-coach-border rounded-xl hover:border-coach-accent/30 hover:bg-coach-accent-soft/50 group transition-all">
                            <span className="font-bold text-coach-ink">{t.name}</span>
                            <div className="flex gap-2">
                                <button
                                    type="button"
                                    onClick={() => apply(t.data)}
                                    className="p-2 bg-coach-card border border-coach-border text-coach-accent rounded-lg hover:bg-coach-accent hover:text-white transition-all shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                                    title="Load"
                                >
                                    <Download size={16} />
                                </button>
                                <button
                                    type="button"
                                    onClick={() => remove(t.id)}
                                    className="p-2 bg-coach-card border border-coach-border text-coach-faint rounded-lg hover:bg-red-50 hover:text-red-500 hover:border-red-200 transition-all opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                                    title="Delete"
                                >
                                    <Trash2 size={16} />
                                </button>
                            </div>
                        </div>
                    ))
                )}
            </div>
        </CoachDialog>
    );
}
