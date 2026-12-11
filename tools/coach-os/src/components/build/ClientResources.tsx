import { useState } from 'react';
import { FileText, Plus, Save, Search, StickyNote, Trash2, Video, X } from 'lucide-react';
import { groupClientResources } from '../../../../../src/lib/clientResourceGroups';
import CoachDialog from '../CoachDialog';
import type { Resource } from './types';

// The route saves locally even when production fails; tell the coach when production did not change.
const warnUnlessInProduction = (productionSync?: { status: string; message: string }) => {
    if (productionSync && productionSync.status !== 'synced') alert(productionSync.message);
};

/**
 * The client's resources and the add/edit dialog's state. Build's Client
 * Resources tab reads `resources`; `ResourceDialog` edits `editing`. The list
 * lives in Build, not the tab, so it survives switching tabs.
 */
export function useClientResources(clientEmail: string, initialResources: Resource[]) {
    const [resources, setResources] = useState<Resource[]>(initialResources);
    const [isDialogOpen, setIsDialogOpen] = useState(false);
    const [editing, setEditing] = useState<Partial<Resource>>({});

    const openNew = () => {
        setEditing({ type: 'link', title: '', url: '', description: '' });
        setIsDialogOpen(true);
    };
    const openEdit = (resource: Resource) => {
        setEditing(resource);
        setIsDialogOpen(true);
    };
    const closeDialog = () => setIsDialogOpen(false);

    const save = async () => {
        if (!editing.title || !editing.url) return;

        try {
            const res = await fetch('/api/client-resources', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: editing.id,
                    email: clientEmail,
                    title: editing.title,
                    type: editing.type || 'link',
                    url: editing.url,
                    description: editing.description
                })
            });
            const saved = await res.json();
            if (res.ok) {
                const { productionSync, ...resource } = saved;
                if (editing.id) {
                    setResources(prev => prev.map(r => r.id === resource.id ? resource : r));
                } else {
                    setResources(prev => [resource, ...prev]);
                }
                setIsDialogOpen(false);
                setEditing({});
                warnUnlessInProduction(productionSync);
            } else {
                alert(saved.error || 'Could not save the resource.');
            }
        } catch (e) {
            console.error(e);
        }
    };

    const remove = async (id: number) => {
        if (!confirm("Are you sure you want to delete this resource?")) return;
        try {
            const res = await fetch('/api/client-resources', {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id })
            });
            const result = await res.json();
            if (res.ok) {
                setResources(prev => prev.filter(r => r.id !== id));
                warnUnlessInProduction(result.productionSync);
            } else {
                alert(result.error || 'Could not delete the resource.');
            }
        } catch (e) {
            console.error(e);
        }
    };

    return { resources, isDialogOpen, editing, setEditing, openNew, openEdit, closeDialog, save, remove };
}

type ClientResourcesState = ReturnType<typeof useClientResources>;

