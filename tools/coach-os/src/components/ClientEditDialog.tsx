import React, { useEffect, useRef, useState } from 'react';
import ClientSettingToggle from './ClientSettingToggle';
import HabitPrompts from './HabitPrompts';
import WorkoutReminders from './WorkoutReminders';
import { Eye, X } from 'lucide-react';
import type { Client, ClientStatus } from '../lib/clientRecord';

type ClientDraft = {
  email: string;
  name: string;
  phone: string;
  joinedOn: string;
  status: ClientStatus;
  displayOrder: number;
  summary: string;
};

const emptyDraft = (): ClientDraft => ({
  email: '',
  name: '',
  phone: '',
  joinedOn: new Date().toISOString().slice(0, 10),
  status: 'active',
  displayOrder: 0,
  summary: '',
});

function toDraft(client: Client): ClientDraft {
  return {
    email: client.email,
    name: client.name,
    phone: client.phone || '',
    joinedOn: client.joinedOn || '',
    status: client.status,
    displayOrder: client.displayOrder || 0,
    summary: client.summary || '',
  };
}

/**
 * The Add/Edit Client dialog. Pass a client to edit it, or null to add one.
 * Save goes through `/api/clients` (POST to add, PUT to edit), which writes
 * production D1 and the local mirror; the setting toggles save on their own.
 * Archive asks for confirmation, then calls DELETE. `onDone` runs after a save
 * or an archive succeeds. Render it only while open: it opens as a native
 * modal, so the page behind it is inert and focus returns to the opener.
 */
