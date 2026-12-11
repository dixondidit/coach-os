import { useEffect, useMemo, useState } from 'react';
import { Archive, GitMerge, History, Pencil, Plus, RefreshCw, RotateCcw, Save, Trash2 } from 'lucide-react';
import {
  instructionMarkerDefinitionSchema,
  snapshotInstructionMarker,
  type InstructionMarkerDefinition,
  type InstructionMarkerIcon,
  type InstructionMarkerTarget,
} from '../../../../src/lib/instructionMarkers';
import InstructionMarkers from '../../../../src/components/InstructionMarkers';
import CoachDialog from './CoachDialog';
import type { InstructionVocabularyOperation } from '../lib/instructionVocabulary';

type ChangeView = { operation: InstructionVocabularyOperation; conflict: boolean };
type ChangeSetPayload = {
  version: string | null;
  count: number;
  baselineDefinitions: InstructionMarkerDefinition[];
  definitions: InstructionMarkerDefinition[];
  changes: ChangeView[];
};
type Publication = {
  id: string;
  actorIdentity?: string;
  baselineVersion?: string;
  createdAt?: number;
  operationsJson?: string;
};

const ICONS: InstructionMarkerIcon[] = ['ArrowLeftRight', 'Flame', 'Activity', 'OctagonX'];
const COLORS: InstructionMarkerDefinition['color'][] = ['indigo', 'teal', 'amber', 'violet', 'rose'];

const newDefinition = (order: number): InstructionMarkerDefinition => ({
  stableId: `instruction-marker:new-${crypto.randomUUID()}`,
  label: 'New instruction',
  compactIdentity: { kind: 'text', value: 'NEW' },
  shape: 'capsule',
  color: 'indigo',
  allowedTargets: ['group'],
  lifecycle: 'active',
  survivorStableId: null,
  displayOrder: order,
});