/** Build's Client Resources tab: the resources grouped by kind, with add, edit and delete. */
export function ClientResourcesPanel({ state }: { state: ClientResourcesState }) {
    const { resources, openNew, openEdit, remove } = state;
    return (
        <div className="space-y-6 animate-in fade-in slide-in-from-bottom-2 duration-300">
            <div className="bg-coach-card rounded-xl p-6 border border-coach-border">
                <div className="flex justify-between items-center mb-6">
                    <div className="flex items-center gap-2 text-coach-accent">
                        <FileText size={18} />
                        <h2 className="font-black uppercase tracking-tighter text-sm">Client Resources</h2>
                    </div>
                    <button
                        onClick={openNew}
                        className="bg-coach-accent text-white px-4 py-1.5 rounded-lg text-xs font-bold shadow-sm hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus flex items-center gap-2 transition-colors"
                    >
                        <Plus size={14} />
                        Add Resource
                    </button>
                </div>

                {resources.length === 0 ? (
                    <div className="py-12 text-center text-coach-muted italic text-sm">
                        No resources added for this client yet.
                    </div>
                ) : (
                    <div className="space-y-6">
                        {groupClientResources(resources).map(group => (
                            <section key={group.key} aria-labelledby={`coach-resources-${group.key}`}>
                                <h3 id={`coach-resources-${group.key}`} className="mb-3 text-[11px] font-black uppercase tracking-widest text-coach-muted">{group.heading}</h3>
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                    {group.resources.map(resource => (
                                        <div key={resource.id} className="group p-4 bg-coach-surface rounded-xl border border-coach-border hover:border-coach-accent/40 transition-all">
                                            <div className="flex justify-between items-start mb-2">
                                                <div className="flex items-center gap-2">
                                                    {resource.type === 'video' && <Video size={16} className="text-red-500" />}
                                                    {resource.type === 'link' && <FileText size={16} className="text-coach-accent" />}
                                                    {resource.type === 'article' && <StickyNote size={16} className="text-emerald-600" />}
                                                    {resource.type === 'equipment' && <Search size={16} className="text-amber-600" />}
                                                    <span className="font-bold text-coach-ink">{resource.title}</span>
                                                </div>
                                                <div className="flex gap-2 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
                                                    <button onClick={() => openEdit(resource)} className="rounded p-0.5 text-coach-accent hover:text-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"><StickyNote size={14} /></button>
                                                    <button onClick={() => remove(resource.id)} className="rounded p-0.5 text-red-400 hover:text-red-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"><Trash2 size={14} /></button>
                                                </div>
                                            </div>
                                            <p className="text-xs text-coach-muted truncate mb-2">{resource.url}</p>
                                            {resource.description && <p className="text-xs text-coach-muted line-clamp-2 italic">{resource.description}</p>}
                                        </div>
                                    ))}
                                </div>
                            </section>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}

/** The add/edit resource dialog. Render it at Build's root, outside the scrolling canvas. */
export function ResourceDialog({ state }: { state: ClientResourcesState }) {
    const { isDialogOpen, editing, setEditing, closeDialog, save } = state;
    return (
        <CoachDialog
            open={isDialogOpen}
            onClose={closeDialog}
            aria-labelledby="client-resource-dialog-title"
            className="max-w-lg rounded-xl border border-coach-border bg-coach-card shadow-xl backdrop:bg-coach-ink/50"
        >
            <div className="p-6 border-b border-coach-border flex justify-between items-center bg-coach-surface shrink-0">
                <h3 id="client-resource-dialog-title" className="text-xl font-bold text-coach-ink">
                    {editing.id ? 'Edit Resource' : 'Add New Resource'}
                </h3>
                <button type="button" onClick={closeDialog} aria-label="Close" className="rounded p-1 text-coach-faint hover:text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">
                    <X size={20} />
                </button>
            </div>
            <div className="p-6 space-y-4 overflow-y-auto">
                <div className="space-y-1">
                    <label className="text-[10px] font-black uppercase text-coach-muted tracking-widest">Resource Title</label>
                    <input
                        className="w-full p-3 bg-coach-surface border border-coach-border rounded-xl text-sm text-coach-ink outline-none focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20 transition-all"
                        placeholder="e.g. My Favorite Mobility Routine"
                        value={editing.title || ''}
                        onChange={(e) => setEditing({...editing, title: e.target.value})}
                    />
                </div>

                <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-1">
                        <label className="text-[10px] font-black uppercase text-coach-muted tracking-widest">Type</label>
                        <select
                            className="w-full p-3 bg-coach-surface border border-coach-border rounded-xl text-sm text-coach-ink outline-none focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20 transition-all"
                            value={editing.type || 'link'}
                            onChange={(e) => setEditing({...editing, type: e.target.value})}
                        >
                            <option value="link">General Link</option>
                            <option value="video">Video / YouTube</option>
                            <option value="article">Article / Research</option>
                            <option value="equipment">Equipment Recommendation</option>
                        </select>
                    </div>
                    <div className="space-y-1">
                        <label className="text-[10px] font-black uppercase text-coach-muted tracking-widest">URL</label>
                        <input
                            className="w-full p-3 bg-coach-surface border border-coach-border rounded-xl text-sm text-coach-ink outline-none focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20 transition-all"
                            placeholder="https://..."
                            value={editing.url || ''}
                            onChange={(e) => setEditing({...editing, url: e.target.value})}
                        />
                    </div>
                </div>

                <div className="space-y-1">
                    <label className="text-[10px] font-black uppercase text-coach-muted tracking-widest">Description (Optional)</label>
                    <textarea
                        className="w-full h-24 p-4 bg-coach-surface border border-coach-border rounded-xl text-sm text-coach-ink outline-none focus:border-coach-focus focus:ring-2 focus:ring-coach-focus/20 transition-all resize-none"
                        placeholder="Add a brief note about why this is relevant..."
                        value={editing.description || ''}
                        onChange={(e) => setEditing({...editing, description: e.target.value})}
                    />
                </div>

                <div className="flex justify-end gap-3 pt-2">
                    <button
                        type="button"
                        onClick={closeDialog}
                        className="px-4 py-2 text-coach-muted hover:bg-coach-surface hover:text-coach-ink rounded-lg font-bold transition-colors text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                    >
                        Cancel
                    </button>
                    <button
                        type="button"
                        onClick={save}
                        className="px-6 py-2 bg-coach-accent text-white rounded-lg font-bold hover:bg-coach-accent-hover shadow-sm transition-colors flex items-center gap-2 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"
                    >
                        <Save size={16} />
                        Save Resource
                    </button>
                </div>
            </div>
        </CoachDialog>
    );
}
