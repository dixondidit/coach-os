import { useEffect, useState } from 'react';
import type { MediaCatalogueItem } from '../../../../src/lib/mediaCatalogue';
import { clearMediaCommandKey, retainMediaCommandKey } from '../lib/mediaCommandState';
import MediaImageUpload from './MediaImageUpload';
import MediaRemoteImport from './MediaRemoteImport';
import MediaStreamUpload from './MediaStreamUpload';
import CoachDialog from './CoachDialog';

interface ReplacementTarget { key: string; exerciseName: string; kind: 'published-or-staged' | 'exercise-draft'; occurrences: number }
interface Inspection {
  asset: { stableId: string; everPublishedAt: number | null };
  references: Array<{ class: string; count: number; labels: string[] }>;
  eligibility: { eligible: boolean; blockers: string[]; warnings?: string[]; requiresHistoricalPublicationAcknowledgement?: boolean };
  warning: string;
  inspectedAt: number;
}

export default function MediaLifecycleManager({ asset, online, mode, onClose, onChanged }: {
  asset: MediaCatalogueItem;
  online: boolean;
  mode: 'retire' | 'replace' | 'delete';
  onClose: () => void;
  onChanged: () => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [acknowledgedHistory, setAcknowledgedHistory] = useState(false);
  const [targets, setTargets] = useState<ReplacementTarget[]>([]);
  const [selectedTargets, setSelectedTargets] = useState<Set<string>>(new Set());
  const [replacementMessage, setReplacementMessage] = useState<string | null>(null);

  useEffect(() => {
    if (mode === 'delete') void inspectDeletion();
    if (mode === 'replace') void loadTargets();
  }, [mode, asset.stableId]);

  async function inspectDeletion() {
    setBusy(true); setError(null);
    try {
      const response = await fetch(`/api/media-assets/${encodeURIComponent(asset.stableId)}/deletion-checks`, { method: 'POST' });
      const payload = await response.json() as { error?: string; inspection?: Inspection };
      if (!response.ok || !payload.inspection) throw new Error(payload.error || 'Could not inspect deletion safety');
      setInspection(payload.inspection);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not inspect deletion safety'); }
    finally { setBusy(false); }
  }

  async function loadTargets() {
    setBusy(true); setError(null);
    try {
      const response = await fetch(`/api/media-replacements?stableId=${encodeURIComponent(asset.stableId)}`);
      const payload = await response.json() as { error?: string; targets?: ReplacementTarget[] };
      if (!response.ok || !payload.targets) throw new Error(payload.error || 'Could not inspect replacement associations');
      setTargets(payload.targets); setSelectedTargets(new Set(payload.targets.map((target) => target.key)));
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not inspect replacement associations'); }
    finally { setBusy(false); }
  }

  async function retire() {
    setBusy(true); setError(null);
    const storageKey = `coach-os-retire-media:${asset.stableId}`;
    const commandKey = retainMediaCommandKey(storageKey, String(asset.catalogueVersion), 'retire-media-asset');
    try {
      const response = await fetch(`/api/media-assets/${encodeURIComponent(asset.stableId)}/retirements`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commandKey, expectedCatalogueVersion: asset.catalogueVersion }),
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error || 'Could not retire Media Asset');
      clearMediaCommandKey(storageKey); await onChanged(); onClose();
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not retire Media Asset'); }
    finally { setBusy(false); }
  }

  async function permanentlyDelete() {
    setBusy(true); setError(null);
    const storageKey = `coach-os-delete-media:${asset.stableId}`;
    const commandKey = retainMediaCommandKey(storageKey, asset.stableId, 'delete-media-asset');
    try {
      const response = await fetch(`/api/media-assets/${encodeURIComponent(asset.stableId)}`, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commandKey, confirmedStableId: confirmation, acknowledgedExternalConsumers: acknowledged, acknowledgedHistoricalPublication: acknowledgedHistory }),
      });
      const payload = await response.json() as { error?: string; inspection?: Inspection };
      if (!response.ok) { if (payload.inspection) setInspection(payload.inspection); throw new Error(payload.error || 'Could not permanently delete Media Asset'); }
      clearMediaCommandKey(storageKey); await onChanged(); onClose();
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not permanently delete Media Asset'); }
    finally { setBusy(false); }
  }

  async function replacementUploaded(uploaded: { stableId: string }) {
    setBusy(true); setError(null); setReplacementMessage(null);
    try {
      // The supersession link below needs this version, and it is cheaper to stop
      // now than after the associations are staged.
      if (!asset.catalogueVersion) throw new Error('This Media Asset has no catalogue version to record the replacement against. Refresh the catalogue and try again.');
      const url = new URL('/api/media-catalogue', window.location.origin);
      url.searchParams.set('q', uploaded.stableId); url.searchParams.set('refresh', '1'); url.searchParams.set('pageSize', '100');
      const catalogueResponse = await fetch(url);
      const catalogue = await catalogueResponse.json() as { assets?: MediaCatalogueItem[] };
      const replacement = catalogue.assets?.find((candidate) => candidate.stableId === uploaded.stableId);
      if (!replacement?.associationUrl) throw new Error('Replacement asset is not Association-Ready');
      const oldIsVideo = asset.mediaType === 'video';
      const replacementIsVideo = replacement.mediaType === 'video';
      if (oldIsVideo !== replacementIsVideo) throw new Error(`Replacement must remain ${oldIsVideo ? 'video' : 'image or animation'} media so existing associations stay valid`);
      const response = await fetch('/api/media-replacements', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          oldStableId: asset.stableId, newStableId: replacement.stableId, newUrl: replacement.associationUrl,
          newMediaType: replacement.mediaType, selectedTargetKeys: [...selectedTargets],
        }),
      });
      const payload = await response.json() as { error?: string; stagedTargetCount?: number; remainingTargets?: ReplacementTarget[] };
      if (!response.ok) throw new Error(payload.error || 'Could not stage replacement associations');
      setTargets(payload.remainingTargets || []);
      setSelectedTargets(new Set());

      // Record the old -> new link whatever happens to the associations, so the
      // catalogue can hide the old asset and an agent can find its successor.
      const supersessionKey = `coach-os-supersede-media-asset:${asset.stableId}`;
      const supersessionCommandKey = retainMediaCommandKey(supersessionKey, replacement.stableId, 'supersede-media-asset');
      const supersession = await fetch(`/api/media-assets/${encodeURIComponent(asset.stableId)}/supersessions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          commandKey: supersessionCommandKey, expectedCatalogueVersion: asset.catalogueVersion, supersededByStableId: replacement.stableId,
        }),
      });
      const supersessionPayload = await supersession.json().catch(() => ({})) as { error?: string; asset?: { catalogueVersion: number } };
      if (!supersession.ok || !supersessionPayload.asset) {
        // A 409 means the version moved or the key was used for something else; a retry needs a fresh key.
        if (supersession.status === 409) clearMediaCommandKey(supersessionKey);
        throw new Error(`Replacement was staged, but the prior asset could not be marked as superseded: ${supersessionPayload.error || 'unknown error'}`);
      }
      clearMediaCommandKey(supersessionKey);

      let retired = false;
      if ((payload.remainingTargets || []).length === 0 && asset.lifecycleStatus === 'active') {
        const retiredVersion = supersessionPayload.asset.catalogueVersion;
        const storageKey = `coach-os-retire-media:${asset.stableId}`;
        const commandKey = retainMediaCommandKey(storageKey, String(retiredVersion), 'retire-media-asset');
        const retirement = await fetch(`/api/media-assets/${encodeURIComponent(asset.stableId)}/retirements`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commandKey, expectedCatalogueVersion: retiredVersion }),
        });
        if (!retirement.ok) {
          const failure = await retirement.json().catch(() => ({})) as { error?: string };
          throw new Error(failure.error || 'Replacement was staged, but the prior asset could not be retired');
        }
        clearMediaCommandKey(storageKey);
        retired = true;
      }
      setReplacementMessage(`${payload.stagedTargetCount || 0} Exercise Media association${payload.stagedTargetCount === 1 ? '' : 's'} staged. Prescription snapshots were not changed.${retired ? ' The prior asset was retired.' : ''}`);
      await onChanged();
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not stage replacement associations'); }
    finally { setBusy(false); }
  }

  return <CoachDialog onClose={() => { if (!busy) onClose(); }} aria-label={`${title(mode)} ${asset.title || asset.filename || asset.stableId}`} className="max-w-2xl rounded-xl backdrop:bg-slate-950/60">
    <div className="overflow-y-auto p-6">
      <h2 className="text-xl font-extrabold">{title(mode)} Media Asset</h2>
      <p className="mt-1 break-all text-sm text-slate-600">{asset.title || asset.filename} · {asset.stableId}</p>

      {mode === 'retire' && <div className="mt-5"><p className="text-sm">Retirement removes this asset from new Exercise Media selection. Existing published Prescriptions remain viewable.</p><button type="button" disabled={!online || busy || asset.lifecycleStatus === 'retired'} onClick={() => void retire()} className="mt-4 rounded bg-amber-700 px-4 py-2 font-bold text-white disabled:bg-slate-400">Confirm retirement</button></div>}

      {mode === 'delete' && <div className="mt-5 space-y-4">
        {busy && !inspection && <p>Inspecting fresh provider and reference state…</p>}
        {inspection && <>
          <p className="rounded bg-amber-50 p-3 text-sm font-semibold text-amber-950">{inspection.warning}</p>
          {inspection.references.length > 0 && <ul className="space-y-1 text-sm">{inspection.references.map((reference) => <li key={reference.class}><strong>{reference.class}</strong>: {reference.count}{reference.labels.length ? ` · ${reference.labels.join(', ')}` : ''}</li>)}</ul>}
          {!inspection.eligibility.eligible ? <div className="rounded bg-red-50 p-3 text-sm text-red-900"><p className="font-bold">Permanent deletion blocked</p><ul className="mt-2 list-disc pl-5">{inspection.eligibility.blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}</ul></div> : <>
            <label className="block text-sm font-semibold">Type the full Media Asset identity to confirm<input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} className="mt-1 w-full rounded border px-3 py-2" /></label>
            <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} className="mt-1" />I understand this permanently deletes the provider binary and unknown external consumers cannot be disproven.</label>
            {inspection.eligibility.requiresHistoricalPublicationAcknowledgement && <label className="flex items-start gap-2 rounded bg-amber-50 p-2 text-sm text-amber-950"><input type="checkbox" checked={acknowledgedHistory} onChange={(event) => setAcknowledgedHistory(event.target.checked)} className="mt-1" />{inspection.eligibility.warnings?.[0] || 'This Media Asset was previously published.'} I still want it deleted.</label>}
            <button type="button" disabled={!online || busy || confirmation !== asset.stableId || !acknowledged || (inspection.eligibility.requiresHistoricalPublicationAcknowledgement && !acknowledgedHistory)} onClick={() => void permanentlyDelete()} className="rounded bg-red-700 px-4 py-2 font-bold text-white disabled:bg-slate-400">Permanently delete provider binary</button>
          </>}
          <button type="button" disabled={busy} onClick={() => void inspectDeletion()} className="rounded border border-coach-border bg-coach-card px-3 py-2 text-sm font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent">Refresh safety check</button>
        </>}
      </div>}

      {mode === 'replace' && <div className="mt-5 space-y-4">
        <p className="text-sm">A replacement is a new Managed Media Asset. Selected Exercise Media associations are staged for Review &amp; Publish; Prescription snapshots retain the old identity.</p>
        {targets.length ? <fieldset className="space-y-2"><legend className="font-bold">Associations to stage</legend>{targets.map((target) => <label key={target.key} className="flex items-start gap-2 rounded border p-3 text-sm"><input type="checkbox" checked={selectedTargets.has(target.key)} onChange={(event) => setSelectedTargets((current) => { const next = new Set(current); event.target.checked ? next.add(target.key) : next.delete(target.key); return next; })} /><span><strong>{target.exerciseName}</strong><br />{target.kind === 'exercise-draft' ? 'Exercise draft' : 'Published or already staged'} · {target.occurrences} association{target.occurrences === 1 ? '' : 's'}</span></label>)}</fieldset> : !busy && <p className="rounded bg-slate-50 p-3 text-sm">No Exercise Media associations currently reference this asset. A new asset can still be uploaded as an independent replacement.</p>}
        <div className="flex flex-wrap gap-2"><MediaImageUpload online={online && !busy} onComplete={replacementUploaded} /><MediaStreamUpload online={online && !busy} onComplete={replacementUploaded} /><MediaRemoteImport online={online && !busy} onComplete={replacementUploaded} /></div>
        {replacementMessage && <p role="status" className="rounded bg-emerald-50 p-3 text-sm font-semibold text-emerald-900">{replacementMessage}</p>}
      </div>}

      {error && <p role="alert" className="mt-4 rounded bg-red-50 p-3 text-sm text-red-800">{error}</p>}
      <div className="mt-6 flex justify-end"><button type="button" disabled={busy} onClick={onClose} className="rounded border border-coach-border bg-coach-card px-4 py-2 font-semibold text-coach-ink transition-colors hover:bg-coach-accent-soft hover:text-coach-accent">Close</button></div>
    </div>
  </CoachDialog>;
}

function title(mode: 'retire' | 'replace' | 'delete') { return mode === 'retire' ? 'Retire' : mode === 'replace' ? 'Replace binary for' : 'Permanently delete'; }
