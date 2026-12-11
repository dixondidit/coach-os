import { useState, type FormEvent } from 'react';
import { clearMediaCommandKey, retainMediaCommandKey } from '../lib/mediaCommandState';

interface ImportedAsset {
  stableId: string;
  title: string;
}

interface ReuseCandidate extends ImportedAsset {
  provider: 'cloudflare-images' | 'cloudflare-stream';
  providerAssetId: string;
  mediaType: 'image' | 'animation' | 'video';
  filename: string | null;
  sizeBytes: number | null;
  durationSeconds: number | null;
  evidence: string[];
}

interface ReuseCandidates {
  exactMatches: ReuseCandidate[];
  possibleMatches: ReuseCandidate[];
}

const commandStorageKey = 'coach-os-remote-media-import-command';

export default function MediaRemoteImport({ online, onComplete }: {
  online: boolean;
  onComplete: (asset: ImportedAsset) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [sourceUrl, setSourceUrl] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [sourceNote, setSourceNote] = useState('');
  const [containsSpokenInstruction, setContainsSpokenInstruction] = useState(false);
  const [permissionConfirmed, setPermissionConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<ReuseCandidates | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    await importMedia(false);
  }

  async function importMedia(confirmedSeparateCopy: boolean) {
    const request = {
      sourceUrl: sourceUrl.trim(),
      permissionConfirmed,
      title: title.trim(),
      description: description.trim() || null,
      sourceNote: sourceNote.trim() || null,
      containsSpokenInstruction,
    };
    if (!request.sourceUrl || !request.title || !permissionConfirmed) return;
    const fingerprint = JSON.stringify(request);
    const commandKey = retainMediaCommandKey(commandStorageKey, fingerprint, 'import-remote-media');
    setBusy(true);
    setError(null);
    setCandidates(null);
    setStatus('Inspecting the remote file and checking for reusable Media Assets…');
    try {
      const response = await fetch('/api/media-imports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commandKey, confirmedSeparateCopy, ...request }),
      });
      const payload = await response.json() as {
        error?: string;
        reuseCandidates?: ReuseCandidates;
        reservation?: { id: string; stableId: string; status: string };
        processingState?: string;
        asset?: ImportedAsset;
      };
      if (response.status === 409 && payload.reuseCandidates) {
        clearMediaCommandKey(commandStorageKey);
        setCandidates(payload.reuseCandidates);
        setStatus(null);
        return;
      }
      if (!response.ok || !payload.reservation) throw new Error(payload.error || 'Remote media import failed');
      let asset = payload.asset;
      if (payload.processingState === 'processing') {
        setStatus('Remote video copied · Cloudflare Stream is processing it…');
        asset = await reconcileStream(payload.reservation.id);
      }
      if (!asset) throw new Error('Remote media import did not return a Managed Media Asset');
      clearMediaCommandKey(commandStorageKey);
      setStatus(`${asset.title} is ready in the Media Catalogue.`);
      await onComplete(asset);
    } catch (cause) {
      setStatus(null);
      setError(cause instanceof Error ? cause.message : 'Remote media import failed');
    } finally {
      setBusy(false);
    }
  }

  async function reuse(candidate: ReuseCandidate) {
    clearMediaCommandKey(commandStorageKey);
    setCandidates(null);
    setStatus(`Reusing ${candidate.title}. No new provider asset was created.`);
    await onComplete(candidate);
  }

  return <div>
    <button type="button" disabled={!online} onClick={() => setOpen((value) => !value)} className="rounded-lg bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">Import from URL</button>
    {open && <section aria-label="Import remote media" className="mt-4 rounded-xl border border-coach-border bg-coach-accent-soft p-5">
      <h2 className="text-xl font-bold text-slate-900">Import a direct image or video file</h2>
      <p className="mt-1 text-sm text-slate-600">Direct HTTPS files only. Webpages, social posts, and credential-bearing URLs remain External Media References.</p>
      <form onSubmit={submit} className="mt-4 grid gap-4 md:grid-cols-2">
        <label className="text-sm font-medium text-slate-800 md:col-span-2">Remote media URL<input aria-label="Remote media URL" type="url" required value={sourceUrl} disabled={busy} onChange={(event) => {
          setSourceUrl(event.target.value);
          setCandidates(null);
          setStatus(null);
        }} className="mt-1 block w-full rounded border border-slate-300 bg-white px-3 py-2" /></label>
        <label className="text-sm font-medium text-slate-800">Internal title<input aria-label="Remote import title" required maxLength={200} value={title} disabled={busy} onChange={(event) => setTitle(event.target.value)} className="mt-1 block w-full rounded border border-slate-300 bg-white px-3 py-2" /></label>
        <label className="text-sm font-medium text-slate-800">Description<textarea value={description} maxLength={2000} disabled={busy} onChange={(event) => setDescription(event.target.value)} className="mt-1 block w-full rounded border border-slate-300 bg-white px-3 py-2" /></label>
        <label className="text-sm font-medium text-slate-800 md:col-span-2">Source note<textarea value={sourceNote} maxLength={2000} disabled={busy} onChange={(event) => setSourceNote(event.target.value)} className="mt-1 block w-full rounded border border-slate-300 bg-white px-3 py-2" /></label>
        <label className="flex items-start gap-2 text-sm font-medium text-slate-800 md:col-span-2"><input type="checkbox" checked={containsSpokenInstruction} disabled={busy} onChange={(event) => setContainsSpokenInstruction(event.target.checked)} className="mt-1" />Contains spoken instruction (videos only; ignored for images)</label>
        <label className="flex items-start gap-2 text-sm font-semibold text-slate-800 md:col-span-2"><input type="checkbox" required checked={permissionConfirmed} disabled={busy} onChange={(event) => setPermissionConfirmed(event.target.checked)} className="mt-1" />I confirm I have permission to copy this media</label>
        <button type="submit" disabled={!online || busy || !permissionConfirmed} className="w-fit rounded bg-coach-accent px-4 py-2 font-semibold text-white transition-colors hover:bg-coach-accent-hover disabled:bg-slate-400">{busy ? 'Checking…' : 'Check and import'}</button>
      </form>
      {status && <p role="status" className="mt-4 rounded bg-emerald-50 p-3 text-sm font-semibold text-emerald-900">{status}</p>}
      {error && <p role="alert" className="mt-4 rounded bg-red-50 p-3 text-sm font-semibold text-red-800">{error}</p>}
      {candidates && <ReuseDecision candidates={candidates} busy={busy} onReuse={(candidate) => void reuse(candidate)} onSeparate={() => void importMedia(true)} />}
    </section>}
  </div>;
}

