import { useState } from 'react';
import type { MessageTask } from '../../../../src/components/dashboard/CommunicationPanel';
import CoachDialog from './CoachDialog';
import { addDaysToKey, coachDay } from '../lib/dateKeys';
import { fetchAgendasOn, agendaTransport } from '../lib/liveAgenda';
import CommunicationPanel from '../../../../src/components/dashboard/CommunicationPanel';

type Props = {
  clientName: string;
  email: string;
  onOpenBuild: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenWorkout?: (date: string, context: string, label?: string) => void;
  focusMessage?: { conversationId: string; messageId?: string; revision: number } | null;
};

/**
 * The client's Messages mode (`?view=messages`): the shared Communication
 * panel. ClientSpace mounts it only once Messages is opened, because the panel
 * fetches the thread and marks client messages read.
 */
export default function ClientMessages({ clientName, email, onOpenBuild, onDirtyChange, onOpenWorkout, focusMessage }: Props) {
  const [task, setTask] = useState<MessageTask | null>(null);
  const [notice, setNotice] = useState('');
  return <div className="mx-auto max-w-6xl px-4 py-6">
    <header className="mb-3 flex items-center justify-between gap-4">
      <div><h1 className="text-2xl font-bold tracking-tight text-gray-900">{clientName}</h1><p className="text-sm text-gray-600">Messages</p></div>
      <button onClick={onOpenBuild} className="rounded-md border border-gray-300 bg-white px-3 py-2 text-sm font-semibold text-gray-800">Open plan →</button>
    </header>
    {notice && <p className="text-coach-accent" role="status">{notice}</p>}
    {task && <SaveTask task={task} email={email} clientName={clientName} close={message => { setNotice(message || ''); setTask(null); }} />}
    <CommunicationPanel onTask={setTask} endpoint={`/api/client-communication?email=${encodeURIComponent(email)}`} coach clientName={clientName} onDirtyChange={onDirtyChange} onOpenWorkout={onOpenWorkout} focusMessage={focusMessage} />
  </div>;
}

function SaveTask({ task, email, clientName, close }: {
  task: MessageTask; email: string; clientName: string; close: (message?: string) => void;
}) {
  const agenda = task.type === 'agenda';
  const today = coachDay();
  const [date, setDate] = useState(today);
  const [text, setText] = useState(task.text.slice(0, 120));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const title = agenda ? 'Add to agenda' : 'New follow-up';

  async function save() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (agenda) {
        const current = (await fetchAgendasOn(email, date)).find(entry => entry.status === 'active');
        const id = 'msg-' + task.messageId.replaceAll(':', '_');
        if (current?.items.some(item => item.id === id)) return close('This message is already on the agenda.');
        const items = [...(current?.items ?? []), { id, text: text.trim(), tag: 'Message', checked: false }];
        const result = await agendaTransport.post(current
          ? { action: 'update', email, agendaId: current.agendaId, revision: current.revision, items }
          : { action: 'create', email, agendaId: crypto.randomUUID(), scheduledDate: date, items });
        if (!result.body.agenda) throw new Error(result.body.error || 'Agenda changed. Check it and try again.');
        close(`Added to the agenda for ${date}.`);
      } else {
        const link = `/builder/${encodeURIComponent(email)}?view=messages&conversation=${encodeURIComponent(task.conversationId)}&message=${encodeURIComponent(task.messageId)}`;
        const item = { key: `thread:${task.messageId}#1`, email, client: clientName.slice(0, 40), title: text.trim(), kind: 'owed',
          deadline: date, source: 'Client messages', link, prepared: { type: 'link', href: link, text: 'Open message' } };
        const response = await fetch('/api/follow-ups', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'queue', item }) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Could not save this follow-up.');
        if (result.action === 'held') throw new Error('Follow-ups is full. Finish or drop an item first.');
        close(result.action === 'exists' ? `This follow-up is already ${result.state}.` : 'Follow-up saved.');
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save.');
    } finally { setBusy(false); }
  }

  return <CoachDialog aria-label={title} onClose={() => { if (!busy) close(); }}>
    <form className="grid gap-4 p-5" onSubmit={event => { event.preventDefault(); void save(); }}>
      <h2 className="font-bold">{title} · {clientName}</h2>
      <label>Task<textarea required className="block w-full rounded border border-coach-border bg-coach-surface p-2" maxLength={120} value={text} onChange={event => setText(event.target.value)} /></label>
      <label>{agenda ? 'Session date' : 'Due date'} <input type="date" required min={today} max={agenda ? undefined : addDaysToKey(today, 30)} value={date} onChange={event => setDate(event.target.value)} /></label>
      <p className="text-xs text-coach-muted">Private. Saving leaves the message open and sends no reply.</p>
      {error && <p role="alert">{error}</p>}
      <div className="flex justify-end gap-3">
        <button type="button" disabled={busy} onClick={() => close()}>Cancel</button>
        <button type="submit" className="ledger-button" data-primary disabled={busy || !text.trim()}>{agenda ? 'Save to agenda' : 'Save follow-up'}</button>
      </div>
    </form>
  </CoachDialog>;
}
