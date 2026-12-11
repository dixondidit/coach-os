import { useState } from 'react';
import { clearMediaCommandKey, retainMediaCommandKey } from '../lib/mediaCommandState';
import { mediaAdoptionBatchChunks } from '../../../../src/lib/mediaAdoptionBatch';
import CoachDialog from './CoachDialog';
import { brandingFromDocument } from '../../../../src/lib/coachBranding';

interface ReviewAsset {
  stableId: string;
  providerAssetId: string;
  provider: 'cloudflare-images' | 'cloudflare-stream';
  mediaType: 'image' | 'animation' | 'video';
  title: string | null;
  adoptionReviewStatus: 'pending' | 'left-discovered';
  knownConsumers: Array<
    | { type: 'exercise'; exerciseName: string }
    | { type: 'client-assignment'; clientEmail: string; exerciseName: string }
    | { type: 'client-plan'; clientEmail: string }
  >;
  originalUrls: string[];
  unknownExternalConsumers: boolean;
  privateReadiness: { eligible: boolean; reasons: string[] };
}

export default function MediaAdoptionReview({ online, onChanged }: { online: boolean; onChanged: () => void | Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [assets, setAssets] = useState<ReviewAsset[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [decision, setDecision] = useState<'private' | 'public'>('public');
  const [previewing, setPreviewing] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function loadReview() {
    setBusy(true);
    try {
      const response = await fetch('/api/media-adoption-review');
      const payload = await response.json() as { error?: string; assets?: ReviewAsset[] };
      if (!response.ok || !payload.assets) throw new Error(payload.error || 'Adoption Review is unavailable');
      setAssets(payload.assets);
      setTitles((current) => Object.fromEntries(payload.assets!.map((asset) => [asset.stableId, current[asset.stableId] || asset.title || asset.providerAssetId])));
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : 'Adoption Review is unavailable');
    } finally { setBusy(false); }
  }

  async function openReview() {
    setOpen(true);
    await loadReview();
  }

  async function scan() {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch('/api/media-migrations/legacy-exercise-media', { method: 'POST' });
      const payload = await response.json() as { error?: string; createdAssets?: number; linkedAssociations?: number };
      if (!response.ok) throw new Error(payload.error || 'Migration scan failed');
      setMessage(`Migration scan complete · ${payload.createdAssets || 0} assets discovered · ${payload.linkedAssociations || 0} associations linked`);
      await loadReview();
      await onChanged();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : 'Migration scan failed');
      setBusy(false);
    }
  }

  async function applyOne(asset: ReviewAsset, itemDecision: 'private' | 'public' | 'leave-discovered') {
    const scope = `coach-os-adoption:${asset.stableId}`;
    const commandKey = retainMediaCommandKey(scope, itemDecision, 'adopt');
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch('/api/media-adoptions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stableId: asset.stableId, commandKey, decision: itemDecision, ...(itemDecision === 'leave-discovered' ? {} : { title: titles[asset.stableId] }) }),
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error || 'Media Adoption failed');
      clearMediaCommandKey(scope);
      setMessage(itemDecision === 'leave-discovered' ? `${asset.providerAssetId} left discovered` : `${asset.providerAssetId} adopted ${itemDecision}`);
      await loadReview();
      await onChanged();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : 'Media Adoption failed');
      setBusy(false);
    }
  }

  /**
   * Adopt every selected asset, however many that is.
   *
   * The platform can only finish MEDIA_ADOPTION_BATCH_LIMIT adoptions in one
   * request, so a larger selection becomes several — the coach selects what they
   * mean and is told how it is going, rather than doing the arithmetic. Each
   * chunk carries its own command key derived from its own assets, so a chunk
   * that fails leaves the earlier ones adopted and resumes without re-calling
   * the provider for anything that already succeeded.
   */
  async function applyBatch() {
    const chunks = mediaAdoptionBatchChunks(selectedAssets.map((asset) => ({ stableId: asset.stableId, title: titles[asset.stableId] })));
    setBusy(true);
    setMessage(null);
    const tally = { succeeded: 0, failed: 0, indeterminate: 0 };
    const progress = () => `${tally.succeeded} adopted · ${tally.failed} failed · ${tally.indeterminate} indeterminate`;
    try {
      for (const [index, items] of chunks.entries()) {
        if (chunks.length > 1) setMessage(`Adopting ${index + 1} of ${chunks.length} — ${progress()}`);
        const scope = `coach-os-adoption-batch:${items.map((item) => item.stableId).join('|')}`;
        const commandKey = retainMediaCommandKey(scope, decision, 'adopt-batch');
        const response = await fetch('/api/media-adoptions/batch', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ commandKey, decision, confirmed: true, items }),
        });
        const payload = await response.json() as { error?: string; outcomes?: Array<{ status: string }> };
        if (!response.ok || !payload.outcomes) throw new Error(payload.error || 'Media Adoption batch failed');
        if (!payload.outcomes.some((outcome) => outcome.status === 'indeterminate')) clearMediaCommandKey(scope);
        for (const outcome of payload.outcomes) {
          if (outcome.status === 'succeeded') tally.succeeded += 1;
          else if (outcome.status === 'indeterminate') tally.indeterminate += 1;
          else tally.failed += 1;
        }
      }
      setMessage(progress());
      setSelected(new Set());
      setPreviewing(false);
      setConfirmed(false);
      await loadReview();
      await onChanged();
    } catch (cause) {
      // Whatever earlier chunks adopted is already real and audited, so the
      // failure is reported beside the progress rather than instead of it.
      //
      // The selection is deliberately left exactly as it was, and the review is
      // deliberately NOT refreshed. Refreshing drops the assets that succeeded
      // out of the list, which would re-chunk the remainder into different
      // groups on a retry — new chunks mean new scopes, new scopes mean new
      // command keys, and an indeterminate asset retried under a fresh key gets
      // PATCHed at the provider again, which is the one thing the command key
      // exists to prevent (ADR 0027). Same selection, same chunks, same keys.
      const reason = cause instanceof Error ? cause.message : 'Media Adoption batch failed';
      setMessage(chunks.length > 1 ? `${reason} — ${progress()} before stopping` : reason);
      setBusy(false);
    }
  }

  const selectedAssets = assets.filter((asset) => selected.has(asset.stableId));
  const batchValid = selectedAssets.length > 0
    && selectedAssets.every((asset) => titles[asset.stableId]?.trim())
    && (decision === 'public' || selectedAssets.every((asset) => asset.privateReadiness.eligible));

  return <>
    <button type="button" disabled={!online} onClick={() => void openReview()} className="rounded-lg border border-coach-accent px-4 py-2 font-semibold text-coach-accent transition-colors hover:bg-coach-accent-soft disabled:opacity-40">Adoption Review</button>
    {open && <CoachDialog onClose={() => setOpen(false)} aria-label="Media Adoption Review" className="max-w-5xl rounded-2xl backdrop:bg-slate-950/60">
      <section className="overflow-y-auto p-6">
        <div className="flex items-start justify-between gap-4"><div><h2 className="text-2xl font-bold">Adopt existing Cloudflare media</h2><p className="mt-1 text-sm text-coach-muted">Review known Coach OS consumers and choose access explicitly. Provider assets are never renamed, deleted, or made private automatically.</p></div><button type="button" onClick={() => setOpen(false)} className="rounded border border-coach-border px-3 py-2">Close</button></div>
        <div className="mt-5 flex flex-wrap items-end gap-3">
          <button type="button" disabled={busy} onClick={() => void scan()} className="rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">Scan existing Cloudflare URLs</button>
          <label className="text-sm font-semibold">Shared access decision<select aria-label="Shared access decision" value={decision} onChange={(event) => setDecision(event.target.value as 'private' | 'public')} className="ml-2 rounded border border-coach-border px-3 py-2"><option value="public">Public</option><option value="private">Private signed delivery</option></select></label>
          <button type="button" disabled={!batchValid || busy} onClick={() => setPreviewing(true)} className="rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">Review selected batch</button>
        </div>
        {message && !previewing && <p role="status" className="mt-3 rounded bg-slate-100 px-3 py-2 text-sm">{message}</p>}
        <div className="mt-5 space-y-3">{assets.map((asset) => <article key={asset.stableId} className="rounded-xl border border-slate-200 p-4">
          <div className="flex gap-3"><input type="checkbox" aria-label={`Select ${asset.providerAssetId}`} checked={selected.has(asset.stableId)} onChange={(event) => setSelected((current) => { const next = new Set(current); event.target.checked ? next.add(asset.stableId) : next.delete(asset.stableId); return next; })} /><div className="min-w-0 flex-1"><h3 className="font-bold">{asset.providerAssetId}</h3><p className="text-xs text-slate-500">{asset.provider} · {asset.mediaType} · {asset.adoptionReviewStatus}</p></div></div>
          <label className="mt-3 block text-sm font-semibold">Internal Coach OS title<input value={titles[asset.stableId] || ''} onChange={(event) => setTitles((current) => ({ ...current, [asset.stableId]: event.target.value }))} className="mt-1 block w-full rounded border px-3 py-2" /></label>
          <p className="mt-3 text-sm"><strong>Known {brandingFromDocument().appName} consumers:</strong> {asset.knownConsumers.map(consumerLabel).join(', ') || 'None found'}</p>
          <ul className="mt-1 break-all text-xs text-slate-500">{asset.originalUrls.map((url) => <li key={url}>{url}</li>)}</ul>
          {asset.unknownExternalConsumers && <p className="mt-2 text-sm text-amber-800">Unknown external consumers may still use the original URL.</p>}
          {!asset.privateReadiness.eligible && <p className="mt-2 text-sm text-red-700">Private unavailable: {asset.privateReadiness.reasons.join('; ')}</p>}
          <div className="mt-3 flex flex-wrap gap-2"><button type="button" disabled={busy || !titles[asset.stableId]?.trim()} onClick={() => void applyOne(asset, 'public')} className="rounded border px-3 py-2 text-sm font-semibold">Manage public</button><button type="button" disabled={busy || !asset.privateReadiness.eligible || !titles[asset.stableId]?.trim()} onClick={() => void applyOne(asset, 'private')} className="rounded border px-3 py-2 text-sm font-semibold">Manage private</button><button type="button" disabled={busy} onClick={() => void applyOne(asset, 'leave-discovered')} className="rounded border px-3 py-2 text-sm">Leave discovered</button></div>
        </article>)}{!busy && assets.length === 0 && <p className="rounded border border-dashed p-8 text-center text-slate-500">No Media Assets are waiting for Adoption Review.</p>}</div>
      </section>
    </CoachDialog>}
    {previewing && <CoachDialog onClose={() => setPreviewing(false)} aria-label="Preview Media Adoption batch" className="max-w-2xl rounded-xl backdrop:bg-slate-950/60"><section className="overflow-y-auto p-6"><h2 className="text-xl font-bold">Preview {decision} adoption batch</h2><p className="mt-2 text-sm">Every item below will run independently with its own audited outcome.</p><ul className="mt-4 space-y-3">{selectedAssets.map((asset) => <li key={asset.stableId} className="rounded border border-coach-border p-3"><strong>{titles[asset.stableId]}</strong><span className="block text-sm">{asset.providerAssetId} · {asset.knownConsumers.map(consumerLabel).join(', ')}</span><span className="block text-sm text-amber-800">Unknown external consumers may still use the original URL.</span></li>)}</ul><label className="mt-4 flex gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />I reviewed every item and the shared {decision} access decision</label>{message && <p role="status" className="mt-3 rounded bg-slate-100 px-3 py-2 text-sm">{message}</p>}<div className="mt-5 flex justify-end gap-2"><button type="button" onClick={() => setPreviewing(false)} className="rounded border border-coach-border px-4 py-2">Cancel</button><button type="button" disabled={!confirmed || busy} onClick={() => void applyBatch()} className="rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">Adopt reviewed batch</button></div></section></CoachDialog>}
  </>;
}

function consumerLabel(consumer: ReviewAsset['knownConsumers'][number]) {
  if (consumer.type === 'exercise') return `Exercise: ${consumer.exerciseName}`;
  if (consumer.type === 'client-assignment') return `Client assignment: ${consumer.clientEmail} · ${consumer.exerciseName}`;
  return `Client plan: ${consumer.clientEmail}`;
}