function ReuseDecision({ candidates, busy, onReuse, onSeparate }: {
  candidates: ReuseCandidates;
  busy: boolean;
  onReuse: (candidate: ReuseCandidate) => void;
  onSeparate: () => void;
}) {
  const [separateConfirmed, setSeparateConfirmed] = useState(false);
  const exact = candidates.exactMatches.length > 0;
  const matches = exact ? candidates.exactMatches : candidates.possibleMatches;
  return <section className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-4">
    <h3 className="font-bold text-amber-950">{exact ? 'Exact Media Asset match found' : 'Possible Media Duplicates found'}</h3>
    <p className="mt-1 text-sm text-amber-900">Review and reuse an existing asset when appropriate. Importing separately never merges or deletes either copy.</p>
    <div className="mt-3 grid gap-2">
      {matches.map((candidate) => <article key={candidate.stableId} className="rounded border border-amber-200 bg-white p-3">
        <p className="font-semibold text-slate-900">{candidate.title}</p>
        <p className="text-xs text-slate-600">Evidence: {candidate.evidence.join(', ')}</p>
        <button type="button" disabled={busy} onClick={() => onReuse(candidate)} className="mt-2 rounded bg-emerald-700 px-3 py-1.5 text-sm font-semibold text-white disabled:bg-slate-400">Reuse {candidate.title}</button>
      </article>)}
    </div>
    <label className="mt-4 flex items-start gap-2 text-sm text-amber-950"><input type="checkbox" checked={separateConfirmed} onChange={(event) => setSeparateConfirmed(event.target.checked)} className="mt-1" />I confirm this should remain an independently managed copy with its own lifecycle.</label>
    <button type="button" disabled={busy || !separateConfirmed} onClick={onSeparate} className="mt-2 rounded border border-amber-700 bg-white px-3 py-1.5 text-sm font-semibold text-amber-900 disabled:opacity-50">Import as a separate copy</button>
  </section>;
}

async function reconcileStream(reservationId: string) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const response = await fetch(`/api/media-stream-upload-reservations/${encodeURIComponent(reservationId)}/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commandKey: `command:reconcile-remote-stream:${crypto.randomUUID()}` }),
    });
    const payload = await response.json() as { error?: string; processingState?: string; asset?: ImportedAsset };
    if (!response.ok) throw new Error(payload.error || 'Stream processing check failed');
    if (payload.processingState === 'ready' && payload.asset) return payload.asset;
    if (attempt < 79) await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
  throw new Error('Stream is still processing. Retry from its reservation later.');
}