export default function ClientEditDialog({ client, intake, onClose, onDone, profileOnly = false }: {
  intake?: { name: string; email: string; goal: string | null };
  profileOnly?: boolean;
  client: Client | null;
  onClose: () => void;
  onDone: (saved?: Client) => void;
}) {
  const editingEmail = client?.email ?? null;
  const [draft, setDraft] = useState<ClientDraft>(() => client ? toDraft(client) : intake ? { ...emptyDraft(), name: intake.name, email: intake.email, summary: intake.goal || '' } : emptyDraft());
  const [status, setStatus] = useState<'idle' | 'saving'>('idle');
  const [error, setError] = useState('');
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => { dialogRef.current?.showModal(); }, []);

  const close = () => {
    if (status === 'saving') return;
    dialogRef.current?.close();
    onClose();
  };

  const saveClient = async (event: React.FormEvent) => {
    event.preventDefault();
    setStatus('saving');
    setError('');

    try {
      const response = await fetch('/api/clients', {
        method: editingEmail ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not save client.');
      onDone(payload.client);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not save client.');
    } finally {
      setStatus('idle');
    }
  };

  const archiveClient = async () => {
    if (!client) return;
    if (!confirm(`Archive ${client.name}? Their plans and history will be preserved.`)) return;
    setStatus('saving');
    setError('');

    try {
      const response = await fetch('/api/clients', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: client.email }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not archive client.');
      onDone();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not archive client.');
    } finally {
      setStatus('idle');
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="client-edit-dialog-title"
      className="m-auto w-[calc(100%-2rem)] max-w-2xl overflow-hidden rounded-lg bg-coach-card p-0 text-coach-ink shadow-2xl outline-none backdrop:bg-black/50"
      onCancel={(event) => { event.preventDefault(); close(); }}
      onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}
    >
      <div className="max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between border-b border-gray-200 px-6 py-4">
          <div>
            <h2 id="client-edit-dialog-title" className="text-lg font-black text-gray-900">{editingEmail ? 'Edit Client' : 'Add Client'}</h2>
            {editingEmail && <p className="mt-1 text-xs text-gray-400">Email is the account key and cannot be changed here.</p>}
          </div>
          <button onClick={close} className="rounded-lg p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-700" title="Close" aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <form onSubmit={saveClient} className="space-y-5 p-6">
          <div className="grid gap-5 md:grid-cols-2">
            <label className="block">
              <span className="text-xs font-black uppercase tracking-widest text-gray-400">Name</span>
              <input required value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} className="mt-2 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
            </label>
            <label className="block">
              <span className="text-xs font-black uppercase tracking-widest text-gray-400">Email</span>
              <input required type="email" disabled={Boolean(editingEmail)} value={draft.email} onChange={(event) => setDraft({ ...draft, email: event.target.value })} className="mt-2 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm disabled:bg-gray-100 disabled:text-gray-500" />
            </label>
            <label className="block">
              <span className="text-xs font-black uppercase tracking-widest text-gray-400">Phone</span>
              <input value={draft.phone} onChange={(event) => setDraft({ ...draft, phone: event.target.value })} className="mt-2 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
            </label>
            <label className="block">
              <span className="text-xs font-black uppercase tracking-widest text-gray-400">Joined</span>
              <input type="date" value={draft.joinedOn} onChange={(event) => setDraft({ ...draft, joinedOn: event.target.value })} className="mt-2 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
            </label>
            <label className="block">
              <span className="text-xs font-black uppercase tracking-widest text-gray-400">Status</span>
              <select value={draft.status} onChange={(event) => setDraft({ ...draft, status: event.target.value as ClientStatus })} className="mt-2 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm">
                <option value="active">Active</option>
                <option value="paused">Paused</option>
                {(!profileOnly || client?.status === 'archived') && <option value="archived">Archived</option>}
              </select>
            </label>
            <label className="block">
              <span className="text-xs font-black uppercase tracking-widest text-gray-400">Display Order</span>
              <input type="number" value={draft.displayOrder} onChange={(event) => setDraft({ ...draft, displayOrder: Number(event.target.value) || 0 })} className="mt-2 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
            </label>
          </div>

          <label className="block">
            <span className="text-xs font-black uppercase tracking-widest text-gray-400">Profile summary</span>
            <textarea rows={4} maxLength={1000} value={draft.summary} onChange={(event) => setDraft({ ...draft, summary: event.target.value })} className="mt-2 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" placeholder="Short context for scanning the client list." />
          </label>

          {!profileOnly && editingEmail && <ClientSettingToggle setting="emailRepliesByDefault" email={editingEmail} clientName={draft.name || editingEmail} />}
          {!profileOnly && editingEmail && <ClientSettingToggle setting="roundsWrittenOut" email={editingEmail} clientName={draft.name || editingEmail} />}
          {!profileOnly && editingEmail && <ClientSettingToggle setting="autoRestTimer" email={editingEmail} clientName={draft.name || editingEmail} />}
          {!profileOnly && editingEmail && <WorkoutReminders email={editingEmail} clientName={draft.name || editingEmail} />}
          {!profileOnly && editingEmail && <HabitPrompts email={editingEmail} clientName={draft.name || editingEmail} />}

          {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm font-bold text-red-800">{error}</div>}

          <div className="flex flex-wrap items-center justify-end gap-3 border-t border-gray-100 pt-5">
            {!profileOnly && client && client.status !== 'archived' && (
              <div className="mr-auto flex flex-wrap gap-3">
                <a href={`/builder/${encodeURIComponent(client.email)}?view=dashboard`} className="flex items-center gap-2 rounded-lg border border-gray-300 px-4 py-2 text-sm font-bold text-gray-700 hover:bg-gray-50">
                  <Eye size={16} aria-hidden="true" />
                  Preview dashboard
                </a>
                <button type="button" onClick={archiveClient} disabled={status === 'saving'} className="rounded-lg border border-red-200 px-4 py-2 text-sm font-bold text-red-700 hover:bg-red-50 disabled:opacity-50">Archive…</button>
              </div>
            )}
            <button type="button" onClick={close} className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-bold text-gray-700 hover:bg-gray-50">Cancel</button>
            <button disabled={status === 'saving'} className="rounded-lg bg-coach-accent px-5 py-2 text-sm font-bold text-coach-on-accent hover:bg-coach-accent-hover disabled:opacity-50">
              {status === 'saving' ? 'Saving...' : editingEmail ? 'Save Changes' : 'Add Client'}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