export default function InstructionVocabularyManager() {
  const [data, setData] = useState<ChangeSetPayload | null>(null);
  const [publications, setPublications] = useState<Publication[]>([]);
  const [editing, setEditing] = useState<InstructionMarkerDefinition | null>(null);
  const [message, setMessage] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setError('');
    const response = await fetch('/api/instruction-vocabulary-changes');
    if (!response.ok) throw new Error(await responseText(response));
    setData(await response.json() as ChangeSetPayload);
  };
  const loadPublications = async () => {
    const response = await fetch('/api/instruction-vocabulary-publications');
    if (!response.ok) return;
    const payload = await response.json() as { publications?: Publication[] };
    setPublications(payload.publications || []);
  };
  useEffect(() => {
    void Promise.all([load(), loadPublications()]).catch((cause) => setError(messageOf(cause)));
  }, []);

  const run = async (action: () => Promise<void>, success: string) => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await action();
      await Promise.all([load(), loadPublications()]);
      setMessage(success);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  const stage = async (operation: InstructionVocabularyOperation) => {
    const response = await fetch('/api/instruction-vocabulary-changes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operations: [operation] }),
    });
    if (!response.ok) throw new Error(await responseText(response));
  };

  const discard = (stableId: string) => run(async () => {
    const response = await fetch('/api/instruction-vocabulary-changes', {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stableId }),
    });
    if (!response.ok) throw new Error(await responseText(response));
  }, 'Staged vocabulary change discarded.');

  const keepLocal = (stableId: string) => run(async () => {
    const response = await fetch('/api/instruction-vocabulary-changes', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stableId, action: 'keep-local' }),
    });
    if (!response.ok) throw new Error(await responseText(response));
  }, 'Conflict rebased onto the latest published baseline.');

  const baselineFor = (stableId: string): InstructionMarkerDefinition | null => {
    const staged = data?.changes.find(({ operation }) => operation.stableId === stableId)?.operation;
    if (staged && staged.action !== 'create') return staged.baselineDefinition;
    return data?.baselineDefinitions.find((definition) => definition.stableId === stableId) || null;
  };

  const save = () => {
    if (!data?.version || !editing) return;
    const parsed = instructionMarkerDefinitionSchema.safeParse(editing);
    if (!parsed.success) {
      setError(parsed.error.issues.map(({ message }) => message).join('; '));
      return;
    }
    const baseline = baselineFor(editing.stableId);
    const operation: InstructionVocabularyOperation = baseline
      ? {
          action: 'revise', stableId: editing.stableId, baselineVersion: data.version,
          baselineDefinition: baseline, proposedDefinition: parsed.data,
        }
      : {
          action: 'create', stableId: editing.stableId, baselineVersion: data.version,
          baselineDefinition: null, definition: parsed.data,
        };
    let staged = false;
    void run(async () => {
      await stage(operation);
      staged = true;
    }, baseline ? 'Vocabulary revision staged.' : 'New definition staged.')
      .then(() => { if (staged) setEditing(null); });
  };

  const stageArchive = (definition: InstructionMarkerDefinition) => {
    const baselineVersion = data?.version;
    if (!baselineVersion) return;
    const baseline = baselineFor(definition.stableId);
    if (!baseline) return void discard(definition.stableId);
    void run(() => stage({
      action: 'archive', stableId: definition.stableId, baselineVersion, baselineDefinition: baseline,
    }), `${definition.label} archive staged.`);
  };

  const stageMerge = (definition: InstructionMarkerDefinition, survivorStableId: string) => {
    const baselineVersion = data?.version;
    if (!baselineVersion || !survivorStableId) return;
    const baseline = baselineFor(definition.stableId);
    if (!baseline) return;
    void run(() => stage({
      action: 'merge', stableId: definition.stableId, baselineVersion,
      baselineDefinition: baseline, survivorStableId,
    }), `${definition.label} merge staged.`);
  };

  const publish = () => run(async () => {
    if (!data) return;
    const operations = data.changes.filter(({ conflict }) => !conflict).map(({ operation }) => operation);
    const response = await fetch('/api/instruction-vocabulary-publish', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ operations }),
    });
    if (!response.ok) throw new Error(await responseText(response));
  }, 'Instruction Vocabulary published. Program Drafts were not published or rewritten.');

  const pull = () => run(async () => {
    const response = await fetch('/api/instruction-vocabulary-baseline', { method: 'POST' });
    if (!response.ok) throw new Error(await responseText(response));
  }, 'Latest Instruction Vocabulary baseline pulled and staged work rebased.');

  const reverse = (publicationId: string) => run(async () => {
    const response = await fetch('/api/instruction-vocabulary-publications', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ publicationId }),
    });
    if (!response.ok) throw new Error(await responseText(response));
  }, 'Safe reversal staged in this Instruction Vocabulary Change Set.');

  const active = useMemo(() => data?.definitions.filter(({ lifecycle }) => lifecycle === 'active') || [], [data]);

  return (
    <div className="mx-auto max-w-6xl space-y-6 px-6 py-8">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-xs font-bold uppercase tracking-[0.12em] text-coach-accent">More · Vocabulary</p>
          <h1 className="mt-1 text-3xl font-extrabold tracking-tight text-coach-ink">Instruction Marker Vocabulary</h1>
          <p className="mt-1.5 max-w-2xl text-sm text-coach-muted">Account-wide definitions for future Group and Exercise assignments. Publishing here never publishes a client Program Draft or refreshes stored snapshots.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button disabled={busy} onClick={() => void pull()} className="inline-flex items-center gap-2 rounded-lg border border-coach-border bg-coach-card px-3.5 py-2 text-sm font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-45"><RefreshCw size={15} /> Pull baseline</button>
          <button disabled={busy || !data || data.count === 0 || data.changes.some(({ conflict }) => conflict)} onClick={() => void publish()} className="inline-flex items-center gap-2 rounded-lg bg-coach-accent px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-40"><Save size={15} /> Publish {data?.count || 0} vocabulary changes</button>
        </div>
      </header>

      {message && <p role="status" className="rounded-lg border border-green-200 bg-green-50 p-3 text-sm font-semibold text-green-800">{message}</p>}
      {error && !editing && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm font-semibold text-red-800">{error}</p>}

      <section className="rounded-xl border border-coach-border bg-coach-card p-5">
        <div className="mb-4 flex items-center justify-between">
          <div><h2 className="text-xl font-extrabold text-coach-ink">Published vocabulary + staged overlay</h2><p className="text-xs text-coach-muted">{active.length} active · {data?.count || 0} pending in this stream</p></div>
          <button disabled={!data?.version || busy} onClick={() => { if (!data) return; setError(''); setEditing(newDefinition(Math.max(-1, ...data.definitions.map(({ displayOrder }) => displayOrder)) + 1)); }} className="inline-flex items-center gap-1 rounded-lg border border-coach-border bg-coach-accent-soft px-3 py-2 text-sm font-semibold text-coach-accent transition-colors hover:bg-coach-accent hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-40"><Plus size={15} /> New definition</button>
        </div>
        <div className="space-y-3">
          {(data?.definitions || []).map((definition) => (
            <DefinitionRow
              key={definition.stableId}
              definition={definition}
              activeDefinitions={active}
              onEdit={() => { setError(''); setEditing(structuredClone(definition)); }}
              onArchive={() => stageArchive(definition)}
              onMerge={(survivor) => stageMerge(definition, survivor)}
            />
          ))}
          {data && data.definitions.length === 0 && <p className="rounded-lg border border-dashed border-coach-border p-8 text-center text-sm text-coach-muted">Pull the published baseline to begin.</p>}
        </div>
      </section>

      <section aria-label="Review staged Instruction Vocabulary changes" className="rounded-xl border border-coach-border bg-coach-card p-5">
        <h2 className="text-xl font-extrabold text-coach-ink">Review &amp; publish</h2>
        <div className="mt-3 space-y-2">
          {(data?.changes || []).map(({ operation, conflict }) => (
            <article key={operation.stableId} className={`flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm ${conflict ? 'border-amber-300 bg-amber-50' : 'border-coach-border'}`}>
              <div className="min-w-0 flex-1"><p className="font-bold text-coach-ink">{operation.action}</p><p className="truncate text-xs text-coach-muted">{operation.stableId}</p>{conflict && <p className="text-xs font-semibold text-amber-800">Published definition changed after this operation was staged.</p>}</div>
              {conflict && <button onClick={() => void keepLocal(operation.stableId)} className="rounded-lg border border-coach-border bg-coach-card px-2.5 py-1 text-xs font-semibold text-coach-ink hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Keep local value</button>}
              <button onClick={() => void discard(operation.stableId)} className="rounded p-1 text-red-600 hover:bg-red-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" aria-label={`Discard ${operation.stableId}`}><Trash2 size={15} /></button>
            </article>
          ))}
          {data?.count === 0 && <p className="text-sm text-coach-muted">No Instruction Vocabulary changes staged.</p>}
        </div>
      </section>

      <section className="rounded-xl border border-coach-border bg-coach-card p-5">
        <h2 className="flex items-center gap-2 text-xl font-extrabold text-coach-ink"><History size={18} /> Vocabulary publication history</h2>
        <div className="mt-3 space-y-2">
          {publications.map((publication) => (
            <article key={publication.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-coach-border p-3 text-sm">
              <div className="min-w-0 flex-1"><p className="font-bold text-coach-ink">{publication.id}</p><p className="text-xs text-coach-muted">{publication.createdAt ? new Date(publication.createdAt * 1000).toLocaleString() : publication.baselineVersion}</p></div>
              <button disabled={busy} onClick={() => void reverse(publication.id)} className="inline-flex items-center gap-1 rounded-lg border border-coach-border bg-coach-card px-2.5 py-1 text-xs font-semibold text-coach-ink hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-45"><RotateCcw size={13} /> Stage safe reversal</button>
            </article>
          ))}
          {publications.length === 0 && <p className="text-sm text-coach-muted">No vocabulary publications recorded yet.</p>}
        </div>
      </section>

      {editing && <DefinitionEditor definition={editing} error={error} onChange={setEditing} onCancel={() => { setError(''); setEditing(null); }} onSave={save} />}
    </div>
  );
}

function DefinitionRow({ definition, activeDefinitions, onEdit, onArchive, onMerge }: {
  definition: InstructionMarkerDefinition;
  activeDefinitions: InstructionMarkerDefinition[];
  onEdit: () => void;
  onArchive: () => void;
  onMerge: (survivorStableId: string) => void;
}) {
  const [survivor, setSurvivor] = useState('');
  return (
    <article className="flex flex-wrap items-center gap-3 rounded-lg border border-coach-border p-3">
      <InstructionMarkers markers={[snapshotInstructionMarker(definition)]} density="full" />
      <div className="min-w-0 flex-1"><p className="truncate text-xs text-coach-muted">{definition.stableId}</p><p className="text-xs font-semibold text-coach-ink">{definition.allowedTargets.join(' + ')} · order {definition.displayOrder} · {definition.lifecycle}</p></div>
      {definition.lifecycle === 'active' && <button onClick={onEdit} className="rounded p-1 text-coach-accent hover:bg-coach-accent-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" aria-label={`Edit ${definition.label}`}><Pencil size={15} /></button>}
      {definition.lifecycle === 'active' && <button onClick={onArchive} className="rounded p-1 text-amber-700 hover:bg-amber-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus" aria-label={`Archive ${definition.label}`}><Archive size={15} /></button>}
      {definition.lifecycle === 'active' && activeDefinitions.some(({ stableId }) => stableId !== definition.stableId) && (
        <span className="inline-flex items-center gap-1">
          <select aria-label={`Merge ${definition.label} into`} value={survivor} onChange={(event) => setSurvivor(event.target.value)} className="rounded-md border border-coach-border bg-coach-card px-2 py-1 text-xs text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"><option value="">Merge into…</option>{activeDefinitions.filter(({ stableId }) => stableId !== definition.stableId).map((candidate) => <option key={candidate.stableId} value={candidate.stableId}>{candidate.label}</option>)}</select>
          <button disabled={!survivor} onClick={() => onMerge(survivor)} className="rounded p-1 text-violet-700 hover:bg-violet-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-30" aria-label={`Stage merge for ${definition.label}`}><GitMerge size={15} /></button>
        </span>
      )}
    </article>
  );
}

function DefinitionEditor({ definition, error, onChange, onCancel, onSave }: {
  definition: InstructionMarkerDefinition;
  error: string;
  onChange: (definition: InstructionMarkerDefinition) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const setTargets = (target: InstructionMarkerTarget, checked: boolean) => {
    const next = checked ? [...new Set([...definition.allowedTargets, target])] : definition.allowedTargets.filter((item) => item !== target);
    onChange({ ...definition, allowedTargets: next });
  };
  return (
    <CoachDialog
      onClose={onCancel}
      aria-label="Instruction Marker definition editor"
      className="max-w-lg rounded-xl border border-coach-border bg-coach-card backdrop:bg-black/50"
    >
      <div className="space-y-4 overflow-y-auto p-5">
        <h2 className="text-xl font-extrabold text-coach-ink">Definition</h2>
        <label className="block text-sm font-bold text-coach-ink">Label<input value={definition.label} onChange={(event) => onChange({ ...definition, label: event.target.value })} className="mt-1 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 font-normal text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus" /></label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm font-bold text-coach-ink">Compact kind<select value={definition.compactIdentity.kind} onChange={(event) => onChange({ ...definition, compactIdentity: event.target.value === 'icon' ? { kind: 'icon', value: 'ArrowLeftRight' } : { kind: 'text', value: 'TXT' } })} className="mt-1 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 font-normal text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus"><option value="text">Text</option><option value="icon">Icon</option></select></label>
          {definition.compactIdentity.kind === 'icon' ? (
            <label className="text-sm font-bold text-coach-ink">Icon<select value={definition.compactIdentity.value} onChange={(event) => onChange({ ...definition, compactIdentity: { kind: 'icon', value: event.target.value as InstructionMarkerIcon } })} className="mt-1 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 font-normal text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus">{ICONS.map((icon) => <option key={icon}>{icon}</option>)}</select></label>
          ) : (
            <label className="text-sm font-bold text-coach-ink">Compact text<input value={definition.compactIdentity.value} onChange={(event) => onChange({ ...definition, compactIdentity: { kind: 'text', value: event.target.value } })} className="mt-1 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 font-normal text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus" /></label>
          )}
          <label className="text-sm font-bold text-coach-ink">Colour<select value={definition.color} onChange={(event) => onChange({ ...definition, color: event.target.value as InstructionMarkerDefinition['color'] })} className="mt-1 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 font-normal text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus">{COLORS.map((color) => <option key={color}>{color}</option>)}</select></label>
          <label className="text-sm font-bold text-coach-ink">Display order<input type="number" min={0} value={definition.displayOrder} onChange={(event) => onChange({ ...definition, displayOrder: Math.max(0, Number(event.target.value) || 0) })} className="mt-1 w-full rounded-lg border border-coach-border bg-coach-card px-3 py-2 font-normal text-coach-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-coach-focus" /></label>
        </div>
        <fieldset><legend className="text-sm font-bold text-coach-ink">Allowed targets</legend><div className="mt-1 flex gap-4">{(['group', 'prescription'] as const).map((target) => <label key={target} className="text-sm text-coach-ink"><input type="checkbox" checked={definition.allowedTargets.includes(target)} onChange={(event) => setTargets(target, event.target.checked)} className="mr-1 accent-coach-accent" />{target}</label>)}</div></fieldset>
        <div className="rounded-lg border border-coach-border bg-coach-surface p-3"><InstructionMarkers markers={[snapshotInstructionMarker(definition)]} density="full" /></div>
        {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm font-semibold text-red-800">{error}</p>}
        <div className="flex justify-end gap-2"><button type="button" onClick={onCancel} className="rounded-lg border border-coach-border bg-coach-card px-4 py-2 font-semibold text-coach-ink hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Cancel</button><button type="button" onClick={onSave} className="rounded-lg bg-coach-accent px-4 py-2 font-semibold text-white hover:bg-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus"><Save size={14} className="mr-1 inline" />Stage definition</button></div>
      </div>
    </CoachDialog>
  );
}

async function responseText(response: Response): Promise<string> {
  try {
    const payload = await response.json() as { error?: string };
    return payload.error || `Request failed with ${response.status}`;
  } catch {
    return `Request failed with ${response.status}`;
  }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
