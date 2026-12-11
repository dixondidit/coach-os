import React from 'react';

type Publication = { id: string; actorIdentity: string; baselineVersion: string; operationsJson: string; beforeJson: string; afterJson: string; createdAt: number };
const labels: Record<string, string> = { canonicalName: 'Exercise renamed', primaryDemo: 'Demonstration updated', exerciseMedia: 'Exercise media updated', tags: 'Tags updated', modalities: 'Equipment / modality updated', guides: 'Guides updated', lifecycle: 'Archive status changed', newExercise: 'Exercise added', exerciseMerge: 'Exercises merged', resolution: 'Library issue resolved', prescriptionResolution: 'Workout exercise linked' };

export default function PublicationHistory() {
  const [publications, setPublications] = React.useState<Publication[]>([]);
  const [error, setError] = React.useState('');
  const [stagedId, setStagedId] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const busyRef = React.useRef(false);
  async function load() {
    setLoading(true); setError('');
    try { const response = await fetch('/api/library-publications'); const payload = await response.json(); if (!response.ok) throw new Error(payload.error || 'Publication history could not load.'); setPublications(payload.publications); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'Publication history failed'); }
    finally { setLoading(false); }
  }
  React.useEffect(() => { void load(); }, []);
  const stageReversal = async (publicationId: string) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError('');
    try {
      const response = await fetch('/api/library-publications', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ publicationId }) });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Reversal could not be staged');
      setStagedId(publicationId);
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'Reversal could not be staged'); }
    finally { busyRef.current = false; setBusy(false); }
  };
  return <div className="mx-auto max-w-6xl px-6 py-8">
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div>
        <p className="text-xs font-bold uppercase tracking-[0.12em] text-coach-accent">More · History</p>
        <h1 className="mt-1 text-3xl font-extrabold tracking-tight text-coach-ink">Publication history</h1>
        <p className="mt-1.5 text-sm text-coach-muted">Published Library changes, newest first.</p>
      </div>
      <button type="button" onClick={() => void load()} className="rounded-lg border border-coach-border bg-coach-card px-3.5 py-2 text-sm font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Refresh</button>
    </header>
    {loading && <p role="status" className="mt-4 text-sm text-coach-muted">Loading history…</p>}
    {error && <p role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm font-semibold text-red-800">{error}</p>}
    {stagedId && <p role="status" className="mt-4 rounded-lg border border-coach-border bg-coach-accent-soft p-3 text-sm font-semibold text-coach-accent">Reversal staged in Review &amp; Publish. <a className="underline hover:text-coach-accent-hover" href="/library">Open Library</a></p>}
    <section aria-label="Publication Records" className="mt-6 divide-y divide-coach-border rounded-xl border border-coach-border bg-coach-card px-5">
      {!loading && !publications.length && <p className="py-6 text-sm text-coach-muted">No publications to show.</p>}
      {publications.map(publication => {
        const operations = parse<Array<{ field: string; stableId: string }>>(publication.operationsJson, []);
        const before = parse<Array<{ value: unknown }>>(publication.beforeJson, []);
        const after = parse<Array<{ value: unknown }>>(publication.afterJson, []);
        const reversible = operations.length > 0 && operations.every(operation => ['canonicalName', 'primaryDemo', 'exerciseMedia', 'tags', 'modalities', 'guides', 'lifecycle', 'newExercise'].includes(operation.field));
        return <article key={publication.id} aria-label={`Publication ${publication.id}`} className="py-4">
          <div className="flex items-baseline justify-between gap-4"><h2 className="font-semibold text-coach-ink">{operations.length === 1 ? labels[operations[0].field] || 'Library updated' : `${operations.length} Library changes`}</h2><time dateTime={new Date(publication.createdAt * 1000).toISOString()} className="text-xs text-coach-muted">{new Date(publication.createdAt * 1000).toLocaleString()}</time></div>
          <ul className="mt-2 space-y-1 text-sm text-coach-ink">{operations.map((operation, index) => <li key={`${operation.stableId}:${operation.field}`}>{describe(operation.field, before[index]?.value, after[index]?.value)}</li>)}</ul>
          <details className="mt-3 text-xs text-coach-muted"><summary className="cursor-pointer font-semibold text-coach-accent hover:text-coach-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus">Publication details</summary><dl className="my-3 grid gap-1 break-all"><dt className="font-semibold text-coach-ink">Publication</dt><dd>{publication.id}</dd><dt className="font-semibold text-coach-ink">Actor</dt><dd>{publication.actorIdentity}</dd><dt className="font-semibold text-coach-ink">Baseline</dt><dd>{publication.baselineVersion}</dd></dl><pre className="max-h-72 overflow-auto rounded-lg border border-coach-border bg-coach-surface p-3 text-coach-ink">{JSON.stringify({ operations, before, after }, null, 2)}</pre><button type="button" disabled={!reversible || busy || stagedId === publication.id} onClick={() => void stageReversal(publication.id)} className="mt-3 rounded-lg border border-coach-border bg-coach-card px-3 py-2 font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-coach-focus disabled:opacity-40">{reversible ? 'Stage reversal' : 'Manual reversal required'}</button></details>
        </article>;
      })}
    </section>
  </div>;
}
function parse<T>(json: string, fallback: T): T { try { return JSON.parse(json); } catch { return fallback; } }
function describe(field: string, before: unknown, after: unknown) {
  if (field === 'canonicalName') return `${String(before || 'Unnamed exercise')} → ${String(after || 'Unnamed exercise')}`;
  if (field === 'newExercise' && after && typeof after === 'object' && 'canonicalName' in after) return String(after.canonicalName);
  if (field === 'lifecycle') return after === true || after === 'true' ? 'Restored to the active Library' : 'Moved to the archive';
  return labels[field] || 'Library record updated';
}
